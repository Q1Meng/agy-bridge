import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildSafeFtsQuery, neutralizePromptText, tokenizeForFts } from '../memory/tokenizer.mjs';
import { SUPPORTED_KB_EXTS, chunkDocument, resolveScopeFromRelPath } from './chunker.mjs';
import { cosineSimilarity, fetchEmbeddings } from './embeddings.mjs';

const KB_SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_files (
  rel_path TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  chunk_id TEXT PRIMARY KEY,
  rel_path TEXT NOT NULL,
  scope TEXT NOT NULL,
  chunk_idx INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  tokens_text TEXT NOT NULL,
  embedding_json TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_scope ON kb_chunks(scope, rel_path);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  scope UNINDEXED,
  tokens_text
);
`;

const MAX_KB_FILE_BYTES = 2 * 1024 * 1024;

function walkKbFiles(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  const resolvedRoot = fs.realpathSync(rootDir);

  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const real = fs.realpathSync(full);
      if (!real.startsWith(resolvedRoot)) continue;
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_KB_EXTS.has(ext)) continue;
        if (entry.name.toLowerCase() === 'readme.md') continue;
        const st = fs.statSync(full);
        if (st.size === 0 || st.size > MAX_KB_FILE_BYTES) continue;
        const relPath = path.relative(rootDir, full).replace(/\\/g, '/');
        results.push({ full, relPath, ext });
      }
    }
  };
  visit(rootDir);
  return results;
}

export function formatKbResults(res) {
  if (!res?.results?.length) {
    return `知识库中未找到与 "${res?.query || ''}" 相关的内容。`;
  }
  const lines = res.results.map((r, i) => {
    const head = neutralizePromptText(r.heading || r.relPath);
    const body = neutralizePromptText(r.content);
    return `${i + 1}. [${r.relPath} | ${head}]\n${body}`;
  });
  return `知识库检索结果 (${res.query}):\n${lines.join('\n\n')}`;
}

/**
 * Local Zero-Cost Knowledge Base Plugin (SQLite FTS5 + 3-tier scope isolation + optional /v1/embeddings hybrid).
 */
export function createKnowledgePlugin({ store, fetchImpl = fetch, lookup } = {}) {
  function allowedScopesFor({ chatKey = '', botId = '' } = {}) {
    const scopes = ['global'];
    if (String(chatKey).startsWith('group:')) scopes.push(String(chatKey));
    if (botId) scopes.push(`bot:${String(botId)}`);
    return scopes;
  }

  function resolveKbDir(ctx) {
    const cfg = ctx?.getConfig?.()?.plugins?.knowledge || {};
    if (cfg.dir) return path.resolve(cfg.dir);
    return path.join(ctx.dataDir, 'knowledge');
  }

  async function reload(ctx) {
    const kbDir = resolveKbDir(ctx);
    for (const sub of ['', 'global', 'groups', 'bots']) {
      fs.mkdirSync(path.join(kbDir, sub), { recursive: true, mode: 0o700 });
    }

    const cfg = ctx?.getConfig?.()?.plugins?.knowledge || {};
    const maxChunkChars = Math.max(150, Number(cfg.maxChunkChars || 500));
    const files = walkKbFiles(kbDir);
    const seen = new Set();
    const existing = new Map(
      store.db.prepare('SELECT rel_path, sha256 FROM kb_files').all().map((r) => [r.rel_path, r.sha256]),
    );

    let updated = 0;
    let removed = 0;
    const now = Date.now();

    for (const f of files) {
      seen.add(f.relPath);
      const raw = fs.readFileSync(f.full, 'utf8');
      const sha = crypto.createHash('sha256').update(raw).digest('hex');
      if (existing.get(f.relPath) === sha) continue;

      const scope = resolveScopeFromRelPath(f.relPath);
      const chunks = chunkDocument(raw, { ext: f.ext, fileName: f.relPath, maxChunkChars });

      let embeddings = [];
      if (cfg.embedding?.enabled === true && chunks.length) {
        try {
          embeddings = await fetchEmbeddings(
            chunks.map((c) => `${c.heading}\n${c.content}`),
            cfg.embedding,
            { fetchImpl, lookup },
          );
        } catch (err) {
          ctx?.logger?.warn(`[knowledge] Embedding skipped for ${f.relPath}: ${err.message}`);
        }
      }

      store.transaction((db) => {
        const oldChunks = db.prepare('SELECT chunk_id FROM kb_chunks WHERE rel_path = ?').all(f.relPath);
        for (const oc of oldChunks) {
          db.prepare('DELETE FROM kb_chunks_fts WHERE chunk_id = ?').run(oc.chunk_id);
        }
        db.prepare('DELETE FROM kb_chunks WHERE rel_path = ?').run(f.relPath);

        for (let i = 0; i < chunks.length; i += 1) {
          const c = chunks[i];
          const chunkId = `kb_${crypto.createHash('sha1').update(`${f.relPath}#${i}`).digest('hex').slice(0, 18)}`;
          const tokensText = tokenizeForFts(`${c.heading} ${c.content}`);
          const embJson = Array.isArray(embeddings[i]) ? JSON.stringify(embeddings[i]) : '';
          db.prepare(
            `INSERT INTO kb_chunks (chunk_id, rel_path, scope, chunk_idx, heading, content, tokens_text, embedding_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(chunkId, f.relPath, scope, i, c.heading.slice(0, 200), c.content, tokensText, embJson, now);
          db.prepare('INSERT INTO kb_chunks_fts (chunk_id, scope, tokens_text) VALUES (?, ?, ?)').run(chunkId, scope, tokensText);
        }

        db.prepare(
          `INSERT INTO kb_files (rel_path, scope, sha256, chunk_count, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(rel_path) DO UPDATE SET scope = excluded.scope, sha256 = excluded.sha256, chunk_count = excluded.chunk_count, updated_at = excluded.updated_at`,
        ).run(f.relPath, scope, sha, chunks.length, now);
      });
      updated += 1;
    }

    for (const relPath of existing.keys()) {
      if (seen.has(relPath)) continue;
      store.transaction((db) => {
        const oldChunks = db.prepare('SELECT chunk_id FROM kb_chunks WHERE rel_path = ?').all(relPath);
        for (const oc of oldChunks) {
          db.prepare('DELETE FROM kb_chunks_fts WHERE chunk_id = ?').run(oc.chunk_id);
        }
        db.prepare('DELETE FROM kb_chunks WHERE rel_path = ?').run(relPath);
        db.prepare('DELETE FROM kb_files WHERE rel_path = ?').run(relPath);
      });
      removed += 1;
    }

    const totalFiles = Number(store.db.prepare('SELECT COUNT(*) AS c FROM kb_files').get()?.c || 0);
    const totalChunks = Number(store.db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get()?.c || 0);
    return { scanned: files.length, updated, removed, totalFiles, totalChunks, kbDir };
  }

  async function search({ query, chatKey = '', botId = '', limit = 6, cfg = {} }) {
    const q = String(query || '').trim();
    if (!q) return { query: q, results: [] };
    const scopes = allowedScopesFor({ chatKey, botId });
    const placeholders = scopes.map(() => '?').join(',');
    const ftsQuery = buildSafeFtsQuery(q, 14);
    const queryTerms = tokenizeForFts(q).split(' ').filter(Boolean);

    const ftsRows = ftsQuery
      ? store.db.prepare(
          `SELECT c.chunk_id, c.rel_path, c.scope, c.heading, c.content, c.tokens_text
           FROM kb_chunks_fts f
           JOIN kb_chunks c ON c.chunk_id = f.chunk_id
           WHERE f.tokens_text MATCH ? AND c.scope IN (${placeholders})
           LIMIT 30`,
        ).all(ftsQuery, ...scopes)
      : [];

    const byId = new Map();
    const scores = new Map();
    ftsRows.forEach((r, idx) => {
      const tokSet = new Set(String(r.tokens_text || '').split(' '));
      let overlap = 0;
      for (const t of queryTerms) {
        if (tokSet.has(t)) overlap += 1;
      }
      if (queryTerms.length > 0 && overlap === 0) return;
      byId.set(r.chunk_id, r);
      const rrf = 1.2 / (60 + idx + 1) + overlap * 0.02;
      scores.set(r.chunk_id, (scores.get(r.chunk_id) || 0) + rrf);
    });

    // Optional hybrid vector RRF fusion when embedding is explicitly enabled
    if (cfg.embedding?.enabled === true) {
      try {
        const [qEmb] = await fetchEmbeddings([q], cfg.embedding, { fetchImpl, lookup });
        if (Array.isArray(qEmb) && qEmb.length) {
          const vecCandidates = store.db.prepare(
            `SELECT chunk_id, rel_path, scope, heading, content, embedding_json
             FROM kb_chunks
             WHERE scope IN (${placeholders}) AND embedding_json != ''`,
          ).all(...scopes);
          const vecRanked = vecCandidates
            .map((c) => {
              let emb = null;
              try { emb = JSON.parse(c.embedding_json); } catch {}
              return { row: c, sim: cosineSimilarity(qEmb, emb) };
            })
            .filter((x) => x.sim > 0.15)
            .sort((a, b) => b.sim - a.sim)
            .slice(0, 20);
          vecRanked.forEach((item, idx) => {
            byId.set(item.row.chunk_id, item.row);
            scores.set(item.row.chunk_id, (scores.get(item.row.chunk_id) || 0) + 1.0 / (60 + idx + 1));
          });
        }
      } catch { /* fall back to BM25 cleanly */ }
    }

    const ranked = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, limit))
      .map(([id, score]) => {
        const r = byId.get(id);
        return {
          chunkId: r.chunk_id,
          relPath: r.rel_path,
          scope: r.scope,
          heading: r.heading,
          content: r.content,
          score: Number(score.toFixed(4)),
        };
      });

    return { query: q, results: ranked };
  }

  return {
    name: 'knowledge',
    schema: KB_SCHEMA,
    reload,
    search,

    async init(ctx) {
      try {
        const st = await reload(ctx);
        ctx.logger?.info(`[knowledge] Loaded ${st.totalFiles} files (${st.totalChunks} chunks) from ${st.kbDir}`);
      } catch (err) {
        ctx.logger?.warn(`[knowledge] Initial load failed: ${err.message}`);
      }
    },

    async turnContext(turnInfo, ctx) {
      const scopes = allowedScopesFor({ chatKey: turnInfo.chatKey, botId: turnInfo.botId });
      const placeholders = scopes.map(() => '?').join(',');
      const avail = Number(
        store.db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks WHERE scope IN (${placeholders})`).get(...scopes)?.c || 0,
      );
      if (avail === 0) return '';

      const cfg = ctx.getConfig()?.plugins?.knowledge || {};
      const blocks = [];
      const maxItems = Math.max(1, Number(cfg.autoRecallMaxItems ?? 3));
      const maxChars = Math.max(200, Number(cfg.autoRecallMaxChars ?? 900));

      if (turnInfo.queryText) {
        const res = await search({
          query: turnInfo.queryText,
          chatKey: turnInfo.chatKey,
          botId: turnInfo.botId,
          limit: maxItems,
          cfg,
        });
        if (res.results.length) {
          const lines = [];
          let used = 0;
          for (const r of res.results) {
            const line = `- [${r.relPath} | ${neutralizePromptText(r.heading)}] ${neutralizePromptText(r.content)}`;
            if (used + line.length > maxChars && lines.length > 0) break;
            lines.push(line.slice(0, maxChars));
            used += line.length;
          }
          if (lines.length) {
            blocks.push(`[本地知识库参考]\n${lines.join('\n')}`);
          }
        }
      }

      blocks.push('[知识库检索] 需要查阅更详细设定或原文时，可输出 {"reply": null, "actions": [{"type": "kb_search", "query": "关键词"}]} 检索本地知识库。');
      return blocks;
    },

    actions: [
      {
        name: 'kb_search',
        description: '{type:"kb_search",query}',
        inlineContinuation: true,
        validate(a) {
          if (typeof a.query !== 'string' || !a.query.trim() || a.query.length > 200) {
            throw new TypeError('Invalid kb_search query');
          }
        },
        async execute(a, turnCtx, ctx) {
          const cfg = ctx.getConfig()?.plugins?.knowledge || {};
          const res = await search({
            query: a.query.trim(),
            chatKey: turnCtx.chatKey,
            botId: turnCtx.botId || ctx.getConfig()?.botId || '',
            limit: Math.max(1, Number(cfg.maxSearchItems ?? 6)),
            cfg,
          });
          return {
            ok: true,
            ...res,
            formatted: formatKbResults(res),
          };
        },
      },
    ],

    commands: {
      kb: async ({ isOwner, args, event }, ctx) => {
        if (!isOwner) return null;
        const sub = String(args[0] || 'list').toLowerCase();
        if (sub === 'reload') {
          const st = await reload(ctx);
          return `知识库已重载: 扫描=${st.scanned} 更新=${st.updated} 移除=${st.removed} | 总文件=${st.totalFiles} 总切片=${st.totalChunks}\n目录: ${st.kbDir}`;
        }
        if (sub === 'search' && args.length > 1) {
          const q = args.slice(1).join(' ');
          const res = await search({
            query: q,
            chatKey: event?.chatKey || '',
            botId: ctx.getConfig()?.botId || '',
            cfg: ctx.getConfig()?.plugins?.knowledge || {},
          });
          return formatKbResults(res);
        }
        const files = store.db.prepare('SELECT rel_path, scope, chunk_count FROM kb_files ORDER BY rel_path').all();
        if (!files.length) {
          return `知识库当前为空。\n请将 .md/.txt/.json 放入: ${resolveKbDir(ctx)}/{global,groups/<群号>,bots/<botId>}/ 后发送 /kb reload`;
        }
        return [
          `知识库文件 (${files.length}):`,
          ...files.slice(0, 20).map((f) => `- [${f.scope}] ${f.rel_path} (${f.chunk_count} 块)`),
        ].join('\n');
      },
    },

    adminRoutes: [
      {
        method: 'GET',
        path: '/api/kb/status',
        handler: async (_req, _res, { getConfig, sendJson }) => {
          const cfg = getConfig?.()?.plugins?.knowledge || {};
          const totalFiles = Number(store.db.prepare('SELECT COUNT(*) AS c FROM kb_files').get()?.c || 0);
          const totalChunks = Number(store.db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get()?.c || 0);
          sendJson({
            ok: true,
            totalFiles,
            totalChunks,
            embeddingEnabled: cfg.embedding?.enabled === true,
          });
        },
      },
      {
        method: 'POST',
        path: '/api/kb/reload',
        handler: async (_req, _res, { getConfig, sendJson }) => {
          const st = await reload({ getConfig, dataDir: path.dirname(store.dbPath) });
          sendJson({ ok: true, ...st });
        },
      },
    ],
  };
}
