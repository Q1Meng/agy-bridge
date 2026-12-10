import { assertSafeExternalUrl, isPrivateOrLoopbackIp } from '../../core/net.mjs';

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || (h && isPrivateOrLoopbackIp(h));
}

/**
 * Fetch embedding vectors from an OpenAI-compatible `/v1/embeddings` endpoint
 * (supports local Ollama/ONNX on loopback when `allowLocal !== false`, or public HTTPS APIs).
 */
export async function fetchEmbeddings(texts, embCfg = {}, { fetchImpl = fetch, lookup } = {}) {
  if (!embCfg?.enabled) throw new Error('Embedding is disabled');
  const rawBase = String(embCfg.baseUrl || '').trim().replace(/\/+$/, '');
  const model = String(embCfg.model || '').trim();
  if (!rawBase || !model) throw new Error('Embedding baseUrl and model are required');
  if (!Array.isArray(texts) || !texts.length) return [];

  const endpoint = /\/embeddings$/i.test(rawBase)
    ? rawBase
    : /\/v1$/i.test(rawBase)
      ? `${rawBase}/embeddings`
      : `${rawBase}/v1/embeddings`;

  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported embedding protocol: ${parsed.protocol}`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    await assertSafeExternalUrl(endpoint, lookup ? { lookup } : {});
  } else if (embCfg.allowLocal === false) {
    throw new Error('Local embedding endpoint blocked by allowLocal=false');
  }

  const headers = { 'content-type': 'application/json' };
  const apiKey = String(embCfg.apiKey || '').trim();
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, input: texts }),
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(3000, Number(embCfg.timeoutMs || 15_000))),
  });
  if (!res.ok) throw new Error(`Embedding API HTTP ${res.status}`);
  const data = await res.json();
  const rows = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
  if (rows.length !== texts.length) {
    throw new Error(`Embedding count mismatch: expected ${texts.length}, got ${rows.length}`);
  }
  return rows.map((r) => r.embedding);
}
