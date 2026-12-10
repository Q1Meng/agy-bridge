/**
 * Memory Engine V3 Schema (node:sqlite WAL + FTS5)
 * Ported from qq-bot-hakimi Memory Engine V3 anti-hallucination design.
 */

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS raw_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_uid TEXT UNIQUE NOT NULL,
  chat_key TEXT NOT NULL,
  scope TEXT NOT NULL,
  group_id TEXT NOT NULL DEFAULT '',
  sender_uid TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  text TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_raw_scope_ts ON raw_messages(scope, ts DESC);
CREATE INDEX IF NOT EXISTS idx_raw_sender_ts ON raw_messages(sender_uid, ts DESC);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  owner_uid TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'stable',
  category TEXT NOT NULL DEFAULT '其他',
  fact_key TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  tokens_text TEXT NOT NULL DEFAULT '',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  importance INTEGER NOT NULL DEFAULT 3,
  proof_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT NOT NULL DEFAULT '',
  provenance TEXT NOT NULL DEFAULT 'user_stated',
  evidence_origin TEXT NOT NULL DEFAULT 'user_spontaneous',
  source_event_ids_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.78,
  disclosure_policy TEXT NOT NULL DEFAULT 'normal',
  last_mentioned_ts INTEGER NOT NULL DEFAULT 0,
  last_recalled_ts INTEGER NOT NULL DEFAULT 0,
  retracted_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mem_scope_status ON memories(scope, status, owner_uid);
CREATE INDEX IF NOT EXISTS idx_mem_fact_key ON memories(scope, owner_uid, fact_key, status);
CREATE INDEX IF NOT EXISTS idx_mem_updated ON memories(updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  mem_id UNINDEXED,
  scope UNINDEXED,
  tokens_text
);

CREATE TABLE IF NOT EXISTS profiles (
  profile_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  nicknames_json TEXT NOT NULL DEFAULT '[]',
  relationship TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  msg_count INTEGER NOT NULL DEFAULT 0,
  first_seen_ts INTEGER NOT NULL DEFAULT 0,
  last_seen_ts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_profiles_scope_seen ON profiles(scope, last_seen_ts DESC);

CREATE TABLE IF NOT EXISTS tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  owner_uid TEXT NOT NULL DEFAULT '',
  fact_key TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tombstones_lookup ON tombstones(scope, owner_uid, fact_key);

CREATE TABLE IF NOT EXISTS affinities (
  user_id TEXT PRIMARY KEY,
  score INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS slang (
  term TEXT PRIMARY KEY,
  meaning TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate',
  scope TEXT NOT NULL DEFAULT 'global',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS followups (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_followups_due ON followups(scope, completed_at, due_at);
`;
