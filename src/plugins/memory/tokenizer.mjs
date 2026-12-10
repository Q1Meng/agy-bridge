/**
 * Zero-dependency CJK bigram + Latin/digit tokenizer and text normalizer.
 */

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/**
 * Normalize text with NFKC and strip zero-width/bidi control characters.
 */
export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(INVISIBLE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Neutralize fake prompt tags (`<reply>`, `<silent/>`, `[系统提示]`) in untrusted memory text.
 */
export function neutralizePromptText(text) {
  return normalizeText(text)
    .replace(/</g, '＜')
    .replace(/>/g, '＞');
}

/**
 * Tokenize Chinese/English text into space-separated index tokens (CJK unigrams+bigrams + ASCII words).
 * Safe for FTS5 MATCH queries.
 */
export function tokenizeForFts(text) {
  const norm = normalizeText(text).toLowerCase();
  if (!norm) return '';
  const tokens = [];
  const seen = new Set();

  const add = (t) => {
    if (!t || seen.has(t)) return;
    seen.add(t);
    tokens.push(t);
  };

  // ASCII words & numbers
  const asciiMatches = norm.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of asciiMatches) add(w);

  // CJK runs -> bigrams (and unigrams for single-char runs)
  const cjkRuns = norm.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      add(run.slice(i, i + 2));
    }
  }

  return tokens.join(' ');
}

/**
 * Build a safe FTS5 OR query from user query text (strips all FTS5 syntax operators).
 */
export function buildSafeFtsQuery(text, maxTerms = 12) {
  const tokStr = tokenizeForFts(text);
  if (!tokStr) return '';
  const terms = tokStr
    .split(' ')
    .filter((t) => /^[a-z0-9_\u4e00-\u9fff]+$/i.test(t))
    .slice(0, maxTerms);
  if (!terms.length) return '';
  return terms.map((t) => `"${t}"`).join(' OR ');
}
