import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Default configuration shape for agy-bridge.
 */
export function defaultConfig() {
  return {
    botId: '',
    ownerQQ: '',
    botNickname: 'AGY',
    enginesFile: '',
    engines: {},
    leasesDbPath: '',
    routing: {
      defaultEngine: '',
      overrides: {},
    },
    persona: {
      name: 'default',
      dir: './data/personas',
    },
    onebot: {
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      wsToken: '',
      accessToken: '',
      sendDelayMs: 600,
    },
    admin: {
      host: '127.0.0.1',
      port: 3100,
      token: '',
    },
    allow: {
      groups: [],
      private: [],
      privateFromGroupChatters: true,
      allowAllWhenEmpty: false,
    },
    deny: {
      groups: [],
      private: [],
      users: [],
    },
    proxy: {
      url: 'http://127.0.0.1:7890',
    },
    backend: {
      type: 'agy-acp',
      bin: 'agy',
      geminiDir: '',
      model: 'gemini-4-neon-low',
      thoughtLevel: 'medium',
      maxSlots: 4,
      idleTtlMs: 3600_000,
      maxTurns: 30,
      maxContextTokens: 80_000,
      maxCompactions: 2,
      maxAgeMs: 86_400_000,
      maxTranscriptBytes: 300 * 1024,
      transcriptSubdir: 'antigravity-cli',
      ownerUnrestricted: true,
      dsh: {
        baseUrl: 'http://127.0.0.1:8080',
        allowRemote: false,
        authToken: '',
        mode: 'decision',
        preset: 'qq-chat-clean',
        provider: '',
        model: '',
        reasoningEffort: '',
        timeoutMs: 180_000,
        maxTurns: 30,
        maxAgeMs: 86_400_000,
        maxConcurrent: 3,
        visionMode: 'placeholder',
      },
    },
    plugins: {
      'chat-rhythm': {
        enabled: true,
        batchWindowMs: 1200,
        maxBatchRows: 12,
        replyOnMention: true,
        proactiveEnabled: false,
        proactiveProb: 0.15,
        closureSilenceMs: 300_000,
        fishGuardLimit: 4,
        fishGuardWindowMs: 60_000,
        maxPerMinute: 12,
      },
      memory: {
        enabled: true,
        maxRecallItems: 4,
        maxRecallChars: 600,
        maxL0Chars: 450,
        injectGroupMemory: true,
      },
      'ops-commands': {
        enabled: true,
      },
      draw: {
        enabled: true,
        cooldownMs: 30_000,
        denyGroups: [],
        globalMutex: false,
        image: {
          enabled: true,
          provider: 'openai-http',
          baseUrl: '',
          apiKey: '',
          model: 'gpt-image-1',
          socketPath: '',
          timeoutMs: 180_000,
        },
        gif: {
          enabled: false,
          provider: 'unix-socket',
          baseUrl: '',
          apiKey: '',
          model: '',
          socketPath: '',
          timeoutMs: 240_000,
        },
      },
      sticker: {
        enabled: true,
        cooldownMs: 15_000,
      },
      'private-persona': {
        enabled: true,
      },
      diary: {
        enabled: true,
        time: '23:30',
        greeting: {
          enabled: false,
          time: '08:00',
          targetGroups: [],
          messageTemplate: '早安呀，新的一天开始啦~',
        },
      },
      'voice-tts': {
        enabled: false,
        provider: 'openai',
        apiUrl: '',
        apiKey: '',
        model: 'tts-1',
        ttsVoice: 'alloy',
        speed: 0,
        responseFormat: 'wav',
        region: '',
        appId: '',
        cluster: '',
        timeoutMs: 60_000,
      },
      'video-extract': {
        enabled: false,
        ytdlpBin: '/usr/local/bin/yt-dlp',
        cooldownMs: 20_000,
        dedupMs: 300_000,
        maxConcurrent: 2,
        maxBytes: 28 * 1024 * 1024,
      },
      'web-search': {
        enabled: true,
        provider: 'auto',
        apiProvider: 'deepseek',
        apiKey: '',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        baseUrl: '',
        model: 'deepseek-v4-flash',
        maxResults: 6,
        maxRoundsPerTurn: 3,
        timeoutMs: 15_000,
      },
      knowledge: {
        enabled: true,
        dir: '',
        maxChunkChars: 500,
        autoRecallMaxItems: 3,
        autoRecallMaxChars: 900,
        maxSearchItems: 6,
        embedding: {
          enabled: false,
          baseUrl: '',
          apiKey: '',
          model: 'BAAI/bge-m3',
          allowLocal: true,
          timeoutMs: 15_000,
        },
      },
    },
  };
}

function deepMerge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Normalize raw config object against defaults.
 */
export function normalizeConfig(raw = {}) {
  const merged = deepMerge(defaultConfig(), raw);
  merged.botId = String(merged.botId ?? '').trim();
  merged.ownerQQ = String(merged.ownerQQ ?? '').trim();
  merged.enginesFile = String(merged.enginesFile ?? '').trim();
  merged.leasesDbPath = String(merged.leasesDbPath ?? '').trim();
  merged.allow.groups = (merged.allow.groups || []).map(String);
  merged.allow.private = (merged.allow.private || []).map(String);
  merged.deny.groups = (merged.deny.groups || []).map(String);
  merged.deny.private = (merged.deny.private || []).map(String);
  merged.deny.users = (merged.deny.users || []).map(String);
  return merged;
}

