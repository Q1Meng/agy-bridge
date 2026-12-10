/**
 * Outbound decision protocol:
 * - String- and escape-aware balanced JSON object extraction (no lastIndexOf hacks)
 * - Dynamic ActionRegistry so plugins register their own action schemas
 * - Strict validation + safe plain-reply salvage
 */

/**
 * Extract the first balanced top-level JSON object `{ ... }` from text,
 * tracking JSON string quotes and backslash escapes.
 *
 * @param {string} input
 * @returns {{ start: number, end: number, jsonText: string, trailing: string } | null}
 */
export function extractFirstJsonObject(input) {
  const s = String(input ?? '');
  const start = s.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          start,
          end: i + 1,
          jsonText: s.slice(start, i + 1),
          trailing: s.slice(i + 1),
        };
      }
    }
  }
  return null;
}

/**
 * Registry for plugin-contributed decision actions.
 */
export class ActionRegistry {
  constructor() {
    this._handlers = new Map();
  }

  register({ name, description = '', validate = null, execute = null, inlineContinuation = false }) {
    if (!name || typeof name !== 'string') throw new TypeError('Action name required');
    this._handlers.set(name, { name, description, validate, execute, inlineContinuation: Boolean(inlineContinuation) });
  }

  has(name) {
    return this._handlers.has(name);
  }

  get(name) {
    return this._handlers.get(name) || null;
  }

  list() {
    return [...this._handlers.values()];
  }

  instructionBlock() {
    const base = '回复可以是普通文本、[SKIP]，或严格 JSON 对象 {"reply":"文本"或["短句1","短句2"]或null,"actions":[]}。像真人聊QQ一样短句分条，每条≤500字，最多8条。不发言时 reply 用 null；不要把后台动作写进正文。';
    const items = this.list();
    if (!items.length) return base;
    const desc = items.map((a) => `${a.name}${a.description ? `(${a.description})` : ''}`).join('、');
    return `${base} 允许的 actions 类型：${desc}。`;
  }
}

function stripOuterFence(s) {
  const m = s.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (m) return m[1].trim();
  const lead = s.match(/^```(?:json)?\s*\r?\n([\s\S]*)$/i);
  if (lead) return lead[1].replace(/\r?\n```\s*$/, '').trim();
  return s;
}

function normalizeReply(reply) {
  if (reply === null) return null;
  if (typeof reply === 'string') {
    const t = reply.trim();
    if (!t) throw new TypeError('Invalid decision schema: empty reply string');
    return t;
  }
  if (Array.isArray(reply)) {
    if (!reply.length || reply.length > 8) throw new TypeError('Invalid decision schema: reply array bounds');
    const out = [];
    for (const item of reply) {
      if (typeof item !== 'string') throw new TypeError('Invalid decision schema: non-string reply item');
      const t = item.trim();
      if (!t || t.length > 500) throw new TypeError('Invalid decision schema: reply item length');
      out.push(t);
    }
    return out;
  }
  throw new TypeError('Invalid decision schema: reply type');
}

function mergeReplies(a, b) {
  if (b === null || b === undefined) return a;
  if (a === null || a === undefined) return b;
  const listA = Array.isArray(a) ? a : [a];
  const listB = Array.isArray(b) ? b : [b];
  return [...listA, ...listB].slice(0, 8);
}

/**
 * Parse and validate model output into `{ reply, actions }`.
 * Handles `[SKIP]`, plain text, fenced JSON, trailing prose after JSON,
 * and consecutive JSON objects (merging `reply` safely while rejecting invalid actions).
 */
export function parseDecision(raw, registry = new ActionRegistry(), ctx = {}) {
  if (typeof raw !== 'string' || raw.length > 32_768) {
    throw new TypeError('Invalid decision');
  }
  const s = raw.trim();
  if (!s) throw new TypeError('Empty decision');
  if (s === '[SKIP]') return { reply: null, actions: [] };

  const unfenced = stripOuterFence(s);
  if (!unfenced.startsWith('{')) {
    return { reply: s, actions: [] };
  }

  let parsed;
  let trailing = '';
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    const extracted = extractFirstJsonObject(unfenced);
    if (!extracted) throw new TypeError('Malformed decision JSON');
    parsed = JSON.parse(extracted.jsonText);
    trailing = extracted.trailing.trim();
  }

  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || Object.keys(parsed).some((k) => k !== 'reply' && k !== 'actions')
    || !Object.hasOwn(parsed, 'reply')
    || !Array.isArray(parsed.actions)
    || parsed.actions.length > 8
  ) {
    throw new TypeError('Invalid decision schema');
  }

  let reply = normalizeReply(parsed.reply);
  const actions = [];

  for (const a of parsed.actions) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || typeof a.type !== 'string') {
      throw new TypeError('Unknown action');
    }
    const spec = registry.get(a.type);
    if (!spec) throw new TypeError(`Unknown action: ${a.type}`);
    if (typeof spec.validate === 'function') {
      spec.validate(a, ctx);
    }
    actions.push(a);
  }

  // If the model emitted a second consecutive JSON object with a reply, merge its reply text.
  if (trailing.startsWith('{')) {
    const second = extractFirstJsonObject(trailing);
    if (second) {
      try {
        const extra = JSON.parse(second.jsonText);
        if (extra && typeof extra === 'object' && Object.hasOwn(extra, 'reply') && extra.reply !== null) {
          reply = mergeReplies(reply, normalizeReply(extra.reply));
        }
      } catch { /* ignore trailing garbage */ }
    }
  }

  return { reply, actions };
}

/**
 * Salvage human-visible reply text when `parseDecision` throws, without ever
 * leaking raw JSON blobs to chat.
 */
export function salvagePlainReply(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s === '[SKIP]') return null;
  const unfenced = stripOuterFence(s);
  if (unfenced.startsWith('{') || unfenced.startsWith('[')) {
    const extracted = extractFirstJsonObject(unfenced);
    if (extracted) {
      try {
        const o = JSON.parse(extracted.jsonText);
        if (o && typeof o === 'object') {
          const r = o.reply ?? o.text ?? o.message;
          if (typeof r === 'string' && r.trim()) return r.trim();
          if (Array.isArray(o.reply)) {
            const items = o.reply.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
            if (items.length) return items;
          }
        }
      } catch { /* fall through */ }
    }
    return null;
  }
  return s;
}
