/**
 * SQLite persistence for DSH slotKey -> (workspaceId, sessionId, sessionGen, policyHash).
 */
export class DshSessionStore {
  constructor(store) {
    this.store = store;
    this.store.execSchema(`
      CREATE TABLE IF NOT EXISTS dsh_sessions (
        slot_key TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        session_gen INTEGER NOT NULL DEFAULT 1,
        policy_hash TEXT NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0,
        quarantined INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
    `);
  }

  get(slotKey) {
    return this.store.db.prepare('SELECT * FROM dsh_sessions WHERE slot_key = ?').get(String(slotKey)) || null;
  }

  save(slotKey, { workspaceId, sessionId, sessionGen = 1, policyHash, turns = 0, createdAt = Date.now() }) {
    const now = Date.now();
    this.store.db.prepare(
      `INSERT INTO dsh_sessions (
        slot_key, workspace_id, session_id, session_gen, policy_hash, turns, quarantined, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(slot_key) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        session_id = excluded.session_id,
        session_gen = excluded.session_gen,
        policy_hash = excluded.policy_hash,
        turns = excluded.turns,
        quarantined = 0,
        created_at = excluded.created_at,
        last_used_at = excluded.last_used_at`,
    ).run(String(slotKey), String(workspaceId), String(sessionId), Number(sessionGen), String(policyHash), Number(turns), Number(createdAt), now);
  }

  bumpTurn(slotKey) {
    this.store.db.prepare(
      'UPDATE dsh_sessions SET turns = turns + 1, last_used_at = ? WHERE slot_key = ?',
    ).run(Date.now(), String(slotKey));
  }

  quarantineAndBumpGen(slotKey) {
    const cur = this.get(slotKey);
    const nextGen = Number(cur?.session_gen || 1) + 1;
    this.store.db.prepare(
      'UPDATE dsh_sessions SET quarantined = 1, session_gen = ?, last_used_at = ? WHERE slot_key = ?',
    ).run(nextGen, Date.now(), String(slotKey));
    return nextGen;
  }

  delete(slotKey) {
    this.store.db.prepare('DELETE FROM dsh_sessions WHERE slot_key = ?').run(String(slotKey));
  }

  list() {
    return this.store.db.prepare(
      'SELECT slot_key AS slotKey, session_id AS sessionId, session_gen AS sessionGen, turns, quarantined, last_used_at AS lastUsedAt FROM dsh_sessions',
    ).all();
  }
}
