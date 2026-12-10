import { normalizeText } from './tokenizer.mjs';

/**
 * 4 Hard Guardrails for Memory Writes (ported from qq-bot-hakimi quality_gate.py):
 * 1. Sensitive-data & path/secret blocker
 * 2. Write quality score (0..100, reject < 40)
 * 3. Fact key normalization & universal catch-all key blocker
 * 4. Near-duplicate detection (Jaccard similarity -> downgrade to reinforce)
 */

export const QUALITY_REJECT_THRESHOLD = 40;

const SENSITIVE_MEMORY_RE = new RegExp(
  [
    '/Users/', '/home/', '/etc/', '/var/', '/tmp/', '/root/', '/private/',
    '(?:^|\\s)~[\\\\/][A-Za-z0-9_.-]',
    '(?<![A-Za-z0-9_])[A-Za-z]:[\\\\/]',
    'file://', 'https?://', 'wss?://', 'ssh://',
    '127\\.0\\.0\\.1', '(?<![A-Za-z0-9_])localhost(?![A-Za-z0-9_])', '0\\.0\\.0\\.0',
    '192\\.168\\.', '(?<!\\d)10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(?!\\d)',
    '(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{10,}',
    '(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{20,}',
    '(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35}',
    '-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----',
    '(?<![A-Za-z0-9_])eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}',
    '(?<![A-Za-z0-9_])Bearer\\s+[A-Za-z0-9_./+-]{10,}',
    '(?<!\\d)1[3-9]\\d{9}(?!\\d)',
    '(?<!\\d)\\d{17}[\\dXx](?![\\dXx])',
    '(?<!\\d)\\d{16,19}(?!\\d)',
    '(?:token|password|passwd|api[_\\s-]?key|secret|密码|口令|密钥)\\s*[:=：是为]\\s*\\S{6,}',
    '验证码|身份证|银行卡',
  ].join('|'),
  'i',
);

const META_MEMORY_RE = /(?:记忆库|作为\s*AI|作为人工智能|系统提示|提示词|prompt|memory\s*engine)/i;
const CATCH_ALL_KEYS = new Set(['other', 'misc', 'general', 'info', 'fact', 'note', '其他', '杂项', '信息', '备注', '日常']);

export function isSensitiveMemory(text) {
  const norm = normalizeText(text);
  if (!norm) return false;
  return SENSITIVE_MEMORY_RE.test(norm);
}

export function normalizeFactKey(rawKey) {
  const norm = normalizeText(rawKey)
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
    .replace(/[^a-z0-9_\u4e00-\u9fff.:]/g, '')
    .replace(/^_+|_+$/g, '');
  return norm.slice(0, 64);
}

export function isCatchAllFactKey(factKey) {
  const k = normalizeFactKey(factKey);
  return !k || CATCH_ALL_KEYS.has(k);
}

export function scoreMemoryQuality({ text, factKey = '', importance = 3 }) {
  const norm = normalizeText(text);
  if (!norm || norm.length < 4) return 0;
  if (isSensitiveMemory(norm)) return 0;
  if (META_MEMORY_RE.test(norm)) return 0;

  let score = 55;
  if (norm.length >= 10 && norm.length <= 160) score += 15;
  if (norm.length > 260) score -= 15;
  if (factKey && !isCatchAllFactKey(factKey)) score += 15;
  if (Number(importance) >= 4) score += 10;
  if (/^(?:嗯|哦|哈哈|好的|收到|谢谢|晚安|早安)[！!。.~～]*$/.test(norm)) score -= 40;
  return Math.max(0, Math.min(100, score));
}

function charBigrams(s) {
  const norm = normalizeText(s).toLowerCase().replace(/\s+/g, '');
  const set = new Set();
  for (let i = 0; i < norm.length - 1; i += 1) {
    set.add(norm.slice(i, i + 2));
  }
  return set;
}

export function jaccardSimilarity(a, b) {
  const sa = charBigrams(a);
  const sb = charBigrams(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) {
    if (sb.has(x)) inter += 1;
  }
  return inter / (sa.size + sb.size - inter);
}
