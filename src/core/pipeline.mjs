import crypto from 'node:crypto';
import { parseDecision, salvagePlainReply } from './protocol.mjs';
import { redactSensitiveText } from './security.mjs';
import { collectConfigSecrets } from './config.mjs';
import {
  describeImageFailures,
  describeImageKind,
  materializeInboundImages,
} from './inbound-image.mjs';

/**
 * Core message orchestration pipeline:
 * inbound -> security gate -> plugins.onInbound -> slash commands ->
 * per-chat batching & serialization -> S/T prompt split -> backend.prompt ->
 * parseDecision/salvagePlainReply -> transport.sendText -> commit watermark -> actions.
 */
export class MessagePipeline {
  constructor({
    store,
    security,
    registry,
    pluginHost,
    backend,
    transport,
    getConfig,
    getPersonaText,
    onAfterSegmentSend = null,
    logger,
  }) {
    this.store = store;
    this.security = security;
    this.registry = registry;
    this.pluginHost = pluginHost;
    this.backend = backend;
    this.transport = transport;
    this.getConfig = getConfig;
    this.getPersonaText = getPersonaText;
    this.onAfterSegmentSend = onAfterSegmentSend;
    this.logger = logger;

    this._pendingByChat = new Map();
    this._batchTimers = new Map();
    this._chatChains = new Map();
    this._recentByChat = new Map(); // chatKey -> event[] (ring buffer for unmentioned/pre-sent media)
    this._recentByMsgId = new Map(); // messageId -> event
    this._consumedMediaIds = new Set();
    this._lastDirectedByChatUser = new Map(); // `${chatKey}:${userId}` -> { ts }
  }

  _recordRecent(event) {
    if (!event?.chatKey) return;
    const now = Date.now();
    const ttlMs = 10 * 60_000;
    const list = (this._recentByChat.get(event.chatKey) || []).filter((e) => now - (e._seenAt || e.ts || now) < ttlMs);
    const entry = { ...event, _seenAt: now };
    list.push(entry);
    if (list.length > 30) list.shift();
    this._recentByChat.set(event.chatKey, list);

    if (event.messageId) {
      this._recentByMsgId.set(String(event.messageId), entry);
      if (this._recentByMsgId.size > 200) {
        const oldest = this._recentByMsgId.keys().next().value;
        if (oldest !== undefined) this._recentByMsgId.delete(oldest);
      }
    }
  }

  _markMediaConsumed(messageId) {
    if (!messageId) return;
    this._consumedMediaIds.add(String(messageId));
    if (this._consumedMediaIds.size > 500) {
      const oldest = this._consumedMediaIds.values().next().value;
      if (oldest !== undefined) this._consumedMediaIds.delete(oldest);
    }
  }

  _hasUnconsumedSenderImage(chatKey, userId, windowMs = 180_000) {
    const now = Date.now();
    const list = this._recentByChat.get(chatKey) || [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (!m || m.isSelf) continue;
      if (now - (m._seenAt || m.ts || now) > windowMs) break;
      if (String(m.userId) !== String(userId)) continue;
      if (m.messageId && this._consumedMediaIds.has(String(m.messageId))) continue;
      if (Array.isArray(m.images) && m.images.length > 0) return true;
    }
    return false;
  }

  _enqueueChat(chatKey, fn) {
    const prev = this._chatChains.get(chatKey) || Promise.resolve();
    const next = prev.then(fn, fn);
    this._chatChains.set(chatKey, next.then(() => {}, () => {}));
    return next;
  }

