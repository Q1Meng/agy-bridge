import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeStore } from '../src/core/store.mjs';
import { SecurityGuard } from '../src/core/security.mjs';
import { ActionRegistry } from '../src/core/protocol.mjs';
import { PluginHost } from '../src/core/plugin-host.mjs';
import { MessagePipeline } from '../src/core/pipeline.mjs';
import {
  clearSearchCache,
  mapDeepSeekResponse,
  normalizeSearchUrl,
  parseBingHtml,
  parseBingRss,
  runWebSearch,
} from '../src/plugins/web-search/providers.mjs';
import { createWebSearchPlugin } from '../src/plugins/web-search/index.mjs';

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

test('web-search parsers decode RSS/HTML/DeepSeek results and sanitize URLs', () => {
  assert.equal(normalizeSearchUrl('https://example.com/a#1'), 'https://example.com/a');
  assert.equal(normalizeSearchUrl('javascript:alert(1)'), '');
  assert.equal(normalizeSearchUrl('https://user:pass@example.com/x'), '');

  const rss = `
    <rss><channel>
      <item><title>Node.js &amp; LTS</title><link>https://nodejs.org/en#1</link><description><![CDATA[v24 <b>LTS</b> release]]></description></item>
    </channel></rss>`;
  const r1 = parseBingRss(rss, 5);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].title, 'Node.js & LTS');
  assert.equal(r1[0].url, 'https://nodejs.org/en');
  assert.match(r1[0].snippet, /v24 LTS release/);

  const html = `<li class="b_algo"><h2><a href="https://example.com/news">今日热点</a></h2><p>摘要内容</p></li>`;
  const r2 = parseBingHtml(html, 5);
  assert.equal(r2[0].url, 'https://example.com/news');
  assert.equal(r2[0].title, '今日热点');

  const ds = mapDeepSeekResponse({
    content: [
      { type: 'text', citations: [{ url: 'https://example.com/ds#2', cited_text: 'DeepSeek 引用摘要' }] },
      { type: 'web_search_tool_result', content: [{ type: 'web_search_result', title: 'DS结果', url: 'https://example.com/ds#2', page_age: '2026-12-11' }] },
    ],
  });
  assert.equal(ds.length, 1);
  assert.equal(ds[0].url, 'https://example.com/ds');
  assert.equal(ds[0].snippet, 'DeepSeek 引用摘要');
});

test('runWebSearch auto falls back to Bing RSS/HTML without throttling and caches repeat queries', async () => {
  clearSearchCache();
  let fetchCalls = 0;
  const fakeFetch = async (url) => {
    fetchCalls += 1;
    if (String(url).includes('format=rss')) {
      return new Response('<rss><channel><item><title>天气预报</title><link>https://weather.example.com/bj</link><description>晴 12度</description></item></channel></rss>', { status: 200 });
    }
    return new Response('', { status: 404 });
  };

  const r1 = await runWebSearch('北京天气', { provider: 'auto', maxResults: 5 }, { fetchImpl: fakeFetch, lookup: PUBLIC_DNS_LOOKUP });
  assert.equal(r1.provider, 'bing');
  assert.equal(r1.cached, false);
  assert.equal(r1.results[0].title, '天气预报');

  const r2 = await runWebSearch('北京天气', { provider: 'auto', maxResults: 5 }, { fetchImpl: fakeFetch, lookup: PUBLIC_DNS_LOOKUP });
  assert.equal(r2.cached, true);
  assert.equal(fetchCalls, 1);
});

test('MessagePipeline runs web_search inline in non-owner sandboxed group turn and honors maxRoundsPerTurn', async (t) => {
  clearSearchCache();
  const store = new BridgeStore(':memory:');
  t.after(() => store.close());

  const getConfig = () => ({
    ownerQQ: '10001',
    allow: { groups: ['200000001'] },
    plugins: { 'web-search': { enabled: true, provider: 'bing', maxRoundsPerTurn: 2 } },
  });
  const registry = new ActionRegistry();
  const pluginHost = new PluginHost({ store, registry, getConfig });
  const fakeFetch = async () => new Response(
    '<rss><channel><item><title>北京今日天气</title><link>https://weather.example.com/bj</link><description>晴转多云，最高12度</description></item></channel></rss>',
    { status: 200 },
  );
  pluginHost.register(createWebSearchPlugin({ fetchImpl: fakeFetch, lookup: PUBLIC_DNS_LOOKUP }));
  await pluginHost.boot({ store, registry, pluginHost, getConfig });

  const promptCalls = [];
  const sent = [];
  const pipeline = new MessagePipeline({
    store,
    security: new SecurityGuard({ store, getConfig }),
    registry,
    pluginHost,
    backend: {
      name: 'mock',
      prompt: async (req) => {
        promptCalls.push(req);
        if (promptCalls.length === 1) {
          return JSON.stringify({ reply: null, actions: [{ type: 'web_search', query: '北京今天天气' }] });
        }
        assert.match(req.text, /北京今日天气/);
        assert.match(req.text, /晴转多云，最高12度/);
        return JSON.stringify({ reply: ['今天北京晴转多云，最高12度哦。'], actions: [] });
      },
    },
    transport: { sendText: async (target, text) => sent.push({ target, text }) },
    getConfig,
  });

  await pipeline._processBatch('group:200000001', [
    { eventUid: 'w1', seq: 1, messageId: '1', kind: 'group', targetId: '200000001', chatKey: 'group:200000001', userId: '20002', text: '今天北京天气怎么样', directed: true, ts: Date.now() },
  ]);

  assert.equal(promptCalls.length, 2);
  assert.equal(promptCalls[0].owner, false);
  assert.equal(promptCalls[1].owner, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /最高12度/);

  // Bound test: if backend keeps emitting web_search beyond maxRoundsPerTurn, loop terminates cleanly
  promptCalls.length = 0;
  sent.length = 0;
  const loopPipeline = new MessagePipeline({
    store,
    security: new SecurityGuard({ store, getConfig }),
    registry,
    pluginHost,
    backend: {
      name: 'mock',
      prompt: async (req) => {
        promptCalls.push(req);
        return JSON.stringify({ reply: null, actions: [{ type: 'web_search', query: `loop-${promptCalls.length}` }] });
      },
    },
    transport: { sendText: async (target, text) => sent.push({ target, text }) },
    getConfig,
  });

  await loopPipeline._processBatch('group:200000001', [
    { eventUid: 'w2', seq: 2, messageId: '2', kind: 'group', targetId: '200000001', chatKey: 'group:200000001', userId: '20002', text: '死循环测试', directed: true, ts: Date.now() },
  ]);
  assert.equal(promptCalls.length, 3); // round 0 + round 1 + final round 2 (maxRoundsPerTurn = 2)
  assert.equal(sent.length, 1); // directed fallback '在的，怎么了'
});