/**
 * Resolve config path and data directory from environment or cwd.
 */
export function resolvePaths(cwd = process.cwd()) {
  const configPath = path.resolve(process.env.AGY_BRIDGE_CONFIG || path.join(cwd, 'config.json'));
  const dataDir = path.resolve(process.env.AGY_BRIDGE_DATA_DIR || path.join(cwd, 'data'));
  return { configPath, dataDir };
}

/**
 * Atomically write JSON file with strict 0o600 permissions.
 */
export function writeJsonAtomic0600(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* ignore on win32 */ }
}

/**
 * Load config from disk (or defaults if missing). Strips UTF-8 BOM.
 */
export function loadConfigWithRaw(configPath) {
  if (!configPath || !fs.existsSync(configPath)) {
    return { raw: {}, cfg: normalizeConfig({}) };
  }
  const rawText = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
  const raw = JSON.parse(rawText || '{}');
  return { raw, cfg: normalizeConfig(raw) };
}

export function loadConfig(configPath) {
  return loadConfigWithRaw(configPath).cfg;
}

const VALID_BACKEND_TYPES = new Set(['agy-acp', 'dsh', 'router']);
const VALID_HARNESS_TYPES = new Set(['agy-acp', 'dsh']);

export function loadEnginesRegistry(cfg, configPath = '') {
  let fromFile = {};
  if (cfg?.enginesFile) {
    const baseDir = configPath ? path.dirname(path.resolve(configPath)) : process.cwd();
    const resolved = path.isAbsolute(cfg.enginesFile) ? cfg.enginesFile : path.resolve(baseDir, cfg.enginesFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`enginesFile not found: ${resolved}`);
    }
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '') || '{}');
    fromFile = parsed?.engines && typeof parsed.engines === 'object' ? parsed.engines : parsed;
  }
  const merged = {
    ...(fromFile && typeof fromFile === 'object' ? fromFile : {}),
    ...(cfg?.engines && typeof cfg.engines === 'object' ? cfg.engines : {}),
  };
  for (const [id, def] of Object.entries(merged)) {
    const harness = String(def?.harness || def?.type || '').trim().toLowerCase();
    if (!VALID_HARNESS_TYPES.has(harness)) {
      throw new Error(`Unknown harness "${harness}" for engine "${id}"`);
    }
  }
  return merged;
}

/**
 * Strict config validator: rejects unknown backend types (no silent ACP fallback)
 * and enforces explicit connection/port/botId in multi-instance N:M configs (Gate #3).
 */
export function validateInstanceConfig(raw = {}, cfg = normalizeConfig(raw), engines = {}) {
  const bType = String(cfg?.backend?.type || 'agy-acp').trim().toLowerCase();
  if (!VALID_BACKEND_TYPES.has(bType)) {
    throw new Error(`Unknown backend.type: "${bType}" (expected agy-acp, dsh, or router)`);
  }

  const isMulti = Boolean(
    raw?.botId
    || raw?.enginesFile
    || raw?.routing?.defaultEngine
    || bType === 'router'
    || (raw?.engines && Object.keys(raw.engines).length > 0),
  );

  if (isMulti) {
    if (!/^\d+$/.test(String(raw?.botId || '').trim())) {
      throw new Error('Multi-instance config requires explicit numeric botId');
    }
    if (!String(raw?.onebot?.wsUrl || '').trim() || !String(raw?.onebot?.httpUrl || '').trim()) {
      throw new Error('Multi-instance config requires explicit onebot.wsUrl and onebot.httpUrl');
    }
    if (raw?.admin?.port === undefined || raw?.admin?.port === null) {
      throw new Error('Multi-instance config requires explicit admin.port');
    }
  }

  if (bType === 'router' || raw?.routing?.defaultEngine) {
    const defId = String(cfg?.routing?.defaultEngine || '').trim();
    if (!defId || !engines[defId]) {
      throw new Error(`Routing defaultEngine "${defId}" is not defined in engines registry`);
    }
    for (const [chatKey, eid] of Object.entries(cfg?.routing?.overrides || {})) {
      if (!engines[String(eid)]) {
        throw new Error(`Routing override for "${chatKey}" references unknown engine "${eid}"`);
      }
    }
  }
}

/**
 * Collect all configured secret strings for log redaction.
 */
export function collectConfigSecrets(cfg, engines = {}) {
  const secrets = [
    cfg?.onebot?.wsToken,
    cfg?.onebot?.accessToken,
    cfg?.admin?.token,
    cfg?.backend?.dsh?.authToken,
    cfg?.plugins?.draw?.image?.apiKey,
    cfg?.plugins?.draw?.gif?.apiKey,
    cfg?.plugins?.['voice-tts']?.apiKey,
    cfg?.plugins?.['web-search']?.apiKey,
    cfg?.plugins?.knowledge?.embedding?.apiKey,
  ];
  for (const eng of Object.values(engines || {})) {
    if (eng?.authToken) secrets.push(eng.authToken);
    if (eng?.apiKey) secrets.push(eng.apiKey);
  }
  return secrets.filter((s) => typeof s === 'string' && s.length >= 6);
}
