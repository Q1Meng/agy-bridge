/**
 * Security & access-control kernel:
 * - Whitelist / blacklist / kicked-group hard gate
 * - Sender blacklist (deny.users)
 * - Private-chat safety strike & tiered cooldown
 * - Sensitive path/token redaction
 * - Owner privilege audit log
 */

const SENSITIVE_TEXT_PATTERNS = [
  /\/home\/[^\s'"`<>]+/gi,
  /\/Users\/[^\s'"`<>]+/gi,
  /\/etc\/[^\s'"`<>]+/gi,
  /[A-Za-z]:\\[^\s'"`<>]+/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+[A-Za-z0-9_./+-]{8,}/gi,
];

const KICKED_ERROR_RE = /已被移出该群|被移出该群|不在该群|不在群里|已退出该群|not\s+in\s+(the\s+)?group/i;

/**
 * Determine whether an error or OneBot response represents a group kick/leave.
 */
export function isKickedGroupFailure(body, err) {
  if (body && Number(body.retcode) === 110) return true;
  const w = String(body?.wording ?? '');
  const e = String(err?.message ?? err ?? '');
  return KICKED_ERROR_RE.test(w) || KICKED_ERROR_RE.test(e) || /retcode[^\d]{0,8}110\b/.test(e);
}

/**
 * Redact sensitive local paths or tokens before sending text to external/model surfaces.
 */
export function redactSensitiveText(text, extraSecrets = []) {
  let out = String(text ?? '');
  for (const re of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  for (const sec of extraSecrets) {
    if (typeof sec === 'string' && sec.length >= 6 && out.includes(sec)) {
      out = out.split(sec).join('[REDACTED]');
    }
  }
  return out;
}

export class SecurityGuard {
  /**
   * @param {{ store: import('./store.mjs').BridgeStore, getConfig: () => any, logger?: any }} deps
   */
  constructor({ store, getConfig, logger = null }) {
    this.store = store;
    this.getConfig = getConfig;
    this.logger = logger;
    this._chatterCheck = null;
  }

  /**
   * Optional hook for `privateFromGroupChatters` (supplied by memory/history plugin).
   */
  setGroupChatterChecker(fn) {
    this._chatterCheck = typeof fn === 'function' ? fn : null;
  }

  isGroupKicked(groupId) {
    const gid = String(groupId ?? '').trim();
    if (!gid) return false;
    const row = this.store.db.prepare('SELECT 1 FROM kicked_groups WHERE group_id = ?').get(gid);
    return Boolean(row);
  }

  markGroupKicked(groupId, reason = '') {
    const gid = String(groupId ?? '').trim();
    if (!gid) return false;
    const existed = this.isGroupKicked(gid);
    if (existed) return false;
    this.store.db.prepare(
      'INSERT OR IGNORE INTO kicked_groups (group_id, reason, kicked_at) VALUES (?, ?, ?)',
    ).run(gid, String(reason).slice(0, 240), Date.now());
    this.logger?.warn(`Group ${gid} marked kicked: ${String(reason).slice(0, 120)}`);
    return true;
  }

  unmarkGroupKicked(groupId) {
    const gid = String(groupId ?? '').trim();
    if (!gid) return false;
    const info = this.store.db.prepare('DELETE FROM kicked_groups WHERE group_id = ?').run(gid);
    return Number(info?.changes || 0) > 0;
  }

  listKickedGroups() {
    return this.store.db
      .prepare('SELECT group_id AS groupId, reason, kicked_at AS at FROM kicked_groups ORDER BY kicked_at DESC')
      .all();
  }

  senderBlocked(userId) {
    const uid = String(userId ?? '').trim();
    if (!uid) return false;
    const denyUsers = (this.getConfig()?.deny?.users || []).map(String);
    return denyUsers.includes(uid);
  }

  isOwner(userId) {
    const owner = String(this.getConfig()?.ownerQQ ?? '').trim();
    return Boolean(owner && String(userId ?? '').trim() === owner);
  }

  /**
   * Unified conversation gate (kicked-group > deny > allow > privateFromGroupChatters).
   */
  allowed(kind, id) {
    const cfg = this.getConfig() || {};
    const s = String(id ?? '').trim();
    if (!s) return false;
    if (kind === 'group' && this.isGroupKicked(s)) return false;

    const denyList = (cfg.deny?.[kind] ?? cfg.deny?.[`${kind}s`] ?? []).map(String);
    if (denyList.includes(s)) return false;

    if (kind === 'private' && this.isOwner(s)) return true;

    const allowList = (cfg.allow?.[kind] ?? cfg.allow?.[`${kind}s`] ?? []).map(String);
    if (allowList.includes(s)) return true;

    if (kind === 'private' && cfg.allow?.privateFromGroupChatters === true && this._chatterCheck) {
      const allowGroups = (cfg.allow?.groups || []).map(String);
      try {
        const isGroupOk = (gid) => !this.isGroupKicked(gid)
          && (allowGroups.length === 0 ? cfg.allow?.allowAllWhenEmpty === true : allowGroups.includes(String(gid)));
        if (this._chatterCheck(s, isGroupOk)) return true;
      } catch { /* fail closed */ }
    }

    if (allowList.length > 0) return false;
    return cfg.allow?.allowAllWhenEmpty === true;
  }

  isPrivateSafetyBanned(userId, now = Date.now()) {
    const uid = String(userId ?? '').trim();
    if (!uid || this.isOwner(uid)) return false;
    const row = this.store.db
      .prepare('SELECT banned, cooldown_until FROM private_safety WHERE user_id = ?')
      .get(uid);
    if (!row) return false;
    return Boolean(row.banned) || Number(row.cooldown_until || 0) > now;
  }

  recordPrivateSafetyStrike(userId, reason = '', now = Date.now()) {
    const uid = String(userId ?? '').trim();
    if (!uid || this.isOwner(uid)) return { action: 'none', strikes: 0 };
    const row = this.store.db.prepare('SELECT strikes FROM private_safety WHERE user_id = ?').get(uid);
    const strikes = Number(row?.strikes || 0) + 1;
    const banned = strikes >= 3 ? 1 : 0;
    const cooldownMs = strikes === 1 ? 10 * 60_000 : strikes === 2 ? 60 * 60_000 : 0;
    const cooldownUntil = banned ? 0 : now + cooldownMs;
    this.store.db.prepare(
      `INSERT INTO private_safety (user_id, strikes, cooldown_until, banned, last_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         strikes = excluded.strikes,
         cooldown_until = excluded.cooldown_until,
         banned = excluded.banned,
         last_reason = excluded.last_reason,
         updated_at = excluded.updated_at`,
    ).run(uid, strikes, cooldownUntil, banned, String(reason).slice(0, 200), now);
    return {
      action: banned ? 'banned' : `cooldown_${Math.round(cooldownMs / 60_000)}m`,
      strikes,
      notice: banned ? '聊不了了，先这样吧。' : '这个话题不方便继续，过会儿再聊。',
    };
  }

  auditOwner(action, actorId, decision = 'allow', detail = {}) {
    try {
      this.store.db.prepare(
        'INSERT INTO owner_audit (ts, action, actor_id, decision, detail_json) VALUES (?, ?, ?, ?, ?)',
      ).run(Date.now(), String(action), String(actorId), String(decision), JSON.stringify(detail));
    } catch { /* audit must not break turns */ }
  }
}
