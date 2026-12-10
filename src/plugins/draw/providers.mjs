import net from 'node:net';
import { safeFetchBuffer } from '../../core/net.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isValidStaticImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

export function isValidGif(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6) return false;
  const h = buf.subarray(0, 6).toString('ascii');
  return h === 'GIF87a' || h === 'GIF89a';
}

const ASPECT_TO_SIZE = {
  '1:1': '1024x1024',
  '16:9': '1536x1024',
  '9:16': '1024x1536',
};

const ASPECT_TO_SIZE_4K = {
  '1:1': '2048x2048',
  '16:9': '3072x2048',
  '9:16': '2048x3072',
};

const customProviders = new Map();

export function registerDrawProvider(name, fn) {
  if (!name || typeof fn !== 'function') throw new TypeError('Draw provider name and function required');
  customProviders.set(String(name).toLowerCase(), fn);
}

/**
 * Call an OpenAI-compatible `/v1/images/generations` endpoint.
 */
export async function callOpenAiImageProvider(channelCfg, req, { fetchImpl = fetch } = {}) {
  const rawBase = String(channelCfg.baseUrl || '').replace(/\/+$/, '');
  if (!rawBase) throw new Error('Draw baseUrl is not configured');

  const url = /\/v1$/i.test(rawBase) ? `${rawBase}/images/generations` : `${rawBase}/v1/images/generations`;
  const headers = { 'content-type': 'application/json' };
  const apiKey = String(channelCfg.apiKey || '').trim();
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const is4k = req.quality === '4k';
  const body = {
    model: String(channelCfg.model || 'gpt-image-1'),
    prompt: req.prompt,
    size: is4k
      ? (ASPECT_TO_SIZE_4K[req.aspectRatio] || '2048x2048')
      : (ASPECT_TO_SIZE[req.aspectRatio] || '1024x1024'),
    response_format: 'b64_json',
  };
  if (is4k) body.quality = 'hd';
  if (req.mode === 'gif') {
    body.output_format = 'gif';
    if (req.frameCount) body.frame_count = Number(req.frameCount);
    if (req.frameDurationMs) body.frame_duration_ms = Number(req.frameDurationMs);
    if (req.background) body.background = String(req.background);
  }

  const timeoutMs = Math.max(5000, Number(channelCfg.timeoutMs || 180_000));
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    let detail = '';
    try {
      const j = await res.json();
      detail = j?.error?.message || (typeof j?.error === 'string' ? j.error : '') || j?.detail || j?.message || '';
    } catch {}
    throw new Error(`Draw API ${res.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
  }

  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  if (ct.startsWith('image/')) {
    return Buffer.from(await res.arrayBuffer());
  }

  const data = await res.json();
  const item = data?.data?.[0];
  if (item?.b64_json) {
    return Buffer.from(item.b64_json, 'base64');
  }
  if (item?.url) {
    const dl = await safeFetchBuffer(item.url, { fetchImpl, maxBytes: 16 * 1024 * 1024, timeoutMs: 30_000 });
    return dl.buffer;
  }
  throw new Error('Draw API returned no image payload');
}

/**
 * Call a local Unix domain socket drawing daemon (newline JSON -> raw image buffer or QQ_DRAW_ERR:...).
 */
export function callUnixSocketDrawProvider(channelCfg, req, { connectSocket = net.createConnection } = {}) {
  const socketPath = String(channelCfg.socketPath || '').trim();
  if (!socketPath) throw new Error('Draw socketPath is not configured');

  const timeoutMs = Math.max(1000, Number(channelCfg.timeoutMs || 240_000));
  const maxBytes = Math.max(1024, Number(channelCfg.maxBytes || 16 * 1024 * 1024));
  const payload = JSON.stringify({
    prompt: req.prompt,
    aspectRatio: req.aspectRatio || '1:1',
    ...(req.quality ? { quality: req.quality } : {}),
    ...(req.mode === 'gif'
      ? {
          output_format: 'gif',
          ...(req.frameCount ? { frame_count: Number(req.frameCount) } : {}),
          ...(req.frameDurationMs ? { frame_duration_ms: Number(req.frameDurationMs) } : {}),
          ...(req.background ? { background: String(req.background) } : {}),
        }
      : {}),
  }) + '\n';

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const sock = connectSocket({ path: socketPath });

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners();
      if (!sock.destroyed) sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => finish(new Error('Drawing socket timed out')), timeoutMs);
    timer.unref?.();

    sock.once('error', (e) => finish(new Error(`Drawing socket error: ${e.message}`)));
    sock.once('connect', () => sock.end(payload));
    sock.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(new Error('Drawing output exceeds maxBytes'));
        return;
      }
      chunks.push(chunk);
    });
    sock.once('end', () => {
      const buf = Buffer.concat(chunks, total);
      if (buf.subarray(0, 12).toString('utf8') === 'QQ_DRAW_ERR:') {
        const msg = buf.subarray(12).toString('utf8').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
        finish(new Error(`Drawing service error: ${msg}`));
        return;
      }
      finish(null, buf);
    });
  });
}

export async function runDrawChannel(channelCfg, req, deps = {}) {
  const provider = String(channelCfg?.provider || 'openai-http').toLowerCase();
  if (customProviders.has(provider)) {
    return customProviders.get(provider)(channelCfg, req, deps);
  }
  if (provider === 'unix-socket') {
    return callUnixSocketDrawProvider(channelCfg, req, deps);
  }
  return callOpenAiImageProvider(channelCfg, req, deps);
}
