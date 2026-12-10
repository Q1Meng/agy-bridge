import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../src/core/store.mjs';
import { SecurityGuard } from '../src/core/security.mjs';
import { ActionRegistry } from '../src/core/protocol.mjs';
import { PluginHost } from '../src/core/plugin-host.mjs';
import { MessagePipeline } from '../src/core/pipeline.mjs';
import { chunkDocument, resolveScopeFromRelPath } from '../src/plugins/knowledge/chunker.mjs';
import { createKnowledgePlugin } from '../src/plugins/knowledge/index.mjs';

test('knowledge chunker splits md/txt/json and resolves 3-tier scopes', () => {
  assert.equal(resolveScopeFromRelPath('global/lore.md'), 'global');
  assert.equal(resolveScopeFromRelPath('groups/200000001/rules.md'), 'group:200000001');
  assert.equal(resolveScopeFromRelPath('bots/100000001/faq.json'), 'bot:100000001');

  const mdChunks = chunkDocument('# 世界观\n\n这里是主城。\n\n## 钓鱼\n\n每天早上六点涨潮。', {
    ext: '.md',
    fileName: 'lore.md',
  });
  assert.equal(mdChunks.length, 2);
  assert.equal(mdChunks[0].heading, '世界观');
  assert.equal(mdChunks[1].heading, '世界观 > 钓鱼');

  const jsonChunks = chunkDocument(JSON.stringify([
    { q: '怎么领礼包', a: '在群里输入 /gift 即可领取', tags: ['新手'] },
  ]), { ext: '.json', fileName: 'faq.json' });
  assert.equal(jsonChunks.length, 1);
  assert.match(jsonChunks[0].content, /\/gift/);
});

test('knowledge plugin isolates group/bot scopes, hot-reloads, and runs inline kb_search in MessagePipeline', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kb-'));
  const kbDir = path.join(root, 'knowledge');
  fs.mkdirSync(path.join(kbDir, 'global'), { recursive: true });
  fs.mkdirSync(path.join(kbDir, 'groups', '100'), { recursive: true });
  fs.mkdirSync(path.join(kbDir, 'groups', '200'), { recursive: true });
  fs.mkdirSync(path.join(kbDir, 'bots', '6723'), { recursive: true });

  fs.writeFileSync(path.join(kbDir, 'global', 'intro.md'), '# 简介\n\n我是小鲸鱼助手，喜欢分享技术与日常。');
  fs.writeFileSync(path.join(kbDir, 'groups', '100', 'rules.md'), '# 100群规\n\n群100禁止发广告链接，暗号是海星。');
  fs.writeFileSync(path.join(kbDir, 'groups', '200', 'secret.txt'), '群200的内部暗语是深海蓝鲸。');
  fs.writeFileSync(path.join(kbDir, 'bots', '6723', 'persona.md'), '# 专属设定\n\n6723号机器人最喜欢吃烤鱼。');

  const store = new BridgeStore(':memory:');
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  let embCalls = 0;
  const getConfig = () => ({
    botId: '6723',
    ownerQQ: '10001',
    allow: { groups: ['100', '200'] },
    plugins: {
      knowledge: {
        enabled: true,
        dir: kbDir,
        embedding: { enabled: false },
      },
    },
  });

  const registry = new ActionRegistry();
  const pluginHost = new PluginHost({ store, registry, getConfig });
  const kb = createKnowledgePlugin({
    store,
    fetchImpl: async () => {
      embCalls += 1;
      throw new Error('should not be called when embedding.enabled=false');
    },
  });
  pluginHost.register(kb);
  await pluginHost.boot({ store, registry, pluginHost, getConfig, dataDir: root });

  // Zero embedding HTTP calls when disabled
  assert.equal(embCalls, 0);

  // Scope isolation: group:100 sees global + group:100 + bot:6723, NEVER group:200
  const r100 = await kb.search({ query: '暗号 海星', chatKey: 'group:100', botId: '6723', cfg: getConfig().plugins.knowledge });
  assert.equal(r100.results.length, 1);
  assert.match(r100.results[0].content, /海星/);

  const cross = await kb.search({ query: '深海蓝鲸', chatKey: 'group:100', botId: '6723', cfg: getConfig().plugins.knowledge });
  assert.equal(cross.results.length, 0);

  const botHit = await kb.search({ query: '烤鱼', chatKey: 'group:100', botId: '6723', cfg: getConfig().plugins.knowledge });
  assert.equal(botHit.results.length, 1);

  // Hot reload: update file & remove file
  fs.writeFileSync(path.join(kbDir, 'groups', '100', 'rules.md'), '# 100群规\n\n群100最新暗号是珊瑚礁。');
  fs.rmSync(path.join(kbDir, 'groups', '200', 'secret.txt'));
  const relSt = await kb.reload({ getConfig, dataDir: root });
  assert.equal(relSt.updated, 1);
  assert.equal(relSt.removed, 1);

  // Inline kb_search continuation inside MessagePipeline (non-owner group turn)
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
          return JSON.stringify({ reply: null, actions: [{ type: 'kb_search', query: '100群规 暗号' }] });
        }
        assert.match(req.text, /珊瑚礁/);
        return JSON.stringify({ reply: ['100群最新暗号是珊瑚礁哦~'], actions: [] });
      },
    },
    transport: { sendText: async (target, text) => sent.push({ target, text }) },
    getConfig,
  });

  await pipeline._processBatch('group:100', [
    { eventUid: 'k1', seq: 1, messageId: '1', kind: 'group', targetId: '100', chatKey: 'group:100', userId: '20002', text: '暗号是什么', directed: true, ts: Date.now() },
  ]);
  assert.equal(promptCalls.length, 2);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /珊瑚礁/);
});

test('knowledge plugin supports optional /v1/embeddings hybrid RRF search when enabled', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kb-emb-'));
  const kbDir = path.join(root, 'knowledge');
  fs.mkdirSync(path.join(kbDir, 'global'), { recursive: true });
  fs.writeFileSync(path.join(kbDir, 'global', 'guide.md'), '# 指南\n\n服务器重启请使用 systemctl restart。');

  const store = new BridgeStore(':memory:');
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cfg = {
    enabled: true,
    dir: kbDir,
    embedding: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'bge-m3',
      allowLocal: true,
    },
  };
  const kb = createKnowledgePlugin({
    store,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({
        data: body.input.map((_, i) => ({ index: i, embedding: [1, 0, 0] })),
      }), { status: 200 });
    },
  });
  store.execSchema(kb.schema);
  await kb.reload({ getConfig: () => ({ plugins: { knowledge: cfg } }), dataDir: root });

  // Query with zero keyword overlap still matches via vector similarity RRF!
  const res = await kb.search({ query: '如何重新启动服务', chatKey: 'group:1', cfg });
  assert.equal(res.results.length, 1);
  assert.match(res.results[0].content, /systemctl restart/);
});
