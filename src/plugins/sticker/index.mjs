import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeFetchBuffer } from '../../core/net.mjs';

const STICKER_TAGS = new Set(['happy', 'sad', 'angry', 'shy', 'confused', 'daily']);

function scoreTextMatch(haystack, query) {
  const h = String(haystack || '').toLowerCase();
  const q = String(query || '').toLowerCase().trim();
  if (!h || !q) return 0;
  let score = 0;
  if (h.includes(q)) score += 10;
  for (let i = 0; i < q.length - 1; i += 1) {
    const bg = q.slice(i, i + 2);
    if (h.includes(bg)) score += 1;
  }
  return score;
}

/**
 * M3 Plugin: Local Meme-Pack SQLite Library + QQ Favorite Stickers.
 */
export function createStickerPlugin({ fetchImpl = fetch } = {}) {
  const cooldownByChat = new Map();

  function listPackDbs(memeRoot) {
    if (!memeRoot || !fs.existsSync(memeRoot)) return [];
    const out = [];
    for (const d of fs.readdirSync(memeRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dbPath = path.join(memeRoot, d.name, 'index.db');
      if (fs.existsSync(dbPath)) out.push({ pack: d.name, packDir: path.join(memeRoot, d.name), dbPath });
    }
    return out;
  }

  function loadAllMemes(memeRoot) {
    const rows = [];
    for (const { pack, packDir, dbPath } of listPackDbs(memeRoot)) {
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        for (const r of db.prepare('SELECT path, tag, file_name, caption, keywords FROM memes').all()) {
          rows.push({
            pack,
            packDir,
            rel: r.path,
            tag: r.tag || 'daily',
            caption: r.caption || '',
            keywords: r.keywords || '',
            fileName: r.file_name || '',
          });
        }
      } catch { /* skip broken pack */ } finally {
        try { db?.close(); } catch {}
      }
    }
    return rows;
  }

  function pickMeme(memeRoot, { tag = '', query = '' } = {}) {
    const all = loadAllMemes(memeRoot);
    if (!all.length) return null;
    const wantTag = String(tag || '').trim().toLowerCase();
    const pool = wantTag ? all.filter((m) => String(m.tag).toLowerCase() === wantTag) : all;
    const searchPool = pool.length ? pool : all;

    if (query) {
      let best = null;
      let bestScore = 0;
      for (const m of searchPool) {
        const s = scoreTextMatch(`${m.caption} ${m.keywords} ${m.tag} ${m.fileName}`, query);
        if (s > bestScore) {
          bestScore = s;
          best = m;
        }
      }
      if (best && bestScore > 0) return best;
    }

    return searchPool[Math.floor(Math.random() * searchPool.length)];
  }

  function pickFavoriteSticker(stickersFile, query = '') {
    if (!stickersFile || !fs.existsSync(stickersFile)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(stickersFile, 'utf8'));
      const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
      if (!entries.length) return null;
      if (!query) return entries[Math.floor(Math.random() * entries.length)];
      let best = entries[0];
      let bestScore = -1;
      for (const e of entries) {
        const kw = Array.isArray(e.keywords) ? e.keywords.join(' ') : (e.keywords || '');
        const tags = Array.isArray(e.tags) ? e.tags.join(' ') : (e.tags || '');
        const haystack = [
          e.note,
          e.remark,
          e.summary,
          e.desc,
          e.localNote,
          e.emotion,
          e.emotionAlt,
          e.content,
          e.usage,
          kw,
          tags,
        ].filter(Boolean).join(' ');
        const s = scoreTextMatch(haystack, query);
        if (s > bestScore) {
          bestScore = s;
          best = e;
        }
      }
      return best;
    } catch {
      return null;
    }
  }

  return {
    name: 'sticker',

    turnContext(_turnInfo, ctx) {
      const memeRoot = path.join(ctx.dataDir, 'meme-packs');
      const all = loadAllMemes(memeRoot);
      if (!all.length) return '';
      const counts = new Map();
      for (const m of all) counts.set(m.tag, (counts.get(m.tag) || 0) + 1);
      const summary = [...counts.entries()].map(([t, c]) => `${t}(${c})`).join(', ');
      return `[表情包图库] 可用情绪标签: ${summary}。想配表情包时输出 action {type:"sticker", query:"关键词", tag?:"happy"|"sad"|"angry"|"shy"|"confused"|"daily"}。`;
    },

    actions: [
      {
        name: 'sticker',
        description: '{type:"sticker",query,tag?}',
        validate(a) {
          if (typeof a.query !== 'string' || !a.query.trim() || a.query.length > 100) {
            throw new TypeError('Invalid sticker query');
          }
          if (a.tag !== undefined && !STICKER_TAGS.has(a.tag)) {
            throw new TypeError('Invalid sticker tag');
          }
        },
        async execute(a, turnCtx, ctx) {
          const cfg = ctx.getConfig()?.plugins?.sticker || {};
          const now = Date.now();
          const cd = Math.max(0, Number(cfg.cooldownMs ?? 15_000));
          const until = cooldownByChat.get(turnCtx.chatKey) || 0;
          if (now < until) return { ok: false, reason: 'cooldown' };

          const memeRoot = path.join(ctx.dataDir, 'meme-packs');
          const meme = pickMeme(memeRoot, { tag: a.tag, query: a.query });
          if (meme) {
            const full = path.resolve(meme.packDir, String(meme.rel || '').replace(/^\/+/, ''));
            if (full.startsWith(path.resolve(meme.packDir)) && fs.existsSync(full)) {
              const buf = fs.readFileSync(full);
              cooldownByChat.set(turnCtx.chatKey, now + cd);
              await ctx.transport.sendSegments(
                { kind: turnCtx.kind, id: turnCtx.targetId },
                [{ type: 'image', data: { file: `base64://${buf.toString('base64')}` } }],
              );
              return { ok: true, via: 'meme-pack', file: meme.rel };
            }
          }

          const fav = pickFavoriteSticker(path.join(ctx.dataDir, 'stickers.json'), a.query);
          if (fav?.url) {
            const dl = await safeFetchBuffer(fav.url, { fetchImpl, maxBytes: 8 * 1024 * 1024, timeoutMs: 12_000 });
            cooldownByChat.set(turnCtx.chatKey, now + cd);
            await ctx.transport.sendSegments(
              { kind: turnCtx.kind, id: turnCtx.targetId },
              [{ type: 'image', data: { file: `base64://${dl.buffer.toString('base64')}` } }],
            );
            return { ok: true, via: 'favorite-sticker' };
          }
          return { ok: false, reason: 'no_match' };
        },
      },
    ],
  };
}
