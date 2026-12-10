import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kicked_groups (
  group_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  kicked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS private_safety (
  user_id TEXT PRIMARY KEY,
  strikes INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  last_reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_watermarks (
  chat_key TEXT PRIMARY KEY,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  last_wake_at INTEGER NOT NULL DEFAULT 0,
  wake_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_owner_audit_ts ON owner_audit(ts DESC);

CREATE TABLE IF NOT EXISTS turn_ledger (
  turn_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT '',
  chat_key TEXT NOT NULL,
  engine_id TEXT NOT NULL DEFAULT '',
  harness TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  session_gen INTEGER NOT NULL DEFAULT 1,
  request_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  sent_segments INTEGER NOT NULL DEFAULT 0,
  total_segments INTEGER NOT NULL DEFAULT 0,
  actions_done INTEGER NOT NULL DEFAULT 0,
  last_message_id TEXT NOT NULL DEFAULT '',
  error_detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_ledger_chat ON turn_ledger(chat_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_turn_ledger_status ON turn_ledger(status, updated_at DESC);
`;

/**
 * Unified SQLite WAL database manager (node:sqlite).
 */
export class BridgeStore {
  /**
   * @param {string} dbPath - Path to SQLite file or ':memory:'
   */
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(CORE_SCHEMA);
    if (dbPath !== ':memory:') {
      try { fs.chmodSync(dbPath, 0o600); } catch { /* ignore on win32 */ }
    }
  }

  /**
   * Execute schema DDL (typically called by plugins during boot).
   */
  execSchema(sql) {
    this.db.exec(sql);
  }

  /**
   * Run a synchronous function inside a SQLite transaction.
   */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const res = fn(this.db);
      this.db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key));
    return row ? row.value : fallback;
  }

  setMeta(key, value) {
    this.db.prepare(
      'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(String(key), String(value), Date.now());
  }

  getWatermark(chatKey) {
    const row = this.db.prepare('SELECT last_read_seq, last_wake_at, wake_count FROM chat_watermarks WHERE chat_key = ?').get(String(chatKey));
    return row || { last_read_seq: 0, last_wake_at: 0, wake_count: 0 };
  }

  setWatermark(chatKey, { lastReadSeq, lastWakeAt, wakeCount } = {}) {
    const cur = this.getWatermark(chatKey);
    const nextSeq = lastReadSeq ?? cur.last_read_seq;
    const nextWake = lastWakeAt ?? cur.last_wake_at;
    const nextCount = wakeCount ?? cur.wake_count;
    this.db.prepare(
      `INSERT INTO chat_watermarks (chat_key, last_read_seq, last_wake_at, wake_count, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(chat_key) DO UPDATE SET
         last_read_seq = excluded.last_read_seq,
         last_wake_at = excluded.last_wake_at,
         wake_count = excluded.wake_count,
         updated_at = excluded.updated_at`,
    ).run(String(chatKey), nextSeq, nextWake, nextCount, Date.now());
  }

  createTurn({
    turnId,
    botId = '',
    chatKey,
    engineId = '',
    harness = '',
    sessionId = '',
    sessionGen = 1,
    requestId = '',
    status = 'submitted',
  }) {
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO turn_ledger (
        turn_id, bot_id, chat_key, engine_id, harness, session_id, session_gen, request_id,
        status, sent_segments, total_segments, actions_done, last_message_id, error_detail, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '', '', ?, ?)`,
    ).run(
      String(turnId),
      String(botId || ''),
      String(chatKey),
      String(engineId || ''),
      String(harness || ''),
      String(sessionId || ''),
      Number(sessionGen || 1),
      String(requestId || ''),
      String(status),
      now,
      now,
    );
  }

  updateTurn(turnId, patch = {}) {
    const colMap = {
      engineId: 'engine_id',
      harness: 'harness',
      sessionId: 'session_id',
      sessionGen: 'session_gen',
      requestId: 'request_id',
      status: 'status',
      sentSegments: 'sent_segments',
      totalSegments: 'total_segments',
      actionsDone: 'actions_done',
      lastMessageId: 'last_message_id',
      errorDetail: 'error_detail',
    };
    const sets = ['updated_at = ?'];
    const vals = [Date.now()];
    for (const [key, col] of Object.entries(colMap)) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(patch[key]);
      }
    }
    vals.push(String(turnId));
    this.db.prepare(`UPDATE turn_ledger SET ${sets.join(', ')} WHERE turn_id = ?`).run(...vals);
  }

  getTurn(turnId) {
    return this.db.prepare('SELECT * FROM turn_ledger WHERE turn_id = ?').get(String(turnId)) || null;
  }

  listTurnsByStatus(statuses = []) {
    if (!Array.isArray(statuses) || !statuses.length) return [];
    const marks = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM turn_ledger WHERE status IN (${marks}) ORDER BY updated_at DESC`).all(...statuses);
  }

  countQuarantinedTurns() {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS c FROM turn_ledger WHERE status IN ('ambiguous_sent_unconfirmed', 'ambiguous_quarantined')`,
    ).get();
    return Number(row?.c || 0);
  }

  recoverInFlightTurns() {
    const now = Date.now();
    const r1 = this.db.prepare(
      `UPDATE turn_ledger
       SET status = 'ambiguous_sent_unconfirmed',
           error_detail = 'restarted_during_send_suppressed_resend',
           updated_at = ?
       WHERE status = 'sending'`,
    ).run(now);
    const r2 = this.db.prepare(
      `UPDATE turn_ledger
       SET status = 'ambiguous_quarantined',
           error_detail = 'restarted_while_in_flight',
           updated_at = ?
       WHERE status = 'submitted'`,
    ).run(now);
    return {
      sentUnconfirmed: Number(r1?.changes || 0),
      inFlightQuarantined: Number(r2?.changes || 0),
    };
  }

  close() {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
