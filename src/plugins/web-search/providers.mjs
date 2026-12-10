import { assertSafeExternalUrl, safeFetchBuffer } from '../../core/net.mjs';

const SEARCH_CACHE = new Map(); // cacheKey -> { expiresAt, value }
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 128;
const customProviders = new Map();

export function registerSearchProvider(name, fn) {
  if (!name || typeof fn !== 'function') {
    throw new TypeError('Search provider name and function required');
  }
  customProviders.set(String(name).toLowerCase(), fn);
}

export function clearSearchCache() {
  SEARCH_CACHE.clear();
}

export function getSearchCacheSize() {
  return SEARCH_CACHE.size;
}

export function normalizeSearchUrl(raw) {
  const s = String(raw ?? '').trim().replace(/#\d+$/, '');
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    if (u.username || u.password) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickTag(block, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return m ? decodeEntities(m[1]) : '';
}

export function parseBingRss(xml, maxResults = 6) {
  const results = [];
  const seen = new Set();
  for (const m of String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const url = normalizeSearchUrl(pickTag(block, 'link'));
    if (!url || seen.has(url)) continue;
    const title = pickTag(block, 'title').slice(0, 200);
    const snippet = pickTag(block, 'description').slice(0, 400);
    seen.add(url);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

export function parseBingHtml(html, maxResults = 6) {
  const results = [];
  const seen = new Set();
  const blocks = String(html ?? '').split('<li class="b_algo"').slice(1);
  for (const block of blocks) {
    const hrefMatch = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch) continue;
    const url = normalizeSearchUrl(decodeEntities(hrefMatch[1]));
    if (!url || seen.has(url)) continue;
    const titleMatch = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeEntities(titleMatch[1]).slice(0, 200) : '';
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? decodeEntities(snippetMatch[1]).slice(0, 400) : '';
    seen.add(url);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

export function mapDeepSeekResponse(response, maxResults = 6) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const resultBlocks = blocks.filter((b) => b?.type === 'web_search_tool_result');
  if (!resultBlocks.length) {
    throw new Error('DeepSeek returned no web_search_tool_result');
  }
  const snippets = new Map();
  for (const b of blocks) {
    if (b?.type !== 'text') continue;
    for (const cite of b.citations ?? []) {
      const url = normalizeSearchUrl(cite?.url);
      if (!url || snippets.has(url)) continue;
      const text = String(cite?.cited_text ?? '').trim();
      if (text) snippets.set(url, text);
    }
  }
  const seen = new Set();
  const results = [];
  for (const b of resultBlocks) {
    for (const item of b?.content ?? []) {
      if (item?.type !== 'web_search_result') continue;
      const url = normalizeSearchUrl(item.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = String(item.title ?? '').trim().slice(0, 200);
      const snippet = String(snippets.get(url) ?? '').trim().slice(0, 400);
      results.push({
        title: title || url,
        url,
        ...(snippet ? { snippet } : {}),
        ...(item.page_age ? { publishedAt: String(item.page_age).slice(0, 40) } : {}),
      });
      if (results.length >= maxResults) return results;
    }
  }
  return results;
}

export async function bingSearch(query, cfg = {}, deps = {}) {
  const maxResults = Math.max(1, Math.min(12, Number(cfg.maxResults || 6)));
  const timeoutMs = Math.max(3000, Number(cfg.timeoutMs || 15_000));
  const rss = new URL('https://cn.bing.com/search');
  rss.searchParams.set('q', query);
  rss.searchParams.set('format', 'rss');
  rss.searchParams.set('count', String(Math.min(20, maxResults * 2)));
  rss.searchParams.set('setlang', 'zh-hans');
  rss.searchParams.set('cc', 'CN');

  try {
    const dl = await safeFetchBuffer(rss.toString(), {
      maxBytes: 512 * 1024,
      timeoutMs,
      fetchImpl: deps.fetchImpl || fetch,
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
    });
    const parsed = parseBingRss(dl.buffer.toString('utf8'), maxResults);
    if (parsed.length) return parsed;
  } catch { /* fallback to Bing HTML */ }

  const html = new URL('https://cn.bing.com/search');
  html.searchParams.set('q', query);
  html.searchParams.set('count', String(Math.min(20, maxResults * 2)));
  html.searchParams.set('setlang', 'zh-hans');
  html.searchParams.set('cc', 'CN');
  const dlHtml = await safeFetchBuffer(html.toString(), {
    maxBytes: 1024 * 1024,
    timeoutMs,
    fetchImpl: deps.fetchImpl || fetch,
    ...(deps.lookup ? { lookup: deps.lookup } : {}),
  });
  return parseBingHtml(dlHtml.buffer.toString('utf8'), maxResults);
}

function resolveApiKey(cfg) {
  const literal = String(cfg.apiKey || '').trim();
  if (literal) return literal;
  const envName = String(cfg.apiKeyEnv || 'DEEPSEEK_API_KEY').trim();
  return envName ? String(process.env[envName] || '').trim() : '';
}

async function postSearchJson(endpointUrl, headers, bodyObj, { timeoutMs = 15_000, fetchImpl = fetch, lookup } = {}) {
  const u = await assertSafeExternalUrl(endpointUrl, lookup ? { lookup } : {});
  if (u.protocol !== 'https:') throw new Error('Search API endpoint must use https://');
  const res = await fetchImpl(u.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(bodyObj),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Search API HTTP ${res.status}`);
  return res.json();
}

export async function deepseekSearch(query, cfg = {}, deps = {}) {
  const key = resolveApiKey(cfg);
  if (!key) throw new Error('DeepSeek search apiKey not configured');
  const base = String(cfg.baseUrl || 'https://api.deepseek.com/anthropic/v1').replace(/\/+$/, '');
  const json = await postSearchJson(
    `${base}/messages`,
    { 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' },
    {
      model: String(cfg.model || 'deepseek-v4-flash'),
      max_tokens: 4096,
      messages: [{ role: 'user', content: [{ type: 'text', text: `Perform a web search for: ${query}` }] }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
    },
    { timeoutMs: Number(cfg.timeoutMs || 25_000), ...deps },
  );
  return mapDeepSeekResponse(json, Math.max(1, Number(cfg.maxResults || 6)));
}

export async function tavilySearch(query, cfg = {}, deps = {}) {
  const key = resolveApiKey(cfg);
  if (!key) throw new Error('Tavily apiKey not configured');
  const maxResults = Math.max(1, Number(cfg.maxResults || 6));
  const json = await postSearchJson(
    String(cfg.baseUrl || 'https://api.tavily.com/search'),
    {},
    { api_key: key, query, max_results: maxResults, search_depth: 'basic' },
    { timeoutMs: Number(cfg.timeoutMs || 15_000), ...deps },
  );
  return (json?.results || []).slice(0, maxResults).map((r) => ({
    title: String(r.title || '').slice(0, 200),
    url: normalizeSearchUrl(r.url),
    snippet: String(r.content || '').slice(0, 400),
  })).filter((r) => r.url);
}

export async function serperSearch(query, cfg = {}, deps = {}) {
  const key = resolveApiKey(cfg);
  if (!key) throw new Error('Serper apiKey not configured');
  const maxResults = Math.max(1, Number(cfg.maxResults || 6));
  const json = await postSearchJson(
    String(cfg.baseUrl || 'https://google.serper.dev/search'),
    { 'x-api-key': key },
    { q: query, num: maxResults, hl: 'zh-cn' },
    { timeoutMs: Number(cfg.timeoutMs || 15_000), ...deps },
  );
  return (json?.organic || []).slice(0, maxResults).map((r) => ({
    title: String(r.title || '').slice(0, 200),
    url: normalizeSearchUrl(r.link),
    snippet: String(r.snippet || '').slice(0, 400),
  })).filter((r) => r.url);
}

export async function braveSearch(query, cfg = {}, deps = {}) {
  const key = resolveApiKey(cfg);
  if (!key) throw new Error('Brave apiKey not configured');
  const maxResults = Math.max(1, Number(cfg.maxResults || 6));
  const u = new URL(String(cfg.baseUrl || 'https://api.search.brave.com/res/v1/web/search'));
  u.searchParams.set('q', query);
  u.searchParams.set('count', String(maxResults));
  const safe = await assertSafeExternalUrl(u.toString(), deps.lookup ? { lookup: deps.lookup } : {});
  const res = await (deps.fetchImpl || fetch)(safe.toString(), {
    headers: { accept: 'application/json', 'x-subscription-token': key },
    redirect: 'error',
    signal: AbortSignal.timeout(Number(cfg.timeoutMs || 15_000)),
  });
  if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);
  const json = await res.json();
  return (json?.web?.results || []).slice(0, maxResults).map((r) => ({
    title: String(r.title || '').slice(0, 200),
    url: normalizeSearchUrl(r.url),
    snippet: String(r.description || '').slice(0, 400),
  })).filter((r) => r.url);
}

export async function searxngSearch(query, cfg = {}, deps = {}) {
  const rawBase = String(cfg.baseUrl || '').trim();
  if (!rawBase) throw new Error('SearXNG baseUrl not configured');
  const maxResults = Math.max(1, Number(cfg.maxResults || 6));
  const u = new URL('/search', rawBase);
  u.searchParams.set('format', 'json');
  u.searchParams.set('q', query);
  const safe = await assertSafeExternalUrl(u.toString(), deps.lookup ? { lookup: deps.lookup } : {});
  const res = await (deps.fetchImpl || fetch)(safe.toString(), {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(Number(cfg.timeoutMs || 15_000)),
  });
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const json = await res.json();
  return (json?.results || []).slice(0, maxResults).map((r) => ({
    title: String(r.title || '').slice(0, 200),
    url: normalizeSearchUrl(r.url),
    snippet: String(r.content || '').slice(0, 400),
  })).filter((r) => r.url);
}

async function dispatchProvider(name, query, cfg, deps) {
  if (customProviders.has(name)) return customProviders.get(name)(query, cfg, deps);
  switch (name) {
    case 'bing': return bingSearch(query, cfg, deps);
    case 'deepseek': return deepseekSearch(query, cfg, deps);
    case 'tavily': return tavilySearch(query, cfg, deps);
    case 'serper': return serperSearch(query, cfg, deps);
    case 'brave': return braveSearch(query, cfg, deps);
    case 'searxng': return searxngSearch(query, cfg, deps);
    default: throw new Error(`Unknown web-search provider: ${name}`);
  }
}

export async function runWebSearch(query, cfg = {}, deps = {}) {
  const q = String(query || '').trim();
  if (!q) throw new TypeError('Search query is required');

  const provider = String(cfg.provider || 'auto').toLowerCase();
  const maxResults = Math.max(1, Math.min(12, Number(cfg.maxResults || 6)));
  const cacheKey = `${provider}|${maxResults}|${q.toLowerCase()}`;
  const now = Date.now();
  const hit = SEARCH_CACHE.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return { ...hit.value, cached: true };
  }

  let usedProvider = provider;
  let results;
  if (provider === 'auto') {
    const key = resolveApiKey(cfg);
    const apiProv = String(cfg.apiProvider || 'deepseek').toLowerCase();
    if (key) {
      try {
        usedProvider = apiProv;
        results = await dispatchProvider(apiProv, q, cfg, deps);
      } catch {
        usedProvider = 'bing';
        results = await bingSearch(q, cfg, deps);
      }
    } else {
      usedProvider = 'bing';
      results = await bingSearch(q, cfg, deps);
    }
  } else {
    results = await dispatchProvider(provider, q, cfg, deps);
  }

  const out = { query: q, provider: usedProvider, results: Array.isArray(results) ? results.slice(0, maxResults) : [], cached: false };
  if (SEARCH_CACHE.size >= CACHE_MAX) {
    const firstKey = SEARCH_CACHE.keys().next().value;
    if (firstKey !== undefined) SEARCH_CACHE.delete(firstKey);
  }
  SEARCH_CACHE.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, value: out });
  return out;
}
