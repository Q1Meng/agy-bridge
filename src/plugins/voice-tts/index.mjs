import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TtsProviderRegistry } from './providers.mjs';

const SUPPORTED_FORMATS = new Set(['wav', 'mp3', 'opus', 'aac', 'flac']);

export function wavDurationMs(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return 0;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 20 <= buf.length) byteRate = buf.readUInt32LE(off + 16);
    if (id === 'data') {
      if (!byteRate || !size) return 0;
      return Math.round((size / byteRate) * 1000);
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

export function normalizeResponseFormat(fmt) {
  const f = String(fmt || 'wav').trim().toLowerCase();
  return SUPPORTED_FORMATS.has(f) ? f : 'wav';
}

export function ttsKey({ baseUrl, text, provider, model, voice, speed, responseFormat, cacheVersion }) {
  const normProv = String(provider || 'openai').trim().toLowerCase();
  return crypto
    .createHash('sha1')
    .update(JSON.stringify([
      String(baseUrl || '').replace(/\/+$/, ''),
      cacheVersion ?? 0,
      String(text || ''),
      normProv,
      String(model || ''),
      String(voice || ''),
      Number(speed) || 0,
      normalizeResponseFormat(responseFormat),
    ]))
    .digest('hex');
}

export function pruneCache(dir, { maxFiles = 400, maxBytes = 150 * 1024 * 1024 } = {}) {
  let entries;
  try {
    entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(wav|mp3|opus|aac|flac)$/i.test(e.name))
      .map((e) => {
        const p = path.join(dir, e.name);
        try {
          const st = fs.statSync(p);
          return { p, size: st.size, at: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return { removed: 0, files: 0, bytes: 0 };
  }
  let total = entries.reduce((n, e) => n + e.size, 0);
  let count = entries.length;
  if (count <= maxFiles && total <= maxBytes) return { removed: 0, files: count, bytes: total };

  entries.sort((a, b) => a.at - b.at);
  let removed = 0;
  for (const e of entries) {
    if (count <= maxFiles && total <= maxBytes) break;
    try {
      fs.unlinkSync(e.p);
      count -= 1;
      total -= e.size;
      removed += 1;
    } catch {}
  }
  return { removed, files: count, bytes: total };
}

/**
 * Synthesize text to a cached audio file via the configured TTS provider.
 */
export async function synthesizeToFile({
  text,
  provider = 'openai',
  baseUrl = '',
  apiKey = '',
  model = '',
  voice = '',
  character = '',
  speed = 0,
  responseFormat = 'wav',
  region = '',
  appId = '',
  cluster = '',
  timeoutMs = 60_000,
  cacheVersion = 0,
  outDir,
  registry = new TtsProviderRegistry(),
  fetchImpl = fetch,
} = {}) {
  const say = String(text ?? '').trim();
  if (!say) throw new Error('TTS text is empty');
  if (!outDir) throw new Error('TTS outDir is required');
  fs.mkdirSync(outDir, { recursive: true });

  const normProvider = String(provider || 'openai').trim().toLowerCase();
  const ext = normalizeResponseFormat(responseFormat);
  const url = String(baseUrl || '').replace(/\/+$/, '');
  if (!url && normProvider !== 'voxd' && normProvider !== 'azure' && normProvider !== 'elevenlabs' && normProvider !== 'fish' && normProvider !== 'minimax' && normProvider !== 'volcengine') {
    throw new Error(`TTS endpoint missing for provider=${normProvider}`);
  }
  const effectiveVoice = String(voice || (normProvider === 'openai' ? 'alloy' : ''));
  const keyBaseUrl = normProvider === 'openai' ? url.replace(/\/v1$/i, '') : url;
  const key = ttsKey({
    baseUrl: keyBaseUrl,
    text: say,
    provider: normProvider,
    model,
    voice: effectiveVoice,
    speed,
    responseFormat: ext,
    cacheVersion,
  });
  const file = path.join(outDir, `${key}.${ext}`);
  if (fs.existsSync(file)) {
    const st = fs.statSync(file);
    if (st.size > 16) {
      const dur = ext === 'wav' ? wavDurationMs(fs.readFileSync(file)) : 0;
      return { path: file, format: ext, durationMs: dur, cached: true };
    }
  }

  const out = await registry.synthesize(normProvider, {
    text: say,
    baseUrl: url,
    apiKey: String(apiKey || '').trim(),
    model: String(model || ''),
    voice: effectiveVoice,
    character: String(character || ''),
    speed: Number(speed) || 0,
    responseFormat: ext,
    region,
    appId,
    cluster,
    timeoutMs: Math.max(1000, Number(timeoutMs) || 60_000),
  }, { fetchImpl });

  const buf = out.buffer;
  const minBytes = ext === 'wav' ? 45 : 16;
  if (!Buffer.isBuffer(buf) || buf.length < minBytes) {
    throw new Error('TTS returned empty audio buffer');
  }

  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  pruneCache(outDir);

  const dur = Number(out.durationMs) || (ext === 'wav' ? wavDurationMs(buf) : 0);
  return { path: file, format: ext, durationMs: dur, cached: false };
}

/**
 * M8 Plugin: Mainstream Multi-Provider Voice TTS (default disabled).
 */
export function createVoiceTtsPlugin({ registry = new TtsProviderRegistry(), fetchImpl = fetch } = {}) {
  return {
    name: 'voice-tts',
    registry,

    actions: [
      {
        name: 'voice',
        description: '{type:"voice",text,voice?}',
        validate(a) {
          if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > 300) {
            throw new TypeError('Invalid voice text');
          }
        },
        async execute(a, turnCtx, ctx) {
          const cfg = ctx.getConfig()?.plugins?.['voice-tts'] || {};
          const outDir = path.join(ctx.dataDir, 'voice-tts');
          const res = await synthesizeToFile({
            text: a.text,
            provider: cfg.provider || 'openai',
            baseUrl: cfg.apiUrl || cfg.baseUrl || '',
            apiKey: cfg.apiKey || '',
            model: cfg.model || '',
            voice: a.voice || cfg.ttsVoice || '',
            character: cfg.character || '',
            speed: cfg.speed || 0,
            responseFormat: cfg.responseFormat || 'wav',
            region: cfg.region || '',
            appId: cfg.appId || '',
            cluster: cfg.cluster || '',
            timeoutMs: cfg.timeoutMs || 60_000,
            cacheVersion: cfg.cacheVersion || 0,
            outDir,
            registry,
            fetchImpl,
          });
          const buf = fs.readFileSync(res.path);
          await ctx.transport.sendSegments(
            { kind: turnCtx.kind, id: turnCtx.targetId },
            [{ type: 'record', data: { file: `base64://${buf.toString('base64')}` } }],
          );
          return { ok: true, format: res.format, durationMs: res.durationMs, cached: res.cached };
        },
      },
    ],

    adminRoutes: [
      {
        method: 'GET',
        path: '/api/voice/providers',
        handler: async (_req, _res, { sendJson }) => {
          sendJson({ ok: true, providers: registry.list() });
        },
      },
    ],
  };
}
