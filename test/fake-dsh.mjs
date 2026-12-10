import crypto from 'node:crypto';
import http from 'node:http';

/**
 * Minimal offline DSH 0.2.2-rc.1 HTTP RPC + `/api/remote.mux` server for tests.
 * Supports fault injection: stale `turn/end` on reconnect, `requestId` echo/omit,
 * `approval/request` events, 401 auth failure, and `inbox` projections.
 */
export async function createFakeDsh({
  validToken = 'dsh-test-token',
  omitRequestIdInEvents = false,
  staleSnapshotOnReconnect = false,
  emitApprovalOnPrompt = false,
  dropMuxOnFirstPrompt = false,
} = {}) {
  const calls = [];
  const sockets = new Map(); // socket -> { followStreamId, eventsStreamId, sessionId }
  const archived = [];
  const cancelled = [];
  const approvals = [];
  const historyBySession = new Map(); // sessionId -> event[]
  const inboxBySession = new Map(); // sessionId -> item[]
  let seq = 0;
  let promptCount = 0;

  function makeWsFrame(obj) {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    }
    return Buffer.concat([header, payload]);
  }

  function pushToSession(sessionId, frameBuilder) {
    for (const [sock, meta] of sockets.entries()) {
      if (meta.sessionId === sessionId && meta.followStreamId) {
        try {
          sock.write(makeWsFrame(frameBuilder(meta)));
        } catch { /* ignore */ }
      }
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/') {
      const tok = url.searchParams.get('token') || '';
      if (tok !== validToken) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'set-cookie': 'dsh-auth-test=valid-cookie; Path=/; HttpOnly' });
      res.end('ok');
      return;
    }

    const cookie = String(req.headers.cookie || '');
    if (!cookie.includes('dsh-auth-test=valid-cookie')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const endpoint = url.pathname.replace(/^\/api\//, '');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const rpcId = body.rpcId;
      const reqArg = body?.payload?.args?.request || body?.payload?.args?._request || body?.payload?.args || {};
      calls.push({ endpoint, reqArg });

      const replyOk = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }));
      };

      if (endpoint === 'workspace/create') {
        return replyOk({ workspace: { workspaceId: `ws_${++seq}` } });
      }
      if (endpoint === 'session/create') {
        const sid = `ses_${++seq}`;
        historyBySession.set(sid, []);
        inboxBySession.set(sid, []);
        return replyOk({ session: { sessionId: sid } });
      }
      if (endpoint === 'session/selectModel') {
        return replyOk({ ok: true });
      }
      if (endpoint === 'session/models') {
        return replyOk({ models: ['deepseek-v4.1-flash'] });
      }
      if (endpoint === 'session/projections') {
        const sid = reqArg.sessionId;
        return replyOk({ asOfSeq: seq, values: { inbox: { 'next-turn': inboxBySession.get(sid) || [], 'next-step': [] } } });
      }
      if (endpoint === 'session/updateQueue') {
        const sid = reqArg.sessionId;
        const list = (inboxBySession.get(sid) || []).filter((x) => x.id !== reqArg.itemId);
        inboxBySession.set(sid, list);
        return replyOk({ ok: true });
      }
      if (endpoint === 'session/cancel') {
        cancelled.push(reqArg.sessionId);
        return replyOk({ ok: true });
      }
      if (endpoint === 'workspace/archiveSession') {
        archived.push(reqArg.sessionId);
        return replyOk({ ok: true });
      }
      if (endpoint === '$events/result') {
        approvals.push(reqArg);
        return replyOk({ ok: true });
      }

      if (endpoint === 'session/prompt') {
        promptCount += 1;
        const sid = reqArg.sessionId;
        const requestId = reqArg.requestId || '';
        const promptText = typeof reqArg.prompt === 'string' ? reqArg.prompt : JSON.stringify(reqArg.prompt);
        const turnId = `dsh_turn_${promptCount}`;
        const hist = historyBySession.get(sid) || [];

        replyOk({ accepted: true, requestId });

        if (dropMuxOnFirstPrompt && promptCount === 1) {
          // Drop socket immediately; on reconnect if staleSnapshotOnReconnect is true,
          // history ONLY has a previous turn_0, not turn_1!
          setTimeout(() => {
            for (const [sock, meta] of sockets.entries()) {
              if (meta.sessionId === sid) {
                try { sock.destroy(); } catch {}
              }
            }
          }, 25);
          if (!staleSnapshotOnReconnect) {
            const evStart = { type: 'turn/start', data: { turn: turnId, ...(omitRequestIdInEvents ? {} : { requestId }) } };
            const evMsg = { type: 'assistant/message', data: { turn: turnId, message: { content: [{ type: 'text', text: JSON.stringify({ reply: ['重连恢复成功'] }) }] } } };
            const evEnd = { type: 'turn/end', data: { turn: turnId, reason: 'completed', ...(omitRequestIdInEvents ? {} : { requestId }) } };
            hist.push(evStart, evMsg, evEnd);
          }
          return;
        }

        setTimeout(() => {
          if (emitApprovalOnPrompt) {
            for (const [sock, meta] of sockets.entries()) {
              if (meta.sessionId === sid && meta.eventsStreamId) {
                sock.write(makeWsFrame({
                  type: 'item',
                  streamId: meta.eventsStreamId,
                  value: {
                    type: 'waterfall',
                    event: 'approval/request',
                    eventId: `ev_${++seq}`,
                    agentId: sid,
                    request: { toolName: 'bash', callId: 'c1', reason: 'test' },
                  },
                }));
              }
            }
          }

          const evStart = { type: 'turn/start', data: { turn: turnId, ...(omitRequestIdInEvents ? {} : { requestId }), userText: promptText } };
          const evChunk = { type: 'assistant/chunk', data: { turn: turnId, text: 'CHUNK_SHOULD_BE_IGNORED' } };
          const replyObj = { reply: [`DSH回复:${promptText.slice(0, 20)}`] };
          const evMsg = { type: 'assistant/message', data: { turn: turnId, message: { content: [{ type: 'text', text: JSON.stringify(replyObj) }] } } };
          const evEnd = { type: 'turn/end', data: { turn: turnId, reason: 'completed', ...(omitRequestIdInEvents ? {} : { requestId }) } };
          hist.push(evStart, evMsg, evEnd);

          pushToSession(sid, (m) => ({ type: 'item', streamId: m.followStreamId, value: { type: 'event', event: evStart } }));
          pushToSession(sid, (m) => ({ type: 'item', streamId: m.followStreamId, value: { type: 'event', event: evChunk } }));
          pushToSession(sid, (m) => ({ type: 'item', streamId: m.followStreamId, value: { type: 'event', event: evMsg } }));
          pushToSession(sid, (m) => ({ type: 'item', streamId: m.followStreamId, value: { type: 'event', event: evEnd } }));
        }, 25);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  server.on('upgrade', (req, socket) => {
    const cookie = String(req.headers.cookie || '');
    if (!cookie.includes('dsh-auth-test=valid-cookie')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const meta = { followStreamId: '', eventsStreamId: '', sessionId: '' };
    sockets.set(socket, meta);
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          return;
        }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.subarray(off + (masked ? 4 : 0), need);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(need);

        if ((buf[0] & 0x0f) === 0x08) continue;
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if (msg.type === 'open' && msg.endpoint === 'session/follow') {
          meta.followStreamId = msg.streamId;
          meta.sessionId = msg.payload?.args?.request?.address?.sessionId || '';
          const records = historyBySession.get(meta.sessionId) || [];
          socket.write(makeWsFrame({
            type: 'item',
            streamId: meta.followStreamId,
            value: { type: 'snapshot', records },
          }));
        } else if (msg.type === 'open' && msg.endpoint === '$events') {
          meta.eventsStreamId = msg.streamId;
          socket.write(makeWsFrame({
            type: 'item',
            streamId: meta.eventsStreamId,
            value: { type: 'ready', clientId: 'fake_client_1' },
          }));
        }
      }
    });

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    archived,
    cancelled,
    approvals,
    seedHistory(sessionId, events) {
      historyBySession.set(sessionId, [...events]);
    },
    async close() {
      for (const s of sockets.keys()) {
        try { s.destroy(); } catch {}
      }
      await new Promise((r) => server.close(r));
    },
  };
}
