import { randomUUID } from 'node:crypto';

export class DshAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DshAuthError';
  }
}

export class DshProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DshProtocolError';
  }
}

export function isLoopbackBase(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1' || host === '[::1]') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

const METHOD_ARG_WRAPPERS = {
  'session/list': '_request',
  'session/create': 'request',
  'session/prompt': 'request',
  'session/cancel': 'request',
  'session/selectModel': 'request',
  'session/rename': 'request',
  'session/fork': 'request',
  'session/updateQueue': 'request',
  'session/follow': 'request',
  'session/projections': 'request',
  'workspace/create': 'request',
  'workspace/archiveSession': 'request',
  'agentPresets/list': null,
  'settings/describe': null,
};

export function wrapDshArgs(method, payload) {
  const endpoint = String(method).replace(/\./g, '/');
  let body = payload ? { ...payload } : {};
  if (endpoint === 'session/prompt' && typeof body.requestId !== 'string') {
    body.requestId = randomUUID();
  }
  const wrapper = METHOD_ARG_WRAPPERS[endpoint];
  if (wrapper === null) return { args: {} };
  if (wrapper === undefined) return { args: body };
  return { args: { [wrapper]: body } };
}

export function inboxItemsOfProjections(values) {
  if (values === null || typeof values !== 'object') return [];
  const inbox = values.inbox;
  if (inbox === undefined) return [];
  if (inbox === null || typeof inbox !== 'object' || Array.isArray(inbox)) {
    throw new DshProtocolError('Invalid DSH session inbox projection');
  }
  const items = [];
  for (const boundary of ['next-turn', 'next-step']) {
    const list = inbox[boundary];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new DshProtocolError('Invalid DSH inbox boundary list');
    items.push(...list);
  }
  return items;
}

export function inboxItemIds(items) {
  return items.map((item) => {
    const id = item?.id;
    if (typeof id !== 'string' || !id) {
      throw new DshProtocolError('Invalid DSH inbox item id');
    }
    return id;
  });
}

export function blocksToText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

/**
 * Zero-dependency DSH 0.2.2-rc.1 HTTP RPC + `/api/remote.mux` client.
 * Never scrapes logs or reads `.credentials.yaml` to forge cookies.
 */
export class DshRpcClient {
  constructor({
    getConfig,
    fetchImpl = fetch,
    WebSocketImpl = WebSocket,
    logger = null,
  } = {}) {
    this.getConfig = getConfig || (() => ({}));
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.logger = logger;
    this.cookie = '';
    this._authPromise = null;
  }

  _cfg() {
    return this.getConfig()?.backend?.dsh || this.getConfig() || {};
  }

  _baseUrl() {
    const raw = String(this._cfg().baseUrl || 'http://127.0.0.1:8080').trim().replace(/\/+$/, '');
    if (!this._cfg().allowRemote && !isLoopbackBase(raw)) {
      throw new DshAuthError(`Refusing non-loopback DSH baseUrl (${raw}) when allowRemote=false`);
    }
    return raw;
  }

  invalidateAuth() {
    this.cookie = '';
  }

  async ensureAuth(signal) {
    if (this.cookie) return this.cookie;
    const cfg = this._cfg();
    if (cfg.cookie) {
      this.cookie = String(cfg.cookie);
      return this.cookie;
    }
    const token = String(cfg.authToken || '').trim();
    if (!token) {
      throw new DshAuthError('DSH authToken is not configured (refusing log scraping or .credentials.yaml minting)');
    }
    if (this._authPromise) return this._authPromise;

    this._authPromise = (async () => {
      const base = this._baseUrl();
      const url = new URL(base);
      url.pathname = '/';
      url.search = '';
      url.hash = '';
      url.searchParams.set('token', token);
      const res = await this.fetchImpl(url.toString(), {
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      const setCookie = res.headers.get('set-cookie') || '';
      await res.body?.cancel?.().catch(() => {});
      if (res.status === 401 || res.status === 403 || !setCookie) {
        throw new DshAuthError(`DSH explicit authToken exchange failed: HTTP ${res.status}`);
      }
      this.cookie = setCookie.split(';')[0];
      return this.cookie;
    })();

    try {
      return await this._authPromise;
    } finally {
      this._authPromise = null;
    }
  }

  async callUnary(method, payload = {}, signal = null, isRetry = false) {
    const base = this._baseUrl();
    const endpoint = String(method).replace(/\./g, '/');
    const cookie = await this.ensureAuth(signal);
    const rpcId = randomUUID();
    const reqBody = {
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload: wrapDshArgs(endpoint, payload),
    };
    const timeoutMs = Math.max(2000, Number(this._cfg().rpcTimeoutMs || 30_000));
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

    const res = await this.fetchImpl(`${base}/api/${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
      },
      body: JSON.stringify(reqBody),
      signal: sig,
    });

    if (res.status === 401) {
      await res.body?.cancel?.().catch(() => {});
      this.invalidateAuth();
      if (!isRetry) return this.callUnary(method, payload, signal, true);
      throw new DshAuthError(`DSH RPC ${endpoint} unauthorized (401)`);
    }

    const full = await res.json().catch(() => null);
    if (!full || full.type !== 'server-response' || full.rpcId !== rpcId || !full.result) {
      throw new DshProtocolError(`Invalid server-response for ${endpoint}`);
    }
    if (!full.result.ok) {
      const code = full.result.error?.code || 'unknown';
      const msg = full.result.error?.message || 'RPC rejected';
      const err = new Error(`DSH ${endpoint} failed: ${code}: ${msg}`);
      err.dshCode = code;
      throw err;
    }
    return full.result.value;
  }

  async stopSessionWork(sessionId, signal = null) {
    if (!sessionId) return { removed: 0 };
    let removed = 0;
    let firstErr = null;
    try {
      const proj = await this.callUnary('session/projections', { sessionId }, signal);
      const ids = inboxItemIds(inboxItemsOfProjections(proj?.values));
      for (const itemId of new Set(ids)) {
        try {
          await this.callUnary('session/updateQueue', {
            sessionId,
            itemId,
            action: { kind: 'remove' },
          }, signal);
          removed += 1;
        } catch (err) {
          if (err?.dshCode !== 'session/queue-item-not-found') throw err;
        }
      }
    } catch (err) {
      if (err?.dshCode !== 'session/not-found') firstErr = err;
    }

    try {
      await this.callUnary('session/cancel', { sessionId }, signal);
    } catch (err) {
      if (err?.dshCode !== 'session/not-found') firstErr ??= err;
    }

    if (firstErr) throw firstErr;
    return { removed };
  }

  async archiveSession(workspaceId, sessionId, signal = null) {
    if (!workspaceId || !sessionId) return;
    await this.callUnary('workspace/archiveSession', { workspaceId, sessionId }, signal);
  }

  /**
   * Open a `/api/remote.mux` WebSocket subscribed to `session/follow` and `$events`.
   */
  async openMuxStream({
    sessionId,
    maxMessages = 200,
    onSnapshot,
    onEvent,
    onApproval,
    onClose,
    signal,
  }) {
    const cookie = await this.ensureAuth(signal);
    const url = new URL('/api/remote.mux', this._baseUrl());
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

    const socket = new this.WebSocketImpl(url.toString(), { headers: { cookie } });
    const followStreamId = randomUUID();
    const eventsStreamId = randomUUID();
    let eventClientId = '';
    let closed = false;

    const closeAll = (why = 'closed') => {
      if (closed) return;
      closed = true;
      try {
        if (socket.readyState === 0 || socket.readyState === 1) socket.close();
      } catch { /* ignore */ }
      onClose?.(why);
    };

    const opened = new Promise((resolve, reject) => {
      const onOpen = () => {
        try {
          socket.send(JSON.stringify({
            type: 'open',
            streamId: followStreamId,
            endpoint: 'session/follow',
            payload: {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  maxMessages,
                },
              },
            },
          }));
          socket.send(JSON.stringify({
            type: 'open',
            streamId: eventsStreamId,
            endpoint: '$events',
            payload: { args: {} },
          }));
          resolve();
        } catch (err) {
          reject(err);
          closeAll('send_error');
        }
      };
      const onErr = (err) => {
        reject(new Error(`Mux WebSocket error: ${err?.message || 'error'}`));
        closeAll('ws_error');
      };
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onErr, { once: true });
    });

    socket.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data ?? ''));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string' || typeof msg.streamId !== 'string') return;

      if (msg.type === 'item' && msg.streamId === eventsStreamId && msg.value) {
        const val = msg.value;
        if (val.type === 'ready') {
          eventClientId = String(val.clientId || '');
        } else if (val.type === 'waterfall' && val.event === 'approval/request' && eventClientId) {
          const reqInfo = {
            clientId: eventClientId,
            eventId: val.eventId,
            sessionId: val.agentId,
            toolName: val.request?.toolName,
            callId: val.request?.callId,
            reason: val.request?.reason,
          };
          Promise.resolve(onApproval ? onApproval(reqInfo) : false).then((approved) => {
            const outcome = approved === true ? { approved: true, decision: 'allow' } : { approved: false, decision: 'deny' };
            return this.callUnary('$events/result', {
              clientId: reqInfo.clientId,
              eventId: reqInfo.eventId,
              outcome,
            });
          }).catch((e) => this.logger?.warn(`[dsh-mux] approval reply failed: ${e.message}`));
        }
        return;
      }

      if (msg.type === 'item' && msg.streamId === followStreamId && msg.value) {
        if (msg.value.type === 'snapshot') {
          onSnapshot?.(msg.value);
        } else if (msg.value.type === 'event') {
          onEvent?.(msg.value.event);
        }
        return;
      }

      if ((msg.type === 'end' || msg.type === 'error') && msg.streamId === followStreamId) {
        const code = msg.error?.code || msg.type;
        closeAll(`follow_${code}`);
      }
    });

    socket.addEventListener('close', () => closeAll('ws_close'), { once: true });
    signal?.addEventListener('abort', () => closeAll('aborted'), { once: true });

    await opened;
    return { close: () => closeAll('manual') };
  }
}
