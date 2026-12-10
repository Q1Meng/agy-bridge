import crypto from 'node:crypto';
import http from 'node:http';

/**
 * Minimal offline OneBot v11 HTTP + WebSocket server for tests.
 */
export async function createFakeOneBot({ retcodeForGroup = 0, wordingForGroup = '' } = {}) {
  const sent = [];
  const sockets = new Set();
  const wsUpgradeUrls = [];
  let groupRetcode = retcodeForGroup;
  let groupWording = wordingForGroup;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const action = (req.url || '/').replace(/^\//, '');
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}

      if (action === 'get_login_info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 999000, nickname: 'AGYTest' } }));
        return;
      }

      if (action === 'send_group_msg' && groupRetcode !== 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'failed', retcode: groupRetcode, wording: groupWording }));
        return;
      }

      sent.push({ action, body, auth: req.headers.authorization || '' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: sent.length } }));
    });
  });

  server.on('upgrade', (req, socket) => {
    wsUpgradeUrls.push(req.url || '');
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  function sendWsJson(obj) {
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
    const frame = Buffer.concat([header, payload]);
    for (const sock of sockets) {
      try { sock.write(frame); } catch {}
    }
  }

  return {
    port,
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    sent,
    wsUpgradeUrls,
    setGroupFailure(retcode, wording = '') {
      groupRetcode = retcode;
      groupWording = wording;
    },
    pushEvent: sendWsJson,
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise((r) => server.close(r));
    },
  };
}
