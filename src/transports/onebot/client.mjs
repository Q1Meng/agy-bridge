import { TransportAdapter } from '../interface.mjs';
import { isKickedGroupFailure } from '../../core/security.mjs';
import { escapeCqText, parseOneBotSegments, splitForQQ } from './format.mjs';

/**
 * Unified OneBot v11 WebSocket + HTTP transport.
 * All outbound API calls pass through `callApi()` so auth, timeouts, serial
 * sendChain ordering, and retcode=110 kick detection are enforced in one place.
 */
export class OneBotTransport extends TransportAdapter {
  constructor({ getConfig, logger = null, onGroupKicked = null, fetchImpl = fetch, WebSocketImpl = WebSocket } = {}) {
    super();
    this.getConfig = getConfig;
    this.logger = logger;
    this.onGroupKicked = onGroupKicked;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;

    this._messageHandlers = [];
    this._noticeHandlers = [];
    this._ws = null;
    this._stopped = false;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._sendChain = Promise.resolve();
    this._seq = 0;

    this.selfUserId = '';
    this.selfNickname = '';
    this.connected = false;
    this.online = false;
    this.receiveHealthy = false;
    this.lastPacketAt = 0;
    this.identityVerified = false;
    this.identityMismatch = false;
    this.identityError = '';
  }

  _expectedBotId() {
    return String(this.getConfig()?.botId || '').trim();
  }

  onMessage(fn) {
    if (typeof fn === 'function') this._messageHandlers.push(fn);
  }

  onNotice(fn) {
    if (typeof fn === 'function') this._noticeHandlers.push(fn);
  }

  _cfg() {
    return this.getConfig()?.onebot || {};
  }

  health() {
    return {
      connected: this.connected,
      online: this.online,
      receiveHealthy: this.receiveHealthy,
      selfUserId: this.selfUserId,
      selfNickname: this.selfNickname,
      identityVerified: this.identityVerified,
      identityMismatch: this.identityMismatch,
      identityError: this.identityError,
      lastPacketAt: this.lastPacketAt,
    };
  }

  async start() {
    this._stopped = false;
    this._connectWs();
  }

