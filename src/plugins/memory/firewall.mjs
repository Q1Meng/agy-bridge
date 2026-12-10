import crypto from 'node:crypto';
import {
  QUALITY_REJECT_THRESHOLD,
  isCatchAllFactKey,
  isSensitiveMemory,
  jaccardSimilarity,
  normalizeFactKey,
  scoreMemoryQuality,
} from './quality-gate.mjs';
import { normalizeText, tokenizeForFts } from './tokenizer.mjs';

/**
 * Deterministic Memory Write Firewall (V3).
 * Enforces:
 * 1. Fail-closed evidence_spans verification against immutable `raw_messages` (non-assistant only).
 * 2. Anti-self-reinforcement & pragmatic mode filtering (blocks jokes/sarcasm/roleplay/hypothetical/polite_ack).
 * 3. LLM provenance spoofing stripper + trust-tier confidence caps.
 * 4. Uncapped exact `fact_key` tombstone check (blocks resurrecting retracted/deleted facts).
 * 5. Near-duplicate downgrade to `reinforce` (`proof_count += 1`).
 */

export const BLOCKED_STABLE_PRAGMATICS = new Set([
  'joke_sarcasm',
  'hypothetical',
  'roleplay',
  'quote_of_other',
  'emotional_vent',
  'polite_ack',
]);

export const TIER_CAPS = {
  model_inferred: 0.50,
  reactive_to_bot: 0.50,
  group_observed: 0.65,
  shared_lore: 0.80,
  user_direct_answer: 0.90,
  user_spontaneous: 0.92,
  legacy_v3: 0.90,
};

const FORBIDDEN_LLM_KEYS = new Set([
  'provenance',
  'source_event_ids',
  'source_event_ids_json',
  'root_lineage_id',
  'confidence',
  'evidence_origin',
  'status',
  'retracted_at',
  'ended_at',
]);

const SARCASM_CUE_RE = /(?:开玩笑|逗你|反话|狗头|\/s\b|\[sarcasm\]|假装|如果我是)/i;

export function sanitizeLlmPayload(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (!FORBIDDEN_LLM_KEYS.has(k)) out[k] = v;
  }
  return out;
}

export class MemoryLedger {
  constructor(store) {
    this.store = store;
  }

