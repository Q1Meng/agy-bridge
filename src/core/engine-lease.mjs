import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LEASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS engine_leases (
  lease_id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  bot_id TEXT NOT NULL DEFAULT '',
  pid INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_engine_leases_engine ON engine_leases(engine_id, expires_at);
`;

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * Cross-process SQLite-backed concurrency lease pool (Gate #4).
 * Ensures N bridge processes sharing one subscription/engine never exceed
 * `maxConcurrent`, while keeping separate `engineId` buckets independent.
 */
export class EngineLeasePool {
  constructor({ dbPath, logger = null } = {}) {
    if (!dbPath) throw new Error('EngineLeasePool requires dbPath');
    this.dbPath = dbPath;
    this.logger = logger;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec(LEASE_SCHEMA);
        break;
      } catch (err) {
        if (/SQLITE_BUSY|database is locked/i.test(String(err?.message || '')) && attempt < 7) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          continue;
        }
        throw err;
      }
    }
    if (dbPath !== ':memory:') {
      try { fs.chmodSync(dbPath, 0o600); } catch { /* ignore on win32 */ }
    }
  }

  _withImmediateTx(fn) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        this.db.exec('BEGIN IMMEDIATE;');
        try {
          const res = fn(this.db);
          this.db.exec('COMMIT;');
          return res;
        } catch (inner) {
          try { this.db.exec('ROLLBACK;'); } catch { /* ignore */ }
          throw inner;
        }
      } catch (err) {
        if (/SQLITE_BUSY|database is locked/i.test(String(err?.message || '')) && attempt < 7) {
          continue;
        }
        throw err;
      }
    }
  }

  _pruneStale(db, engineId, now) {
    db.prepare('DELETE FROM engine_leases WHERE expires_at <= ?').run(now);
    const rows = db.prepare('SELECT lease_id, pid FROM engine_leases WHERE engine_id = ?').all(String(engineId));
    for (const r of rows) {
      if (!isPidAlive(r.pid)) {
        db.prepare('DELETE FROM engine_leases WHERE lease_id = ?').run(r.lease_id);
      }
    }
  }

  async acquire({
    engineId,
    botId = '',
    maxConcurrent = 4,
    leaseTtlMs = 300_000,
    waitTimeoutMs = 90_000,
    pollMs = 20,
  }) {
    const eid = String(engineId || '').trim();
    if (!eid) throw new Error('engineId is required');
    const cap = Math.max(1, Number(maxConcurrent || 4));
    const ttl = Math.max(1000, Number(leaseTtlMs || 300_000));
    const deadline = Date.now() + Math.max(50, Number(waitTimeoutMs || 90_000));

    for (;;) {
      const now = Date.now();
      const acquired = this._withImmediateTx((db) => {
        this._pruneStale(db, eid, now);
        const count = Number(
          db.prepare('SELECT COUNT(*) AS c FROM engine_leases WHERE engine_id = ?').get(eid)?.c || 0,
        );
        if (count >= cap) return null;
        const leaseId = `lease_${crypto.randomUUID()}`;
        db.prepare(
          `INSERT INTO engine_leases (lease_id, engine_id, bot_id, pid, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(leaseId, eid, String(botId || ''), process.pid, now, now + ttl);
        return leaseId;
      });

      if (acquired) {
        let released = false;
        return {
          leaseId: acquired,
          engineId: eid,
          release: () => {
            if (released) return;
            released = true;
            try {
              this.db.prepare('DELETE FROM engine_leases WHERE lease_id = ?').run(acquired);
            } catch (err) {
              this.logger?.warn(`EngineLeasePool release failed (${acquired}): ${err.message}`);
            }
          },
        };
      }

      if (Date.now() >= deadline) {
        throw new Error(`Engine concurrency limit reached: ${eid}`);
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  activeCount(engineId) {
    const now = Date.now();
    return this._withImmediateTx((db) => {
      this._pruneStale(db, String(engineId), now);
      return Number(
        db.prepare('SELECT COUNT(*) AS c FROM engine_leases WHERE engine_id = ?').get(String(engineId))?.c || 0,
      );
    });
  }

  stats() {
    const now = Date.now();
    this.db.prepare('DELETE FROM engine_leases WHERE expires_at <= ?').run(now);
    return this.db.prepare(
      'SELECT engine_id AS engineId, COUNT(*) AS active FROM engine_leases GROUP BY engine_id',
    ).all();
  }

  close() {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
