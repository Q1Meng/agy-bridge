import crypto from 'node:crypto';
import { MEMORY_SCHEMA } from './schema.mjs';
import { MemoryLedger } from './firewall.mjs';
import { MemoryRetriever } from './retrieve.mjs';

function scopeForChatKey(chatKey) {
  if (chatKey.startsWith('group:')) return chatKey;
  if (chatKey.startsWith('private:')) return `dm:${chatKey.slice('private:'.length)}`;
  return 'user_public';
}

/**
 * M4 Plugin: Anti-hallucination Memory Engine (V3) + Affinity + Slang + Followups.
 */
export function createMemoryPlugin({ store }) {
  const ledger = new MemoryLedger(store);
  const retriever = new MemoryRetriever(store);

  return {
    name: 'memory',
    schema: MEMORY_SCHEMA,
    ledger,
    retriever,

    init(ctx) {
      // Wire privateFromGroupChatters checker using immutable raw_messages
      ctx.security?.setGroupChatterChecker((userId, isGroupAllowed) => {
        const rows = store.db.prepare(
          `SELECT DISTINCT group_id FROM raw_messages WHERE sender_uid = ? AND role = 'user' AND group_id != '' LIMIT 30`,
        ).all(String(userId));
        return rows.some((r) => isGroupAllowed(r.group_id));
      });
    },

    onInbound(event) {
      const scope = scopeForChatKey(event.chatKey);
      ledger.ingestRawMessage({
        eventUid: event.eventUid,
        chatKey: event.chatKey,
        scope,
        groupId: event.kind === 'group' ? event.targetId : '',
        senderUid: event.userId,
        senderName: event.senderName,
        role: event.isSelf ? 'assistant' : 'user',
        text: event.text,
        ts: event.ts,
      });
    },

    turnContext(turnInfo, ctx) {
      const cfg = ctx.getConfig()?.plugins?.memory || {};
      const blocks = [];

      const recalled = retriever.recall({
        chatKey: turnInfo.chatKey,
        queryText: turnInfo.queryText,
        peerUids: turnInfo.peerUids || [],
        maxItems: Number(cfg.maxRecallItems ?? 4),
        maxChars: Number(cfg.maxRecallChars ?? 600),
        maxL0Chars: Number(cfg.maxL0Chars ?? 450),
        injectGroupMemory: cfg.injectGroupMemory !== false,
      });
      if (recalled) blocks.push(recalled);

      const scope = scopeForChatKey(turnInfo.chatKey);
      const dueFollowups = store.db.prepare(
        `SELECT id, text, due_at FROM followups WHERE scope = ? AND completed_at = 0 AND due_at <= ? ORDER BY due_at ASC LIMIT 3`,
      ).all(scope, Date.now());
      if (dueFollowups.length) {
        blocks.push(`[到期跟进事项]\n${dueFollowups.map((f) => `- (${f.id}) ${f.text}`).join('\n')}`);
      }

      return blocks;
    },

    actions: [
      {
        name: 'memory',
        description: '{type:"memory",text,factKey?,evidenceSpans:[{eventUid,quote}],pragmatic?}',
        validate(a) {
          if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > 500) {
            throw new TypeError('Invalid memory text');
          }
          if (!Array.isArray(a.evidenceSpans) || !a.evidenceSpans.length) {
            throw new TypeError('Memory write requires non-empty evidenceSpans');
          }
        },
        execute(a, turnCtx) {
          const scope = scopeForChatKey(turnCtx.chatKey);
          const lastUser = [...(turnCtx.rows || [])].reverse().find((r) => !r.isSelf);
          return ledger.writeMemory({
            ...a,
            scope,
            ownerUid: lastUser?.userId || '',
            groupId: turnCtx.kind === 'group' ? turnCtx.targetId : '',
          });
        },
      },
      {
        name: 'affinity',
        description: '{type:"affinity",memberId,delta,reason}',
        validate(a) {
          if (typeof a.memberId !== 'string' || !a.memberId.trim()) throw new TypeError('Invalid memberId');
          if (!Number.isInteger(a.delta) || a.delta === 0 || Math.abs(a.delta) > 20) throw new TypeError('Invalid affinity delta');
          if (typeof a.reason !== 'string' || !a.reason.trim()) throw new TypeError('Invalid affinity reason');
        },
        execute(a) {
          const uid = String(a.memberId).trim();
          const cur = store.db.prepare('SELECT score FROM affinities WHERE user_id = ?').get(uid);
          const nextScore = Math.max(-100, Math.min(500, Number(cur?.score || 0) + a.delta));
          store.db.prepare(
            `INSERT INTO affinities (user_id, score, reason, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET score = excluded.score, reason = excluded.reason, updated_at = excluded.updated_at`,
          ).run(uid, nextScore, a.reason.slice(0, 120), Date.now());
          return { userId: uid, score: nextScore };
        },
      },
      {
        name: 'followup',
        description: '{type:"followup",text,dueAt}',
        validate(a) {
          if (typeof a.text !== 'string' || !a.text.trim()) throw new TypeError('Invalid followup text');
          if (!Number.isSafeInteger(a.dueAt)) throw new TypeError('Invalid followup dueAt');
        },
        execute(a, turnCtx) {
          const id = `fu_${crypto.randomUUID().slice(0, 8)}`;
          const now = Date.now();
          store.db.prepare(
            'INSERT INTO followups (id, scope, text, due_at, completed_at, created_at) VALUES (?, ?, ?, ?, 0, ?)',
          ).run(id, scopeForChatKey(turnCtx.chatKey), a.text.slice(0, 300), a.dueAt, now);
          return { id };
        },
      },
      {
        name: 'complete',
        description: '{type:"complete",id}',
        validate(a) {
          if (typeof a.id !== 'string' || !a.id.trim()) throw new TypeError('Invalid complete id');
        },
        execute(a, turnCtx) {
          const info = store.db.prepare(
            'UPDATE followups SET completed_at = ? WHERE id = ? AND scope = ?',
          ).run(Date.now(), a.id, scopeForChatKey(turnCtx.chatKey));
          return { completed: Number(info?.changes || 0) };
        },
      },
    ],

    adminRoutes: [
      {
        method: 'GET',
        path: '/api/memory/search',
        handler: async (_req, _res, { url, sendJson }) => {
          const scope = String(url.searchParams.get('scope') || 'user_public');
          const q = String(url.searchParams.get('q') || '');
          sendJson({ ok: true, items: retriever.search({ scope, query: q, limit: 20 }) });
        },
      },
      {
        method: 'POST',
        path: '/api/memory/forget',
        handler: async (_req, _res, { readBody, sendJson }) => {
          const body = await readBody();
          const scope = String(body.scope || '');
          const factKey = String(body.factKey || '');
          if (!scope || !factKey) {
            sendJson({ ok: false, error: 'scope and factKey required' }, 400);
            return;
          }
          const out = ledger.forget({ scope, factKey, reason: String(body.reason || 'admin_forget') });
          sendJson({ ok: true, ...out });
        },
      },
    ],
  };
}