  ingestRawMessage({ eventUid, chatKey, scope, groupId = '', senderUid = '', senderName = '', role = 'user', text, ts = Date.now() }) {
    const clean = normalizeText(text);
    if (!clean || !eventUid) return false;
    const info = this.store.db.prepare(
      `INSERT OR IGNORE INTO raw_messages (event_uid, chat_key, scope, group_id, sender_uid, sender_name, role, text, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(String(eventUid), String(chatKey), String(scope), String(groupId), String(senderUid), String(senderName).slice(0, 80), String(role), clean.slice(0, 2000), Number(ts));
    return Number(info?.changes || 0) > 0;
  }

  hasTombstone(scope, ownerUid, factKey) {
    const fk = normalizeFactKey(factKey);
    if (!fk) return false;
    const row = this.store.db.prepare(
      `SELECT 1 FROM tombstones
       WHERE fact_key = ? AND (scope = ? OR scope = 'user_public')
         AND (owner_uid = '' OR owner_uid = ?)
       LIMIT 1`,
    ).get(fk, String(scope), String(ownerUid || ''));
    return Boolean(row);
  }

  /**
   * Explicitly forget / retract memories matching `factKey` in `scope`, recording a permanent tombstone.
   */
  forget({ scope, ownerUid = '', factKey, reason = 'user_corrected' }) {
    const fk = normalizeFactKey(factKey);
    if (!fk) return { retracted: 0 };
    const now = Date.now();
    return this.store.transaction((db) => {
      db.prepare(
        'INSERT INTO tombstones (scope, owner_uid, fact_key, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(String(scope), String(ownerUid || ''), fk, String(reason).slice(0, 200), now);

      const rows = db.prepare(
        `SELECT id FROM memories WHERE scope = ? AND fact_key = ? AND status = 'active'`,
      ).all(String(scope), fk);

      for (const r of rows) {
        db.prepare(`UPDATE memories SET status = 'retracted', retracted_at = ?, updated_at = ? WHERE id = ?`).run(now, now, r.id);
        db.prepare('DELETE FROM memories_fts WHERE mem_id = ?').run(r.id);
      }
      return { retracted: rows.length };
    });
  }

  /**
   * Verify evidence_spans against `raw_messages` (fail-closed).
   * Blocks assistant messages, empty quotes, and fabricated quotes.
   */
  verifyEvidence({ scope, evidenceSpans }) {
    if (!Array.isArray(evidenceSpans) || !evidenceSpans.length) {
      return { ok: false, reason: 'missing_evidence_spans' };
    }
    const verifiedEventIds = [];
    let matchedSpeakerUid = '';
    for (const span of evidenceSpans) {
      const eventUid = String(span?.eventUid || '').trim();
      const quote = normalizeText(span?.quote || '');
      if (!eventUid || quote.length < 2) {
        return { ok: false, reason: 'invalid_evidence_span' };
      }
      const raw = this.store.db.prepare(
        `SELECT event_uid, scope, sender_uid, role, text FROM raw_messages WHERE event_uid = ?`,
      ).get(eventUid);
      if (!raw) return { ok: false, reason: 'evidence_event_not_found' };
      if (raw.role === 'assistant') return { ok: false, reason: 'assistant_evidence_blocked' };
      if (raw.scope !== scope && scope !== 'user_public') return { ok: false, reason: 'evidence_scope_mismatch' };
      const rawNorm = normalizeText(raw.text).toLowerCase();
      if (!rawNorm.includes(quote.toLowerCase())) {
        return { ok: false, reason: 'evidence_quote_mismatch' };
      }
      if (SARCASM_CUE_RE.test(raw.text)) {
        return { ok: false, reason: 'sarcasm_cue_in_evidence' };
      }
      verifiedEventIds.push(raw.event_uid);
      if (!matchedSpeakerUid && raw.sender_uid) matchedSpeakerUid = raw.sender_uid;
    }
    return { ok: true, verifiedEventIds, speakerUid: matchedSpeakerUid };
  }

  /**
   * Write a memory through all 5 V3 Firewall Rules.
   */
  writeMemory(rawInput, { trustedLegacy = false } = {}) {
    const clean = trustedLegacy ? { ...rawInput } : sanitizeLlmPayload(rawInput);
    const scope = String(clean.scope || '').trim();
    const ownerUid = String(clean.ownerUid || clean.owner_uid || '').trim();
    const groupId = String(clean.groupId || clean.group_id || '').trim();
    const kind = String(clean.kind || 'stable');
    const category = String(clean.category || '其他');
    const text = normalizeText(clean.text || '');
    const pragmatic = String(clean.pragmatic || 'literal_assertion');

    if (!scope || !text) return { ok: false, reason: 'missing_scope_or_text' };
    if (isSensitiveMemory(text)) return { ok: false, reason: 'sensitive_content_blocked' };
    if (BLOCKED_STABLE_PRAGMATICS.has(pragmatic)) return { ok: false, reason: `blocked_pragmatic:${pragmatic}` };

    const factKey = normalizeFactKey(clean.factKey || clean.fact_key || text.slice(0, 32));
    if (isCatchAllFactKey(factKey)) return { ok: false, reason: 'catch_all_fact_key' };

    const quality = scoreMemoryQuality({ text, factKey, importance: clean.importance });
    if (quality < QUALITY_REJECT_THRESHOLD) return { ok: false, reason: `low_quality:${quality}` };

    if (this.hasTombstone(scope, ownerUid, factKey)) {
      return { ok: false, reason: 'tombstone_blocked' };
    }

    let verifiedEventIds = [];
    let evidenceOrigin = trustedLegacy ? (clean.evidenceOrigin || 'legacy_v3') : 'user_spontaneous';
    if (!trustedLegacy) {
      const ev = this.verifyEvidence({ scope, evidenceSpans: clean.evidenceSpans });
      if (!ev.ok) return { ok: false, reason: ev.reason };
      verifiedEventIds = ev.verifiedEventIds;
      if (scope.startsWith('group:') && ev.speakerUid && ownerUid && ev.speakerUid !== ownerUid) {
        evidenceOrigin = 'group_observed';
      }
    }

    const confidence = Math.min(TIER_CAPS[evidenceOrigin] ?? 0.65, Number(clean.confidence || 0.78));
    const tokensText = tokenizeForFts(text);
    const now = Date.now();

    return this.store.transaction((db) => {
      if (clean.id && trustedLegacy) {
        const dup = db.prepare('SELECT 1 FROM memories WHERE id = ? LIMIT 1').get(String(clean.id));
        if (dup) return { ok: true, action: 'duplicate_id', id: String(clean.id) };
      }

      // Check near-duplicate in same scope & owner_uid -> downgrade to reinforce
      const existing = db.prepare(
        `SELECT id, text, proof_count, confidence FROM memories
         WHERE scope = ? AND owner_uid = ? AND status = 'active'
         ORDER BY updated_at DESC LIMIT 60`,
      ).all(scope, ownerUid);

      for (const row of existing) {
        if (row.text === text || jaccardSimilarity(row.text, text) >= 0.58) {
          const nextProof = Number(row.proof_count || 1) + 1;
          const nextConf = Math.min(TIER_CAPS[evidenceOrigin] ?? 0.85, Number(row.confidence || 0.7) + 0.04);
          db.prepare(
            'UPDATE memories SET proof_count = ?, confidence = ?, last_mentioned_ts = ?, updated_at = ? WHERE id = ?',
          ).run(nextProof, nextConf, now, now, row.id);
          return { ok: true, action: 'reinforced', id: row.id, proofCount: nextProof };
        }
      }

      const id = clean.id && trustedLegacy ? String(clean.id) : `mem_${crypto.randomUUID()}`;
      const info = db.prepare(
        `INSERT OR IGNORE INTO memories (
          id, scope, owner_uid, group_id, kind, category, fact_key, text, tokens_text,
          keywords_json, importance, proof_count, status, provenance, evidence_origin,
          source_event_ids_json, confidence, disclosure_policy, last_mentioned_ts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?, ?, 'normal', ?, ?, ?)`,
      ).run(
        id, scope, ownerUid, groupId, kind, category, factKey, text, tokensText,
        JSON.stringify(Array.isArray(clean.keywords) ? clean.keywords.slice(0, 8) : []),
        Math.max(1, Math.min(5, Number(clean.importance) || 3)),
        trustedLegacy ? 'legacy' : 'user_stated',
        evidenceOrigin,
        JSON.stringify(verifiedEventIds),
        confidence,
        now, now, now,
      );
      if (Number(info?.changes || 0) === 0) {
        return { ok: true, action: 'duplicate_id', id };
      }
      db.prepare('INSERT INTO memories_fts (mem_id, scope, tokens_text) VALUES (?, ?, ?)').run(id, scope, tokensText);
      return { ok: true, action: 'inserted', id, confidence };
    });
  }
}