  /**
   * Entry point for normalized inbound messages from TransportAdapter.
   */
  async handleMessage(event) {
    if (!event || !event.chatKey) return;
    if (this.security.senderBlocked(event.userId)) return;
    if (!this.security.allowed(event.kind, event.targetId)) return;
    if (event.kind === 'private' && this.security.isPrivateSafetyBanned(event.userId)) return;

    // Allow plugins (e.g. memory raw_messages ingestion) to record every real message first.
    const inboundRes = await this.pluginHost.onInbound(event);
    if (inboundRes?.handled) return;

    this._recordRecent(event);

    // Track recent directed turns per (chatKey, userId) so a standalone sticker/GIF
    // sent 2-25s right after `@bot` is not dropped by `undirected_group_off`.
    let effectiveEvent = event;
    const followUpWindowMs = Math.max(0, Number(this.getConfig()?.plugins?.['chat-rhythm']?.followUpImageWindowMs ?? 25_000));
    const duKey = `${event.chatKey}:${event.userId}`;
    if (event.directed && !event.isSelf) {
      this._lastDirectedByChatUser.set(duKey, { ts: Date.now() });
    } else if (
      event.kind === 'group'
      && !event.isSelf
      && !event.directed
      && Array.isArray(event.images)
      && event.images.length > 0
      && followUpWindowMs > 0
    ) {
      const prevDir = this._lastDirectedByChatUser.get(duKey);
      if (prevDir && (Date.now() - prevDir.ts) <= followUpWindowMs) {
        effectiveEvent = { ...event, directed: true, followUpImage: true };
      }
    }

    // Check slash commands (handled directly without hitting LLM).
    const trimmed = String(effectiveEvent.text || '').trim();
    if (trimmed.startsWith('/')) {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      const cmdRes = await this.pluginHost.dispatchCommand(cmd.slice(1), {
        event: effectiveEvent,
        args: rest,
        rawArgs: trimmed.slice(cmd.length).trim(),
        isOwner: this.security.isOwner(effectiveEvent.userId),
      });
      if (cmdRes.matched) {
        if (cmdRes.reply) {
          await this.transport.sendText(
            { kind: effectiveEvent.kind, id: effectiveEvent.targetId },
            cmdRes.reply,
            { replyToMessageId: effectiveEvent.messageId },
          );
        }
        return;
      }
    }

    // Add to unread batch for this chatKey.
    const cfg = this.getConfig();
    const rhythmCfg = cfg?.plugins?.['chat-rhythm'] || {};
    const batchMs = Math.max(0, Number(rhythmCfg.batchWindowMs ?? 1200));
    const maxBatch = Math.max(1, Number(rhythmCfg.maxBatchRows ?? 12));

    let list = this._pendingByChat.get(effectiveEvent.chatKey);
    if (!list) {
      list = [];
      this._pendingByChat.set(effectiveEvent.chatKey, list);
    }
    list.push(effectiveEvent);
    if (list.length > maxBatch) list.shift();

    if (this._batchTimers.has(effectiveEvent.chatKey)) {
      clearTimeout(this._batchTimers.get(effectiveEvent.chatKey));
    }

    if (batchMs === 0) {
      await this._flushChat(effectiveEvent.chatKey);
      return;
    }

    let waitMs = batchMs;
    if (
      effectiveEvent.kind === 'group'
      && effectiveEvent.directed
      && !trimmed
      && !(effectiveEvent.images?.length)
      && !this._hasUnconsumedSenderImage(effectiveEvent.chatKey, effectiveEvent.userId)
    ) {
      waitMs = Math.max(batchMs, Number(rhythmCfg.bareMentionWaitMs ?? 4500));
    }

    const timer = setTimeout(() => {
      this._batchTimers.delete(effectiveEvent.chatKey);
      this._flushChat(effectiveEvent.chatKey).catch((e) => this.logger?.error('Flush batch failed:', e));
    }, waitMs);
    timer.unref?.();
    this._batchTimers.set(effectiveEvent.chatKey, timer);
  }

  async _flushChat(chatKey) {
    const rows = this._pendingByChat.get(chatKey);
    if (!rows || !rows.length) return;
    this._pendingByChat.delete(chatKey);

    return this._enqueueChat(chatKey, async () => {
      await this._processBatch(chatKey, rows);
    });
  }

