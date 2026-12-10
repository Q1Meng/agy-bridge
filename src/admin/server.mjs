import crypto from 'node:crypto';
import http from 'node:http';
import { writeJsonAtomic0600 } from '../core/config.mjs';

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

function safeEqualToken(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createReadBody(req) {
  return () => new Promise((resolve, reject) => {
    const MAX_BODY = 1_000_000;
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(message), { statusCode }));
    };
    const timer = setTimeout(() => fail(400, 'Request body timeout'), 30_000);
    timer.unref?.();

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) {
      fail(413, 'Request body too large');
      return;
    }

    req.on('data', (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > MAX_BODY) {
        req.pause();
        fail(413, 'Request body too large');
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Body must be a JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', () => fail(400, 'Request read error'));
    req.on('aborted', () => fail(400, 'Request aborted'));
  });
}

/**
 * Loopback-only HTTP Admin API server.
 */
export function createAdminServer({
  getConfig,
  configPath,
  store = null,
  security,
  backend,
  transport,
  pluginHost,
  onRestart,
  logger,
}) {
  const server = http.createServer(async (req, res) => {
    const sendJson = (obj, status = 200) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(body);
    };

    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }

      // Host header DNS-rebinding protection
      const boundPort = server.address()?.port ?? getConfig()?.admin?.port ?? 3100;
      const hostHeader = String(req.headers.host || '');
      const allowedHosts = new Set([
        `127.0.0.1:${boundPort}`,
        `localhost:${boundPort}`,
        `[::1]:${boundPort}`,
      ]);
      if (hostHeader && !allowedHosts.has(hostHeader)) {
        sendJson({ ok: false, error: 'Forbidden Host' }, 403);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson({ ok: true, backend: backend.name });
        return;
      }

      // Token authentication
      const expectedToken = String(getConfig()?.admin?.token || '').trim();
      if (expectedToken) {
        const headerToken = req.headers['x-console-token']
          || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!safeEqualToken(headerToken, expectedToken)) {
          sendJson({ ok: false, error: 'Unauthorized' }, 401);
          return;
        }
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json')) {
          sendJson({ ok: false, error: 'Content-Type must be application/json' }, 415);
          return;
        }
      }

      const readBody = createReadBody(req);

      if (req.method === 'GET' && url.pathname === '/api/status') {
        const cfg = getConfig();
        sendJson({
          ok: true,
          botId: cfg?.botId || transport.selfUserId || '',
          backend: backend.name,
          routes: backend.describeRoutes?.() || null,
          pool: backend.stats(),
          transport: transport.health(),
          plugins: pluginHost.listPlugins(),
          kickedGroups: security.listKickedGroups().length,
          quarantinedTurns: store?.countQuarantinedTurns?.() ?? 0,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/kicked-groups') {
        sendJson({ ok: true, groups: security.listKickedGroups() });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/kicked-groups/unblock') {
        const body = await readBody();
        const gid = String(body.groupId ?? '').trim();
        if (!/^\d+$/.test(gid)) {
          sendJson({ ok: false, error: 'groupId must be numeric' }, 400);
          return;
        }
        const removed = security.unmarkGroupKicked(gid);
        sendJson({ ok: true, removed });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/whitelist') {
        const cfg = getConfig();
        sendJson({ ok: true, allow: cfg.allow, deny: cfg.deny });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/whitelist') {
        const body = await readBody();
        const cfg = getConfig();
        if (Array.isArray(body.groups)) cfg.allow.groups = body.groups.map(String);
        if (Array.isArray(body.private)) cfg.allow.private = body.private.map(String);
        if (configPath) writeJsonAtomic0600(configPath, cfg);
        sendJson({ ok: true, allow: cfg.allow });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/plugins') {
        sendJson({ ok: true, plugins: pluginHost.listPlugins() });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/restart') {
        sendJson({ ok: true, message: 'Restarting...' });
        setTimeout(() => onRestart?.(), 300).unref?.();
        return;
      }

      // Plugin-registered routes
      for (const route of pluginHost.getAdminRoutes()) {
        if (route.method === req.method && route.path === url.pathname) {
          await route.handler(req, res, { url, readBody, sendJson, getConfig });
          return;
        }
      }

      sendJson({ ok: false, error: 'Not found' }, 404);
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      logger?.warn('Admin request error:', err.message);
      sendJson({ ok: false, error: err.message }, code);
    }
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      const host = getConfig()?.admin?.host || '127.0.0.1';
      const port = Number(getConfig()?.admin?.port ?? 3100);
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
