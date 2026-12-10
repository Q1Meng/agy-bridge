import path from 'node:path';

export const SUPPORTED_KB_EXTS = new Set(['.md', '.txt', '.json']);

/**
 * Resolve isolation scope from a relative path inside `knowledge/`:
 * - `groups/<numericId>/...` -> `group:<numericId>`
 * - `bots/<id>/...`          -> `bot:<id>`
 * - `global/...` or root     -> `global`
 */
export function resolveScopeFromRelPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/').filter(Boolean);
  if (parts[0] === 'groups' && /^\d+$/.test(parts[1] || '')) {
    return `group:${parts[1]}`;
  }
  if (parts[0] === 'bots' && /^[A-Za-z0-9_-]+$/.test(parts[1] || '')) {
    return `bot:${parts[1]}`;
  }
  return 'global';
}

function splitLongText(text, maxChars = 500, overlap = 60) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const paras = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';

  const flushBuf = () => {
    if (!buf.trim()) return;
    chunks.push(buf.trim());
    if (overlap > 0 && buf.length > overlap) {
      buf = buf.slice(-overlap).trim();
    } else {
      buf = '';
    }
  };

  for (const p of paras) {
    if (p.length > maxChars) {
      if (buf.trim()) {
        chunks.push(buf.trim());
        buf = '';
      }
      for (let i = 0; i < p.length; i += Math.max(1, maxChars - overlap)) {
        const slice = p.slice(i, i + maxChars).trim();
        if (slice) chunks.push(slice);
        if (i + maxChars >= p.length) break;
      }
      continue;
    }
    if (!buf) {
      buf = p;
    } else if (buf.length + 2 + p.length <= maxChars) {
      buf = `${buf}\n\n${p}`;
    } else {
      flushBuf();
      buf = buf && buf.length + 2 + p.length <= maxChars ? `${buf}\n\n${p}` : p;
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks;
}

function chunkMarkdown(rawText, fileName, maxChunkChars, overlapChars) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const stack = [];
  const sections = [];
  let curLines = [];

  const pushSection = () => {
    const body = curLines.join('\n').trim();
    if (!body) return;
    const heading = stack.length ? stack.join(' > ') : path.basename(fileName);
    sections.push({ heading, body });
  };

  for (const line of lines) {
    const m = /^(#{1,3})\s+(.+)$/.exec(line);
    if (m) {
      pushSection();
      curLines = [];
      const level = m[1].length;
      const title = m[2].trim();
      stack.length = Math.min(stack.length, level - 1);
      stack[level - 1] = title;
    } else {
      curLines.push(line);
    }
  }
  pushSection();

  const out = [];
  for (const sec of sections) {
    for (const part of splitLongText(sec.body, maxChunkChars, overlapChars)) {
      out.push({ heading: sec.heading, content: part });
    }
  }
  return out;
}

function chunkJson(rawText, fileName, maxChunkChars, overlapChars) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText || '').replace(/^\uFEFF/, ''));
  } catch {
    return splitLongText(rawText, maxChunkChars, overlapChars).map((c) => ({
      heading: path.basename(fileName),
      content: c,
    }));
  }

  const out = [];
  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i];
      if (item && typeof item === 'object') {
        const title = String(item.title || item.q || item.question || item.name || `条目 ${i + 1}`).trim();
        const body = String(item.content || item.a || item.answer || item.text || item.desc || JSON.stringify(item)).trim();
        const tags = Array.isArray(item.tags) && item.tags.length ? ` [标签: ${item.tags.join(', ')}]` : '';
        for (const part of splitLongText(`${title}${tags}\n${body}`, maxChunkChars, overlapChars)) {
          out.push({ heading: title, content: part });
        }
      } else {
        out.push({ heading: `${path.basename(fileName)}[${i}]`, content: String(item) });
      }
    }
    return out;
  }

  if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed)) {
      const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
      for (const part of splitLongText(text, maxChunkChars, overlapChars)) {
        out.push({ heading: k, content: part });
      }
    }
    return out;
  }

  return [{ heading: path.basename(fileName), content: String(parsed) }];
}

/**
 * Split `.md` / `.txt` / `.json` document into indexed chunks with heading context.
 */
export function chunkDocument(rawText, { ext, fileName = 'doc', maxChunkChars = 500, overlapChars = 60 } = {}) {
  const e = String(ext || path.extname(fileName)).toLowerCase();
  if (e === '.md') return chunkMarkdown(rawText, fileName, maxChunkChars, overlapChars);
  if (e === '.json') return chunkJson(rawText, fileName, maxChunkChars, overlapChars);
  return splitLongText(rawText, maxChunkChars, overlapChars).map((content) => ({
    heading: path.basename(fileName),
    content,
  }));
}