  async _processBatch(chatKey, rows) {
    const last = rows[rows.length - 1];
    const cfg = this.getConfig();
    const [kind, targetId] = chatKey.split(':');
    if (!this.security.allowed(kind, targetId)) return;

    const batch = { chatKey, kind, targetId, rows, last };
    const gate = await this.pluginHost.shouldRespond(batch);
    if (!gate.allow) {
      this.logger?.debug(`Suppressed turn ${chatKey}: ${gate.reason || 'plugin'}`);
      return;
    }

    // Owner privilege: ONLY if EVERY non-self message in the batch is from ownerQQ.
    // Any non-owner message in a mixed group batch downgrades the entire batch to sandbox.
    const nonSelfRows = rows.filter((r) => r && !r.isSelf);
    const allFromOwner = nonSelfRows.length > 0 && nonSelfRows.every((r) => this.security.isOwner(r.userId));
    const ownerTurn = cfg?.backend?.ownerUnrestricted !== false && allFromOwner;

    const personaText = (await this.getPersonaText?.()) || '你是一个自然、友好的 QQ 聊天伙伴。';
    const staticPluginPrompt = this.pluginHost.collectStaticPrompt({ chatKey, kind, targetId, ownerTurn });
    const instruction = this.registry.instructionBlock();

    const secrets = collectConfigSecrets(cfg);
    // S-layer: strictly static, used for policySeed so dynamic data never causes silent ACP rotation.
    const staticCore = [
      personaText,
      ownerTurn ? '【当前对话来自主人，具备工具执行权限】' : '【群聊/普通对话，不调用本地工具】',
      instruction,
      staticPluginPrompt,
    ].filter(Boolean).join('\n\n');

    const systemPrompt = redactSensitiveText(staticCore, secrets);
    const policySeed = `${kind}:${ownerTurn ? 'owner' : 'sandbox'}:${systemPrompt}`;

    // T-layer: dynamic per-turn context + unread messages (never enters policySeed).
    const dynamicContext = await this.pluginHost.collectTurnContext({
      chatKey,
      botId: String(cfg?.botId || ''),
      kind,
      targetId,
      rows,
      ownerTurn,
      queryText: rows.map((r) => r.text).join(' ').trim(),
      peerUids: [...new Set(rows.map((r) => String(r.userId)).filter(Boolean))],
    });

    // Collect inbound images from: (1) batch rows, (2) replied-to messages, (3) recent unconsumed chat media.
    const parsedImages = [];
    const seenImgKey = new Set();
    const batchMsgIds = new Set(rows.map((r) => String(r?.messageId || '')).filter(Boolean));
    const addCandidateImage = (img, sourceNote = '') => {
      if (!img || parsedImages.length >= 4) return;
      const dedupeKey = String(img.url || img.file || (img.data ? img.data.slice(0, 32) : '') || parsedImages.length);
      if (seenImgKey.has(dedupeKey)) return;
      seenImgKey.add(dedupeKey);
      parsedImages.push({ ...img, sourceNote: sourceNote || img.sourceNote || '' });
    };

    for (const r of rows) {
      if (Array.isArray(r.images) && r.images.length) {
        for (const img of r.images) addCandidateImage(img, '');
        this._markMediaConsumed(r.messageId);
      }
    }

    const resolvedReplies = new Map();
    for (const r of rows) {
      const rid = String(r.replyToId || '').trim();
      if (!rid || resolvedReplies.has(rid)) continue;
      let replied = this._recentByMsgId.get(rid) || null;
      if (!replied && typeof this.transport?.getMsg === 'function') {
        try {
          replied = await this.transport.getMsg(rid);
        } catch {
          replied = null;
        }
      }
      if (replied) {
        resolvedReplies.set(rid, replied);
        if (Array.isArray(replied.images) && replied.images.length) {
          const who = replied.senderName || replied.userId || '群友';
          for (const img of replied.images) {
            addCandidateImage(img, `引用消息中来自 ${who}`);
          }
          this._markMediaConsumed(rid);
        }
      }
    }

    if (parsedImages.length === 0) {
      const now = Date.now();
      const recent = this._recentByChat.get(chatKey) || [];
      const batchUids = new Set(nonSelfRows.map((r) => String(r.userId)));
      for (let i = recent.length - 1; i >= 0 && parsedImages.length === 0; i -= 1) {
        const m = recent[i];
        if (!m || m.isSelf) continue;
        if (m.messageId && (batchMsgIds.has(String(m.messageId)) || this._consumedMediaIds.has(String(m.messageId)))) continue;
        if (now - (m._seenAt || m.ts || now) > 180_000) break;
        if (!batchUids.has(String(m.userId))) continue;
        if (Array.isArray(m.images) && m.images.length) {
          for (const img of m.images) addCandidateImage(img, '该用户刚刚发送');
          this._markMediaConsumed(m.messageId);
        }
      }

      const combinedText = rows.map((r) => String(r.text || '').trim()).join(' ').trim();
      const asksAboutMedia = !combinedText
        || /(?:图|表情|动图|gif|截图|照片|看这个|看看这|看不[到见]|啥意思|什么意思|评价一下)/i.test(combinedText);
      if (parsedImages.length === 0 && asksAboutMedia) {
        for (let i = recent.length - 1; i >= 0 && parsedImages.length === 0; i -= 1) {
          const m = recent[i];
          if (!m || m.isSelf) continue;
          if (m.messageId && (batchMsgIds.has(String(m.messageId)) || this._consumedMediaIds.has(String(m.messageId)))) continue;
          if (now - (m._seenAt || m.ts || now) > 300_000) break;
          if (Array.isArray(m.images) && m.images.length) {
            const who = m.senderName || m.userId || '群友';
            for (const img of m.images) addCandidateImage(img, `${who} 刚刚发送`);
            this._markMediaConsumed(m.messageId);
          }
        }
      }
    }

    const { images, failures: imageFailures } = await materializeInboundImages(parsedImages, {
      maxImages: 4,
      getImage: typeof this.transport?.getImage === 'function' ? (file) => this.transport.getImage(file) : null,
      logger: this.logger,
    });

    const msgLines = rows.map((r) => {
      const line = {
        eventUid: r.eventUid,
        sender: r.senderName || r.userId,
        userId: r.userId,
        time: r.ts,
        directed: Boolean(r.directed),
        text: r.text,
      };
      if (Array.isArray(r.images) && r.images.length) {
        line.media = r.images.map((img) => `[${img.summary || describeImageKind(img)}]`);
      }
      if (r.replyToId && resolvedReplies.has(String(r.replyToId))) {
        const rep = resolvedReplies.get(String(r.replyToId));
        line.replyTo = {
          messageId: String(r.replyToId),
          sender: rep.senderName || rep.userId,
          text: rep.text || '',
          imageCount: Array.isArray(rep.images) ? rep.images.length : 0,
        };
      }
      return line;
    });

    const userPayload = redactSensitiveText(
      [
        dynamicContext,
        JSON.stringify({ chatKey, nowMs: Date.now(), messages: msgLines }),
      ].filter(Boolean).join('\n\n'),
      secrets,
    );

    const mediaHeaders = [];
    if (images.length > 0) {
      const desc = images.map((im, idx) => {
        const tag = im.animated ? `${im.label || '动图'}·${im.frameCount || 1}帧关键帧拼图` : (im.label || '图片');
        return `#${idx + 1}(${tag}${im.sourceNote ? `，${im.sourceNote}` : ''})`;
      }).join('、');
      mediaHeaders.push(`[本轮已附带 ${images.length} 张图片/动图（按附件顺序）：${desc}。请直接看图作答，不要说看不到图。]`);
    }
    const imageNotice = describeImageFailures(imageFailures);
    if (imageNotice) mediaHeaders.push(imageNotice);

    const effectivePayload = mediaHeaders.length
      ? `${mediaHeaders.join('\n')}\n\n${userPayload}`
      : userPayload;

    const turnId = `turn_${crypto.randomUUID()}`;
    const routeInfo = this.backend.resolveRoute?.(chatKey) || {
      engineId: String(cfg?.backend?.type || this.backend.name || 'agy-acp'),
      harness: this.backend.name,
    };
    this.store.createTurn?.({
      turnId,
      botId: String(cfg?.botId || ''),
      chatKey,
      engineId: routeInfo.engineId,
      harness: routeInfo.harness,
      status: 'submitted',
    });

    const maxSearchRounds = Math.max(1, Number(cfg?.plugins?.['web-search']?.maxRoundsPerTurn ?? 3));
    const pendingActions = [];
    let currentText = effectivePayload;
    let currentImages = images;
    let reply = null;
    let actions = [];

    for (let round = 0; round <= maxSearchRounds; round += 1) {
      let answer;
      try {
        answer = await this.backend.prompt({
          key: chatKey,
          systemPrompt,
          policySeed,
          text: currentText,
          images: currentImages,
          owner: ownerTurn,
          turnId,
        });
      } catch (err) {
        this.store.updateTurn?.(turnId, {
          status: err?.ambiguous ? 'ambiguous_quarantined' : 'failed',
          errorDetail: String(err?.message || err).slice(0, 300),
        });
        throw err;
      }

      let roundActions = [];
      try {
        ({ reply, actions: roundActions } = parseDecision(answer, this.registry, { chatKey, rows, ownerTurn }));
      } catch (parseErr) {
        const salvaged = salvagePlainReply(answer);
        if (!salvaged) {
          this.store.updateTurn?.(turnId, {
            status: 'failed',
            errorDetail: String(parseErr?.message || parseErr).slice(0, 300),
          });
          throw parseErr;
        }
        reply = salvaged;
        roundActions = [];
        this.logger?.warn(`Salvaged plain reply for ${chatKey}: ${parseErr.message}`);
      }

      const inlineActions = [];
      const otherActions = [];
      for (const act of roundActions) {
        const handler = this.registry.get(act.type);
        if (handler?.inlineContinuation) inlineActions.push(act);
        else otherActions.push(act);
      }
      pendingActions.push(...otherActions);

      if (inlineActions.length > 0 && round < maxSearchRounds) {
        const searchChunks = [];
        const turnCtx = { chatKey, botId: String(cfg?.botId || ''), kind, targetId, rows, ownerTurn, turnId };
        for (const act of inlineActions) {
          const handler = this.registry.get(act.type);
          try {
            const res = await handler.execute(act, turnCtx, {
              store: this.store,
              security: this.security,
              backend: this.backend,
              transport: this.transport,
              getConfig: this.getConfig,
              logger: this.logger,
            });
            searchChunks.push(res?.formatted || JSON.stringify(res));
          } catch (searchErr) {
            searchChunks.push(`[查询失败: ${act.query || ''}] ${searchErr?.message || searchErr}`);
          }
        }
        const safeResults = redactSensitiveText(searchChunks.join('\n\n'), secrets);
        const finalHint = round + 1 >= maxSearchRounds
          ? '已达到本轮最大工具查询次数，请立即基于以上结果给出最终 reply（不要再调用查询 action）。'
          : '请根据以上查询结果直接组织最终 reply（如仍缺关键信息可继续补充查询）。';
        currentText = `[工具查询结果 第 ${round + 1} 轮]\n${safeResults}\n\n${finalHint}`;
        continue;
      }

      actions = pendingActions;
      break;
    }

    const wasDirected = rows.some((r) => r.directed);
    if (!reply && wasDirected) {
      reply = ['在的，怎么了'];
    }

    if (reply) {
      const messages = Array.isArray(reply) ? reply : [reply];
      for (let i = 0; i < messages.length; i += 1) {
        const cur = this.store.getTurn?.(turnId);
        if (cur && (cur.status === 'ambiguous_sent_unconfirmed' || cur.status === 'ambiguous_quarantined')) {
          return;
        }
        // Write-ahead send intent BEFORE calling transport.sendText (Gate #1)
        this.store.updateTurn?.(turnId, {
          status: 'sending',
          totalSegments: messages.length,
          sentSegments: i,
        });
        const sentRes = await this.transport.sendText(
          { kind, id: targetId },
          messages[i],
          { replyToMessageId: i === 0 ? last.messageId : undefined },
        );
        if (typeof this.onAfterSegmentSend === 'function') {
          await this.onAfterSegmentSend({ turnId, index: i, total: messages.length, sentRes });
        }
        const msgId = Array.isArray(sentRes) ? sentRes[0]?.message_id : sentRes?.message_id;
        this.store.updateTurn?.(turnId, {
          status: i + 1 === messages.length ? 'replied' : 'sending_next',
          sentSegments: i + 1,
          lastMessageId: msgId != null ? String(msgId) : '',
        });
      }
    }

    const lastSeq = Number(last.seq || last.ts || Date.now());
    this.store.setWatermark(chatKey, {
      lastReadSeq: lastSeq,
      lastWakeAt: Date.now(),
      wakeCount: this.store.getWatermark(chatKey).wake_count + 1,
    });

    if (actions.length) {
      await this.pluginHost.dispatchActions(actions, {
        chatKey,
        kind,
        targetId,
        rows,
        ownerTurn,
        turnId,
      });
    }
    this.store.updateTurn?.(turnId, { actionsDone: actions.length ? 1 : 0, status: 'completed' });
  }

  async stop() {
    for (const t of this._batchTimers.values()) clearTimeout(t);
    this._batchTimers.clear();
    this._pendingByChat.clear();
  }
}
