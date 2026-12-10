import { getSearchCacheSize, runWebSearch } from './providers.mjs';

export function formatSearchResults(res) {
  if (!res?.results?.length) {
    return `搜索词 "${res?.query || ''}" 未找到公开结果。`;
  }
  const lines = res.results.map((r, i) => {
    const snip = r.snippet ? ` — ${r.snippet}` : '';
    const pub = r.publishedAt ? ` (${r.publishedAt})` : '';
    return `${i + 1}. ${r.title}${pub}\n   ${r.url}${snip}`;
  });
  return `搜索词: ${res.query} (来源: ${res.provider})\n${lines.join('\n')}`;
}

/**
 * Bridge-side SSRF-safe Web Search plugin (AGY & DSH universal, no artificial throttling).
 */
export function createWebSearchPlugin(deps = {}) {
  let totalSearches = 0;

  return {
    name: 'web-search',

    turnContext() {
      return [
        '[联网搜索] 你随时可以免费联网搜索实时新闻、热点、天气、资料或任何拿不准的事实（无次数或冷却限制，拿不准就直接搜，不要靠猜）。',
        '用法：输出 {"reply": null, "actions": [{"type": "web_search", "query": "简洁搜索词"}]}，桥接会立刻把搜索结果发回给你继续组织最终回复（单轮支持连续补充搜索）。',
      ].join('\n');
    },

    actions: [
      {
        name: 'web_search',
        description: '{type:"web_search",query}',
        inlineContinuation: true,
        validate(a) {
          if (typeof a.query !== 'string' || !a.query.trim() || a.query.length > 200) {
            throw new TypeError('Invalid web_search query');
          }
        },
        async execute(a, _turnCtx, ctx) {
          const cfg = ctx.getConfig()?.plugins?.['web-search'] || {};
          const res = await runWebSearch(a.query.trim(), cfg, deps);
          totalSearches += 1;
          return {
            ok: true,
            ...res,
            formatted: formatSearchResults(res),
          };
        },
      },
    ],

    commands: {
      search: async ({ isOwner, rawArgs }, ctx) => {
        if (!isOwner) return null;
        if (!rawArgs) return '用法: /search <搜索词>';
        const cfg = ctx.getConfig()?.plugins?.['web-search'] || {};
        const res = await runWebSearch(rawArgs, cfg, deps);
        totalSearches += 1;
        return formatSearchResults(res);
      },
    },

    adminRoutes: [
      {
        method: 'GET',
        path: '/api/web-search/status',
        handler: async (_req, _res, { getConfig, sendJson }) => {
          const cfg = getConfig?.()?.plugins?.['web-search'] || {};
          sendJson({
            ok: true,
            provider: cfg.provider || 'auto',
            cacheSize: getSearchCacheSize(),
            totalSearches,
          });
        },
      },
    ],
  };
}
