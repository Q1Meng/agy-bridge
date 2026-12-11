import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { AgentBackend } from '../interface.mjs';
import { DirectFault, rpcFault } from './faults.mjs';

const hash = (s) => createHash('sha256').update(String(s)).digest('hex');

const READ_ONLY_PATTERNS = [
  /^\s*(cat|head|tail|less|more|bat)\s/i,
  /^\s*(ls|ll|la|tree|stat|file|du|df)\s/i,
  /^\s*(grep|egrep|rg|ag|ack)\s/i,
  /^\s*(sed\s+-n|awk\s)/i,
  /^\s*(find|fd|locate|which|whereis|type)\s/i,
  /^\s*(git\s+(status|log|diff|show|branch|remote|rev-parse|describe))\s/i,
  /^\s*(node|python3?|deno)\s+(-v|--version|-e\s+['"]console)/i,
  /^\s*(npm|pnpm|yarn)\s+(ls|list|view|info)\s/i,
  /^\s*(wc|sort|uniq|cut|tr|jq|column|nl|diff|cmp|md5sum|sha256sum)\s/i,
  /^\s*(ps|top|htop|free|uptime|whoami|id|uname|date|pwd|echo|env|printenv)\b/i,
  /^\s*(systemctl\s+(status|is-active|list-units|show))\s/i,
  /^\s*(journalctl|dmesg)\s/i,
  /^\s*(curl|wget)\s+.*(-s|-I|--head)\b/i,
];

const UNSAFE_PIPE_STAGE_RE = /^\s*(tee|xargs|rm|rmdir|mv|cp|chmod|chown|chgrp|dd|mkfs|kill|pkill|systemctl\s+(?:start|stop|restart|enable|disable)|sh|bash|zsh|python3?|node)\b/i;

/**
 * Hardened read-only command detector.
 * Rejects command chaining, subshells, redirections, unsafe pipe targets, and mutating `find` flags.
 */
export function isReadOnlyCommand(cmd) {
  const text = String(cmd || '').trim();
  if (!text) return false;
  if (/[\r\n;`]|\|\||&&|\$\(/.test(text)) return false;
  if (/[>]{1,2}(?!&)\s*\S/.test(text)) return false;

  const segments = text.split('|').map((s) => s.trim());
  if (!segments.length || segments.some((s) => !s)) return false;

  const first = segments[0];
  if (/\bsed\s+-i/.test(first)) return false;
  if (/^\s*find\b/i.test(first) && /\s-(delete|exec|execdir|ok|okdir|fprint)\b/i.test(first)) {
    return false;
  }
  if (!READ_ONLY_PATTERNS.some((re) => re.test(first))) return false;

  for (let i = 1; i < segments.length; i += 1) {
    if (UNSAFE_PIPE_STAGE_RE.test(segments[i])) return false;
  }
  return true;
}

function killChildTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      child.kill('SIGKILL');
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
  }
}

class Slot {
  constructor(slotKey, cwd, privilege, opts) {
    this.slotKey = slotKey;
    this.cwd = cwd;
    this.privilege = privilege;
    this.opts = opts;
    this.child = null;
    this.seq = 0;
    this.pending = null;
    this.buffer = '';
    this.failed = null;
    this.closed = false;
    this.sessionId = null;
    this.policy = '';
    this.turns = 0;
    this.lastUsedAt = Date.now();
    this.lastContextTokens = 0;
    this.compactions = 0;
    this.createdAt = Date.now();
    this.onUpdate = null;
    this.onToolActivity = null;
    this.toolCallSeen = false;
    this._exited = null;
    this.busy = false;
    this.pendingCount = 0;
    this._chain = Promise.resolve();
    this._onFree = opts.onFree;
  }

  exclusive(fn) {
    const wrapped = async () => {
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
        this.pendingCount = Math.max(0, this.pendingCount - 1);
        this.lastUsedAt = Date.now();
        this._onFree?.();
      }
    };
    const run = this._chain.then(wrapped, wrapped);
    this._chain = run.then(() => {}, () => {});
    return run;
  }

  async start(deadline) {
    if (this.child && !this.closed) return;
    const args = ['acp', '--stdio'];
    if (!this.privilege.owner) args.push('--sandbox');
    args.push('--include-default-customizations=false', '--gemini-dir', this.opts.geminiDir());

    const bin = this.opts.bin();
    const isJsScript = /\.(?:mjs|cjs|js)$/i.test(bin);
    const cmd = isJsScript ? process.execPath : bin;
    const spawnArgs = isJsScript ? [bin, ...args] : args;

    const child = spawn(cmd, spawnArgs, {
      cwd: this.cwd,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        HOME: homedir(),
        LANG: 'C.UTF-8',
        ...(this.opts.proxyUrl()
          ? {
              https_proxy: this.opts.proxyUrl(),
              http_proxy: this.opts.proxyUrl(),
              no_proxy: 'localhost,127.0.0.1,::1',
            }
          : {}),
      },
    });

    this.child = child;
    this.buffer = '';
    this.failed = null;
    this.closed = false;

    this._exited = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        this.closed = true;
        const why = signal ? `signal ${signal}` : `code ${code}`;
        this._fail(Object.assign(new Error(`Direct ACP disconnected (${why})`), { acpExit: { code, signal } }));
        resolve();
      });
    });
    child.once('error', (e) => {
      this._fail(Object.assign(new Error('Direct ACP startup failed'), { acpSpawnError: String(e?.code || e?.message || '') }));
    });
    child.stdin.on('error', () => this._fail(new Error('Direct ACP input closed')));
    child.stdout.setEncoding('utf8').on('data', (chunk) => this._onData(chunk));

    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agy-bridge', version: '1' },
    }, deadline);
    if (init?.protocolVersion !== 1) throw new Error('Unsupported ACP version');
  }

  _markToolActivity(cmd) {
    if (this.toolCallSeen) return;
    if (isReadOnlyCommand(cmd)) return;
    this.toolCallSeen = true;
    try { this.onToolActivity?.({ command: String(cmd || '').slice(0, 200) }); } catch { /* ignore */ }
  }

  _fail(err) {
    this.failed ??= err;
    const p = this.pending;
    this.pending = undefined;
    if (p) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(this.failed);
    }
    if (!this.closed && this.child?.pid) {
      killChildTree(this.child);
    }
  }

  _write(obj) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  }

  _onData(chunk) {
    if (this.failed) return;
    try {
      this.buffer += chunk;
      if (this.buffer.length > 16 * 1024 * 1024) throw new Error('Direct ACP frame too large');
      let n;
      while ((n = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, n).trim();
        this.buffer = this.buffer.slice(n + 1);
        if (line) this._dispatch(JSON.parse(line));
      }
    } catch (e) {
      this._fail(e instanceof SyntaxError ? new Error('Invalid ACP JSON') : e);
    }
  }

  _dispatch(m) {
    if (m.jsonrpc !== '2.0') throw new Error('Invalid ACP frame');
    if (m.method && m.id != null) {
      if (m.method === 'session/request_permission') {
        if (this.privilege.owner) {
          const allow = m.params?.options?.find(
            (o) => String(o.kind || '').startsWith('allow') && typeof o.optionId === 'string',
          );
          const cmd = m.params?.toolCall?.args?.CommandLine
            || m.params?.toolCall?.args?.command
            || m.params?.toolCall?.title || '';
          this._markToolActivity(cmd);
          this._write({ id: m.id, result: { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } });
        } else {
          const deny = m.params?.options?.find(
            (o) => ['reject_once', 'reject_always'].includes(o.kind) && typeof o.optionId === 'string',
          );
          this._write({ id: m.id, result: { outcome: deny ? { outcome: 'selected', optionId: deny.optionId } : { outcome: 'cancelled' } } });
        }
      } else {
        this._write({ id: m.id, error: { code: -32601, message: 'Local tools unavailable' } });
      }
      return;
    }

    if (m.method === 'session/update') {
      const kind = m.params?.update?.sessionUpdate;
      if (!this.privilege.owner && this.pending?.method === 'session/prompt'
          && ['tool_call', 'tool_call_update'].includes(kind)) {
        throw new Error('Direct ACP tool use blocked');
      }
      if (this.privilege.owner && kind === 'tool_call') {
        const tl = m.params?.update?.toolCall || m.params?.update || {};
        this._markToolActivity(tl?.args?.CommandLine || tl?.args?.command || tl?.title || '');
      }
      if (this.pending?.method === 'session/prompt' && typeof this.onUpdate === 'function') {
        this.onUpdate(m.params);
      }
      return;
    }

    if (m.id == null) return;
    if (!this.pending || this.pending.id !== m.id) throw new Error('Unexpected ACP response');
    const p = this.pending;
    this.pending = undefined;
    if (p.timer) clearTimeout(p.timer);
    if (m.error || !('result' in m)) {
      const err = rpcFault(m.error);
      if (err && typeof err === 'object' && !err.directStage) err.directStage = p.method || '';
      p.reject(err);
    } else {
      p.resolve(m.result);
    }
  }

  request(method, params, deadline) {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      const entry = { id: ++this.seq, method, resolve, reject, timer: null };
      if (deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        entry.timer = setTimeout(() => {
          if (this.pending === entry) this._fail(new DirectFault('timeout'));
        }, remaining);
        entry.timer.unref?.();
      }
      this.pending = entry;
      this._write({ id: entry.id, method, params });
    });
  }

  get inFlightMethod() {
    return this.pending?.method || '';
  }

  async shutdown() {
    if (!this.child) return;
    killChildTree(this.child);
    try { await this._exited; } catch { /* already gone */ }
    this.child = null;
  }
}

/**
 * Antigravity ACP backend with persistent process pool, privilege isolation,
 * explicit policySeed, pendingCount race protection, and lazy transcript checking.
 */
export class AgyAcpBackend extends AgentBackend {
  constructor({ stateDir, getConfig, logger = null } = {}) {
    super();
    this.stateDir = stateDir;
    this.getConfig = getConfig || (() => ({}));
    this.logger = logger;
    this.pool = new Map();
    this.waiters = [];
    this.lastStopReason = new Map();
  }

  get name() {
    return 'agy-acp';
  }

  _cfg() {
    return this.getConfig()?.backend || {};
  }

  _bin() {
    return process.env.AGY_DIRECT_BIN || this._cfg().bin || path.join(homedir(), '.local/bin/agy');
  }

  _geminiDir() {
    return process.env.AGY_GEMINI_DIR || this._cfg().geminiDir || path.join(homedir(), '.gemini');
  }

  _proxyUrl() {
    if (process.env.AGY_PROXY !== undefined) return process.env.AGY_PROXY;
    return this.getConfig()?.proxy?.url ?? 'http://127.0.0.1:7890';
  }

  _maxSlots() {
    return Math.max(1, Number(process.env.AGY_DIRECT_MAX_SLOTS || this._cfg().maxSlots || 4));
  }

  _idleTtlMs() {
    return Math.max(1000, Number(process.env.AGY_DIRECT_IDLE_TTL_MS || this._cfg().idleTtlMs || 3600_000));
  }

  _maxTurns() {
    return Math.max(1, Number(process.env.AGY_DIRECT_MAX_TURNS || this._cfg().maxTurns || 30));
  }

  _maxContextTokens() {
    return Math.max(1000, Number(process.env.AGY_DIRECT_MAX_CONTEXT_TOKENS || this._cfg().maxContextTokens || 80_000));
  }

  _maxCompactions() {
    return Math.max(1, Number(process.env.AGY_DIRECT_MAX_COMPACTIONS || this._cfg().maxCompactions || 2));
  }

  _maxAgeMs() {
    return Math.max(60_000, Number(process.env.AGY_DIRECT_MAX_AGE_MS || this._cfg().maxAgeMs || 86_400_000));
  }

  _maxTranscriptBytes() {
    return Math.max(1024, Number(process.env.AGY_DIRECT_MAX_TRANSCRIPT_BYTES || this._cfg().maxTranscriptBytes || 300 * 1024));
  }

  _transcriptSubdirs() {
    if (process.env.AGY_DIRECT_TRANSCRIPT_SUBDIR !== undefined) {
      const v = String(process.env.AGY_DIRECT_TRANSCRIPT_SUBDIR).trim();
      if (v.includes('..') || path.isAbsolute(v)) return ['antigravity-cli'];
      return [v];
    }
    const cfgVal = this._cfg().transcriptSubdir;
    if (typeof cfgVal === 'string') {
      const v = cfgVal.trim();
      if (!v.includes('..') && !path.isAbsolute(v)) return v === '' ? [''] : [v, ''];
    }
    return ['antigravity-cli', ''];
  }

  _slotDir(slotKey) {
    const base = process.env.AGY_DIRECT_STATE_DIR || this.stateDir;
    return path.resolve(base, hash(slotKey));
  }

  _notifyFree() {
    const next = this.waiters.shift();
    if (next) next();
  }

  async dropSlot(slotKey) {
    const slot = this.pool.get(slotKey);
    if (!slot) return;
    this.pool.delete(slotKey);
    try { await slot.shutdown(); } catch { /* ignore */ }
  }

  async _evictIdleLru(protectKey) {
    let dropped = 0;
    const cap = this._maxSlots();
    while (this.pool.size >= cap) {
      const candidates = [...this.pool.entries()]
        .filter(([k, s]) => k !== protectKey && !s.busy && s.pendingCount === 0)
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      if (!candidates.length) break;
      await this.dropSlot(candidates[0][0]);
      dropped += 1;
    }
    return dropped;
  }

  async reapIdle({ now = Date.now() } = {}) {
    const ttl = this._idleTtlMs();
    const dropped = [];
    for (const [slotKey, slot] of [...this.pool.entries()]) {
      if (slot.busy || slot.pendingCount > 0) continue;
      const idleFor = now - slot.lastUsedAt;
      if (idleFor < ttl) continue;
      await this.dropSlot(slotKey);
      dropped.push({ slotKey, reason: 'idle', idleFor });
    }
    return dropped;
  }

  async _acquireRoom(protectKey, { onWait } = {}) {
    const cap = this._maxSlots();
    if (this.pool.size < cap) return;
    await this._evictIdleLru(protectKey);
    if (this.pool.size < cap) return;

    const waitMs = Math.max(100, Number(process.env.AGY_DIRECT_WAIT_TIMEOUT_MS || 90_000));
    const deadline = Date.now() + waitMs;
    let announced = false;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new DirectFault('busy', 'Direct ACP pool busy');
      }
      if (!announced) {
        announced = true;
        try { onWait?.({ waitMs: remaining }); } catch { /* ignore */ }
      }
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const idx = this.waiters.indexOf(finish);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(2000, remaining));
        this.waiters.push(finish);
      });
      await this._evictIdleLru(protectKey);
      if (this.pool.size < cap) return;
    }
  }

  async _loadSessionState(slotKey) {
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(this._slotDir(slotKey), 'session.json'), 'utf8'));
      if (!raw || typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
      return raw;
    } catch {
      return null;
    }
  }

  async _saveSessionState(slotKey, state) {
    const dir = this._slotDir(slotKey);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'session.json');
    const tmp = path.join(dir, `session-${randomUUID()}.tmp`);
    await fsp.writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    await fsp.rename(tmp, file);
  }

  _rotationReason(slot, policy, now) {
    if (slot.policy !== policy) return 'policy';
    if (slot.turns >= this._maxTurns()) return `turns(${slot.turns}/${this._maxTurns()})`;
    if (slot.lastContextTokens >= this._maxContextTokens()) return `context(${slot.lastContextTokens}/${this._maxContextTokens()})`;
    if (slot.compactions >= this._maxCompactions()) return `compactions(${slot.compactions}/${this._maxCompactions()})`;
    if (slot.createdAt > 0 && now - slot.createdAt >= this._maxAgeMs()) return 'age';
    return '';
  }

  async _transcriptTooBig(slot) {
    if (!slot.sessionId) return '';
    const gdir = this._geminiDir();
    const limit = this._maxTranscriptBytes();
    for (const sub of this._transcriptSubdirs()) {
      const parts = sub ? [gdir, sub, 'brain', slot.sessionId, '.system_generated', 'logs', 'transcript.jsonl']
        : [gdir, 'brain', slot.sessionId, '.system_generated', 'logs', 'transcript.jsonl'];
      const file = path.join(...parts);
      try {
        const st = await fsp.stat(file);
        if (st.size >= limit) {
          return `transcript(${Math.round(st.size / 1024)}KB/${Math.round(limit / 1024)}KB)`;
        }
        return '';
      } catch { /* try next candidate */ }
    }
    return '';
  }

  takeLastStopReason(key) {
    const v = this.lastStopReason.get(key) || '';
    this.lastStopReason.delete(key);
    return v;
  }

  async rotate(key) {
    let hit = false;
    for (const sk of [key, `owner\u0000${key}`]) {
      if (this.pool.has(sk)) {
        await this.dropSlot(sk);
        hit = true;
      }
      try {
        await fsp.rm(path.join(this._slotDir(sk), 'session.json'), { force: true });
      } catch { /* ignore */ }
    }
    return hit;
  }

  stats() {
    return [...this.pool.entries()].map(([slotKey, s]) => ({
      slotKey: slotKey.replace(/\u0000/g, ':'),
      sessionId: s.sessionId ? s.sessionId.slice(0, 8) : null,
      turns: s.turns,
      contextTokens: s.lastContextTokens,
      busy: s.busy,
      pendingCount: s.pendingCount,
      idleMs: Date.now() - s.lastUsedAt,
      alive: Boolean(s.child && !s.closed),
    }));
  }

  async close() {
    const keys = [...this.pool.keys()];
    for (const k of keys) await this.dropSlot(k);
  }

  async prompt({
    key,
    systemPrompt = '',
    policySeed = null,
    text,
    images = [],
    owner = false,
    onToolActivity = null,
    onQueued = null,
  }) {
    if (typeof key !== 'string' || !key.trim() || typeof systemPrompt !== 'string' || typeof text !== 'string'
        || !Array.isArray(images) || (!text.trim() && !images.length)) {
      throw new TypeError('Invalid direct prompt');
    }
    const privilege = { owner: owner === true };
    const promptBlocks = [{ type: 'text', text }];
    const MAX_IMAGE_BYTES = 48 * 1024 * 1024;
    const skipped = [];
    const attachedMimes = [];
    let bytes = 0;
    for (const img of images) {
      const mimeType = img?.mimeType || 'image/jpeg';
      const data = img?.data;
      const label = String(img?.label || img?.summary || img?.note || '图片');
      if (typeof data !== 'string' || !data || !/^[A-Za-z0-9+/]+=*$/.test(data)
          || !/^image\/(png|jpeg|webp|gif)$/i.test(mimeType)) {
        skipped.push({ reason: 'invalid', label });
        continue;
      }
      if (bytes + data.length > MAX_IMAGE_BYTES) {
        skipped.push({ reason: 'too_large', label });
        continue;
      }
      bytes += data.length;
      attachedMimes.push(mimeType);
      promptBlocks.push({ type: 'image', mimeType, data });
    }
    if (skipped.length) {
      this.logger?.warn?.(
        `[agy-acp] ${skipped.length} image(s) not attached for ${key}: `
        + skipped.map((s) => `${s.reason}(${s.label})`).join(', '),
      );
    }
    if (attachedMimes.length) {
      this.logger?.info?.(`[agy-acp] Attached ${attachedMimes.length} image(s) for ${key} (${attachedMimes.join(', ')})`);
    }

    const timeout = privilege.owner
      ? Number(process.env.AGY_DIRECT_OWNER_TIMEOUT_MS || 900_000)
      : Number(process.env.AGY_DIRECT_TIMEOUT_MS || 300_000);

    const slotKey = privilege.owner ? `owner\u0000${key}` : key;
    const cwd = path.join(this._slotDir(slotKey), 'workspace');
    await fsp.mkdir(cwd, { recursive: true, mode: 0o700 });

    let slot = this.pool.get(slotKey);
    if (slot && slot.failed) {
      await this.dropSlot(slotKey);
      slot = null;
    }
    if (!slot) {
      await this._acquireRoom(slotKey, {
        onWait: ({ waitMs }) => { try { onQueued?.({ waitMs }); } catch { /* ignore */ } },
      });
      slot = new Slot(slotKey, cwd, privilege, {
        bin: () => this._bin(),
        geminiDir: () => this._geminiDir(),
        proxyUrl: () => this._proxyUrl(),
        onFree: () => this._notifyFree(),
      });
      this.pool.set(slotKey, slot);
    }

    // Increment pendingCount synchronously BEFORE entering exclusive() so
    // concurrent evictIdleLru() / reapIdle() never reclaim a queued slot.
    slot.pendingCount += 1;

    const policy = hash(policySeed != null ? String(policySeed) : systemPrompt);

    try {
      return await slot.exclusive(async () => {
        const deadline = Date.now() + timeout;
        if (!slot.privilege.owner) {
          const entries = await fsp.readdir(cwd);
          if (entries.length) throw new Error('Direct ACP workspace is not empty');
        }
        await slot.start(deadline);

        if (!slot.sessionId) {
          const state = await this._loadSessionState(slotKey);
          if (state) {
            slot.policy = state.policy;
            slot.turns = Number(state.turns || 0);
            slot.lastContextTokens = Number(state.lastContextTokens || 0);
            slot.compactions = Number(state.compactions || 0);
            slot.createdAt = Number(state.createdAt || Date.now());
            slot.sessionId = state.sessionId;
          }
        }

        let rotateReason = '';
        if (slot.sessionId) rotateReason = this._rotationReason(slot, policy, Date.now());
        if (slot.sessionId && !rotateReason) rotateReason = await this._transcriptTooBig(slot);
        if (rotateReason) {
          this.logger?.info(`[agy-acp] Rotate session key=${key} owner=${privilege.owner} reason=${rotateReason}`);
        }

        const base = { cwd, mcpServers: [] };
        if (slot.sessionId && !rotateReason) {
          try {
            await slot.request('session/load', { ...base, sessionId: slot.sessionId }, deadline);
          } catch (loadErr) {
            this.logger?.warn(`[agy-acp] session/load failed, opening new session: ${String(loadErr?.message || loadErr).slice(0, 120)}`);
            rotateReason = 'load_failed';
          }
        }

        if (!slot.sessionId || rotateReason) {
          const created = await slot.request('session/new', {
            ...base,
            _meta: { antigravity: { systemPrompt: { append: systemPrompt } } },
          }, deadline);
          const sid = created?.sessionId;
          if (typeof sid !== 'string' || !sid) throw new Error('Missing ACP session ID');
          slot.sessionId = sid;
          slot.policy = policy;
          slot.turns = 0;
          slot.lastContextTokens = 0;
          slot.compactions = 0;
          slot.createdAt = Date.now();
          await this._saveSessionState(slotKey, {
            sessionId: sid, policy, turns: 0, lastContextTokens: 0, compactions: 0,
            createdAt: slot.createdAt, lastUsedAt: Date.now(),
          });
        }

        const model = process.env.AGY_DIRECT_MODEL || this._cfg().model || 'gemini-4-neon-low';
        const thought = process.env.AGY_CHAT_THOUGHT || this._cfg().thoughtLevel || 'medium';
        for (const [configId, value] of [['model', model], ['thought_level', thought]]) {
          try {
            await slot.request('session/set_config_option', {
              sessionId: slot.sessionId, configId, value,
            }, deadline);
          } catch (cfgErr) {
            if (cfgErr?.category === 'timeout') throw cfgErr;
            this.logger?.warn(`[agy-acp] ${configId}=${value} rejected, keeping session default`);
          }
        }

        let output = '';
        let compactedInTurn = false;
        slot.toolCallSeen = false;
        slot.onToolActivity = typeof onToolActivity === 'function'
          ? (info) => { try { onToolActivity(info); } catch { /* ignore */ } }
          : null;
        slot.onUpdate = ({ sessionId, update }) => {
          if (sessionId !== slot.sessionId || !update) return;
          if (update.sessionUpdate === 'agent_message_chunk'
              && update.content?.type === 'text'
              && typeof update.content.text === 'string') {
            output += update.content.text;
          }
          if (/compact/i.test(String(update.sessionUpdate || ''))) compactedInTurn = true;
          if (output.length > 1024 * 1024) throw new Error('Direct ACP output too large');
        };

        let result;
        try {
          result = await slot.request('session/prompt', { sessionId: slot.sessionId, prompt: promptBlocks }, deadline);
        } finally {
          slot.onUpdate = null;
          slot.onToolActivity = null;
        }

        let anomaly = '';
        if (result?.stopReason !== 'end_turn') {
          const reason = String(result?.stopReason || 'unknown');
          if (!output.trim()) throw new DirectFault('no_text');
          anomaly = reason;
          this.logger?.warn(`[agy-acp] Truncated turn stopReason=${reason}, kept ${output.length} chars`);
        }
        if (!output.trim()) throw new DirectFault('no_text');

        try {
          const u = result?.usage || {};
          const ctxTokens = Number(u.inputTokens || 0) + Number(u.cachedReadTokens ?? u.cacheReadTokens ?? 0);
          const prevCtx = Number(slot.lastContextTokens || 0);
          const inferredCompact = prevCtx >= 20000 && ctxTokens > 0 && ctxTokens < prevCtx * 0.65;
          slot.turns += 1;
          if (ctxTokens > 0) slot.lastContextTokens = ctxTokens;
          if (compactedInTurn || inferredCompact) slot.compactions += 1;
          slot.lastUsedAt = Date.now();
          await this._saveSessionState(slotKey, {
            sessionId: slot.sessionId, policy: slot.policy,
            turns: slot.turns, lastContextTokens: slot.lastContextTokens,
            compactions: slot.compactions, createdAt: slot.createdAt, lastUsedAt: slot.lastUsedAt,
          });
        } catch { /* stats must never fail turn */ }

        if (anomaly) this.lastStopReason.set(key, anomaly);
        else this.lastStopReason.delete(key);
        return output.trim();
      });
    } catch (err) {
      if (err && typeof err === 'object' && !err.directStage) {
        err.directStage = slot?.inFlightMethod || (err.acpExit ? 'between-rpcs' : 'unknown-stage');
      }
      throw err;
    }
  }
}