  async stop() {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ws) {
      try { this._ws.close(); } catch { /* ignore */ }
      this._ws = null;
    }
    this.connected = false;
  }

  _connectWs() {
    if (this._stopped) return;
    const cfg = this._cfg();
    const wsUrl = String(cfg.wsUrl || 'ws://127.0.0.1:3001');
    const token = String(cfg.wsToken || cfg.accessToken || '').trim();
    const headers = token ? { authorization: `Bearer ${token}` } : {};

    let connectUrl = wsUrl;
    if (token) {
      try {
        const u = new URL(wsUrl);
        if (!u.searchParams.has('access_token')) {
          u.searchParams.set('access_token', token);
        }
        connectUrl = u.toString();
      } catch {
        const sep = wsUrl.includes('?') ? '&' : '?';
        if (!/[?&]access_token=/i.test(wsUrl)) {
          connectUrl = `${wsUrl}${sep}access_token=${encodeURIComponent(token)}`;
        }
      }
    }

    let ws;
    try {
      ws = new this.WebSocketImpl(connectUrl, { headers });
    } catch (err) {
      this.logger?.warn('OneBot WS create error:', err.message);
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this._reconnectAttempt = 0;
      this.identityVerified = false;
      this.identityMismatch = false;
      this.identityError = '';
      this.logger?.info(`OneBot WS connected: ${wsUrl}`);
      this.getLoginInfo().then((info) => {
        if (info?.user_id != null) this.selfUserId = String(info.user_id);
        if (info?.nickname) this.selfNickname = String(info.nickname);
        const expected = this._expectedBotId();
        if (expected && this.selfUserId !== expected) {
          this.identityVerified = false;
          this.identityMismatch = true;
          this.identityError = `OneBot login identity mismatch: expected botId=${expected}, got user_id=${this.selfUserId}`;
          this.logger?.error(this.identityError);
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        this.identityVerified = true;
        this.identityMismatch = false;
        this.identityError = '';
      }).catch((err) => {
        if (this._expectedBotId()) {
          this.identityVerified = false;
          this.identityError = `OneBot get_login_info failed during botId check: ${err?.message || err}`;
          this.logger?.warn(this.identityError);
        } else {
          this.identityVerified = true;
        }
      });
    });

    ws.addEventListener('message', (ev) => {
      this.lastPacketAt = Date.now();
      let packet;
      try {
        packet = JSON.parse(String(ev.data ?? ''));
      } catch {
        return;
      }
      this._handlePacket(packet).catch((e) => this.logger?.error('OneBot packet error:', e));
    });

    ws.addEventListener('close', () => {
      this.connected = false;
      if (!this._stopped) this._scheduleReconnect();
    });

    ws.addEventListener('error', (err) => {
      this.logger?.warn('OneBot WS error:', err?.message || 'socket error');
    });
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return;
    const delays = [1000, 2000, 5000, 15_000, 30_000];
    const delay = delays[Math.min(this._reconnectAttempt, delays.length - 1)];
    this._reconnectAttempt += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connectWs();
    }, delay);
    this._reconnectTimer.unref?.();
  }

  async _handlePacket(event) {
    if (!event || typeof event !== 'object') return;
    const post = event.post_type;

    if (post === 'meta_event') {
      if (event.meta_event_type === 'heartbeat' && event.status) {
        if (typeof event.status.online === 'boolean') this.online = event.status.online;
        if (typeof event.status.good === 'boolean') this.receiveHealthy = event.status.good;
      }
      return;
    }

    if (post === 'notice') {
      if (event.notice_type === 'group_decrease') {
        const gid = String(event.group_id ?? '').trim();
        const sub = String(event.sub_type ?? '').trim();
        const who = String(event.user_id ?? event.target_id ?? '').trim();
        const self = String(event.self_id || this.selfUserId || '').trim();
        const isSelf = Boolean(who && self && who === self);
        if (gid && (sub === 'kick_me' || ((sub === 'kick' || sub === 'leave') && isSelf))) {
          this.onGroupKicked?.(gid, `notice:group_decrease/${sub}`);
        }
      }
      for (const h of this._noticeHandlers) {
        await h(event);
      }
      return;
    }

    if (post === 'message') {
      const expected = this._expectedBotId();
      if (expected && (!this.identityVerified || this.identityMismatch)) {
        this.logger?.warn(`Blocked inbound message: ${this.identityError || 'botId identity not verified'}`);
        return;
      }
      const selfId = String(event.self_id || this.selfUserId || '');
      const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
      if (selfId && senderId === selfId) return; // ignore self echo

      const kind = event.message_type === 'group' ? 'group' : 'private';
      const targetId = kind === 'group' ? String(event.group_id ?? '') : String(event.user_id ?? '');
      if (!targetId) return;

      const parsed = parseOneBotSegments(event.message ?? event.raw_message, selfId);
      const lowerText = parsed.text.toLowerCase();
      const nicks = [this.selfNickname, this.getConfig()?.botNickname]
        .map((n) => String(n || '').trim().toLowerCase())
        .filter(Boolean);
      const directed = kind === 'private'
        || parsed.mentionedSelf
        || nicks.some((nick) => lowerText.includes(nick));

      const normalized = {
        eventUid: `ob:${event.message_id ?? `${Date.now()}-${++this._seq}`}`,
        seq: ++this._seq,
        messageId: event.message_id != null ? String(event.message_id) : '',
        kind,
        targetId,
        chatKey: `${kind}:${targetId}`,
        userId: senderId,
        senderName: String(event.sender?.card || event.sender?.nickname || senderId),
        ts: Number(event.time) ? Number(event.time) * 1000 : Date.now(),
        text: parsed.text,
        directed,
        mentions: parsed.mentions,
        replyToId: parsed.replyToId,
        images: parsed.images,
        forwards: parsed.forwards,
        isSelf: false,
        raw: event,
      };

      for (const h of this._messageHandlers) {
        await h(normalized);
      }
    }
  }

  /**
   * Single unified OneBot HTTP API gateway.
   */
  async callApi(action, params = {}, { timeoutMs = 20_000, groupId = '' } = {}) {
    const cfg = this._cfg();
    const httpUrl = String(cfg.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = String(cfg.accessToken || '').trim();
    const res = await this.fetchImpl(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? ' (HTTP 426: check onebot.httpUrl vs wsUrl)' : '';
      const err = new Error(`OneBot ${action} failed: ${body.wording || res.status} (retcode=${body.retcode ?? 'unknown'})${hint}`);
      if (groupId && action === 'send_group_msg' && isKickedGroupFailure(body, err)) {
        this.onGroupKicked?.(String(groupId), body.wording || `retcode=${body.retcode}`);
      }
      throw err;
    }
    return body.data;
  }

  _enqueueSend(fn) {
    const delayMs = Math.max(0, Number(this._cfg().sendDelayMs ?? 600));
    const run = this._sendChain.then(async () => {
      const res = await fn();
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return res;
    });
    this._sendChain = run.then(() => {}, () => {});
    return run;
  }

  async sendText(target, text, { replyToMessageId, atUserId } = {}) {
    const parts = splitForQQ(text);
    const results = [];
    for (let i = 0; i < parts.length; i += 1) {
      const segs = [];
      if (i === 0 && replyToMessageId) {
        segs.push({ type: 'reply', data: { id: String(replyToMessageId) } });
      }
      if (i === 0 && target.kind === 'group' && atUserId && /^\d+$/.test(String(atUserId))) {
        segs.push({ type: 'at', data: { qq: String(atUserId) } });
      }
      segs.push({ type: 'text', data: { text: escapeCqText(parts[i]) } });
      results.push(await this.sendSegments(target, segs));
    }
    return results;
  }

  async sendSegments(target, segments, { timeoutMs } = {}) {
    const expected = this._expectedBotId();
    if (expected && (!this.identityVerified || this.identityMismatch)) {
      throw new Error(this.identityError || `OneBot botId=${expected} identity not verified`);
    }
    if (!Array.isArray(segments) || !segments.length) throw new Error('Empty OneBot segments');
    const action = target.kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = target.kind === 'private'
      ? { user_id: Number(target.id), message: segments }
      : { group_id: Number(target.id), message: segments };
    const carriesImage = segments.some((s) => s?.type === 'image');
    const budget = timeoutMs || (carriesImage ? 90_000 : 20_000);
    return this._enqueueSend(() => this.callApi(action, params, {
      timeoutMs: budget,
      groupId: target.kind === 'group' ? target.id : '',
    }));
  }

  async getLoginInfo() {
    return this.callApi('get_login_info', {});
  }

  async getMsg(messageId) {
    const rawId = String(messageId ?? '').trim();
    if (!rawId) return null;
    const msgId = /^-?\d+$/.test(rawId) ? Number(rawId) : rawId;
    const data = await this.callApi('get_msg', { message_id: msgId }, { timeoutMs: 8000 });
    if (!data || typeof data !== 'object') return null;
    const parsed = parseOneBotSegments(data.message ?? data.raw_message, this.selfUserId);
    return {
      messageId: String(data.message_id ?? rawId),
      userId: String(data.sender?.user_id ?? data.user_id ?? ''),
      senderName: String(data.sender?.card || data.sender?.nickname || data.user_id || ''),
      ts: Number(data.time) ? Number(data.time) * 1000 : 0,
      ...parsed,
    };
  }

  async getImage(file) {
    const f = String(file ?? '').trim();
    if (!f) return null;
    return this.callApi('get_image', { file: f }, { timeoutMs: 8000 });
  }

  async fetchHistory(target, { count = 20 } = {}) {
    if (target.kind === 'group') {
      const data = await this.callApi('get_group_msg_history', { group_id: Number(target.id), count });
      return data?.messages || [];
    }
    const data = await this.callApi('get_friend_msg_history', { user_id: Number(target.id), count });
    return data?.messages || [];
  }
}
