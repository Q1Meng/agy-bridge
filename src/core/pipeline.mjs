import crypto from 'node:crypto';
import { parseDecision, salvagePlainReply } from './protocol.mjs';
import { redactSensitiveText } from './security.mjs';
import { collectConfigSecrets } from './config.mjs';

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

    // Check slash commands (handled directly without hitting LLM).
    const trimmed = String(event.text || '').trim();
    if (trimmed.startsWith('/')) {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      const cmdRes = await this.pluginHost.dispatchCommand(cmd.slice(1), {
        event,
        args: rest,
        rawArgs: trimmed.slice(cmd.length).trim(),
        isOwner: this.security.isOwner(event.userId),
      });
      if (cmdRes.matched) {
        if (cmdRes.reply) {
          await this.transport.sendText(
            { kind: event.kind, id: event.targetId },
            cmdRes.reply,
            { replyToMessageId: event.messageId },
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

    let list = this._pendingByChat.get(event.chatKey);
    if (!list) {
      list = [];
      this._pendingByChat.set(event.chatKey, list);
    }
    list.push(event);
    if (list.length > maxBatch) list.shift();

    if (this._batchTimers.has(event.chatKey)) {
      clearTimeout(this._batchTimers.get(event.chatKey));
    }

    if (batchMs === 0) {
      await this._flushChat(event.chatKey);
      return;
    }

    const timer = setTimeout(() => {
      this._batchTimers.delete(event.chatKey);
      this._flushChat(event.chatKey).catch((e) => this.logger?.error('Flush batch failed:', e));
    }, batchMs);
    timer.unref?.();
    this._batchTimers.set(event.chatKey, timer);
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

    const msgLines = rows.map((r) => ({
      eventUid: r.eventUid,
      sender: r.senderName || r.userId,
      userId: r.userId,
      time: r.ts,
      directed: Boolean(r.directed),
      text: r.text,
    }));

    const userPayload = redactSensitiveText(
      [
        dynamicContext,
        JSON.stringify({ chatKey, nowMs: Date.now(), messages: msgLines }),
      ].filter(Boolean).join('\n\n'),
      secrets,
    );

    const images = [];
    for (const r of rows) {
      if (Array.isArray(r.images)) {
        for (const img of r.images) {
          if (img?.data && images.length < 4) images.push(img);
        }
      }
    }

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
    let currentText = userPayload;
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
        currentImages = [];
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
