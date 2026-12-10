import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BridgeStore } from '../src/core/store.mjs';
import { MEMORY_SCHEMA } from '../src/plugins/memory/schema.mjs';
import { createStickerPlugin } from '../src/plugins/sticker/index.mjs';
import { createPrivatePersonaPlugin } from '../src/plugins/private-persona/index.mjs';
import { createDiaryPlugin, diaryDateKey } from '../src/plugins/diary/index.mjs';
import { createVideoExtractPlugin, extractSupportedVideoUrl, shouldProxyVideoDomain } from '../src/plugins/video-extract/index.mjs';

test('M3 sticker plugin picks meme from SQLite index.db and sends base64 image', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const packDir = path.join(root, 'meme-packs', 'demo');
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, 'happy.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  const db = new DatabaseSync(path.join(packDir, 'index.db'));
  db.exec('CREATE TABLE memes (path TEXT PRIMARY KEY, tag TEXT, file_name TEXT, caption TEXT, keywords TEXT)');
  db.prepare('INSERT INTO memes VALUES (?, ?, ?, ?, ?)').run('happy.png', 'happy', 'happy.png', '开心转圈圈', '开心 卖萌');
  db.close();

  const sent = [];
  const plugin = createStickerPlugin();
  const ctx = {
    dataDir: root,
    getConfig: () => ({ plugins: { sticker: { cooldownMs: 0 } } }),
    transport: { sendSegments: async (target, segs) => sent.push({ target, segs }) },
  };

  const turnBlock = plugin.turnContext({}, ctx);
  assert.match(turnBlock, /happy\(1\)/);

  const res = await plugin.actions[0].execute(
    { type: 'sticker', query: '开心', tag: 'happy' },
    { chatKey: 'group:1', kind: 'group', targetId: '1' },
    ctx,
  );
  assert.equal(res.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].segs[0].data.file, /^base64:\/\//);
});

test('M3 sticker plugin matches real stickers.json fields (desc, emotion, keywords, tags)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-favstk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, 'stickers.json'), JSON.stringify([
    { id: '1', url: 'https://93.184.216.34/a.png', desc: '小猫打盹', emotion: 'sleepy', keywords: ['睡觉'], tags: ['daily'] },
    { id: '2', url: 'https://93.184.216.34/b.png', desc: '小鱼欢呼', emotion: 'happy', keywords: ['庆祝', '开心'], tags: ['happy'] },
  ]));

  const sent = [];
  const fakeFetch = async (url) => {
    assert.equal(url, 'https://93.184.216.34/b.png');
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  const plugin = createStickerPlugin({ fetchImpl: fakeFetch });
  const ctx = {
    dataDir: root,
    getConfig: () => ({ plugins: { sticker: { cooldownMs: 0 } } }),
    transport: { sendSegments: async (target, segs) => sent.push({ target, segs }) },
  };

  const res = await plugin.actions[0].execute(
    { type: 'sticker', query: '欢呼 庆祝' },
    { chatKey: 'group:2', kind: 'group', targetId: '2' },
    ctx,
  );
  assert.equal(res.ok, true);
  assert.equal(res.via, 'favorite-sticker');
  assert.equal(sent.length, 1);
});

test('M5 private-persona isolates per-QQ speaking style to non-owner private chats', (t) => {
  const store = new BridgeStore(':memory:');
  t.after(() => store.close());

  const plugin = createPrivatePersonaPlugin({ store });
  store.execSchema(plugin.schema);

  // Blocked in group chat
  const grpMsg = plugin.commands.persona({ event: { kind: 'group', userId: '123456' }, rawArgs: 'set 傲娇', isOwner: false });
  assert.match(grpMsg, /只能在私聊/);

  // Saved in non-owner private chat
  const setMsg = plugin.commands.persona({ event: { kind: 'private', userId: '123456' }, rawArgs: 'set 说话简短带颜文字', isOwner: false });
  assert.match(setMsg, /已保存/);

  const injected = plugin.turnContext({ kind: 'private', targetId: '123456', ownerTurn: false });
  assert.match(injected, /说话简短带颜文字/);

  // Owner turn never receives custom private persona
  assert.equal(plugin.turnContext({ kind: 'private', targetId: '123456', ownerTurn: true }), '');
});

test('M7 diary plugin writes daily diary and sends idempotent morning greeting', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diary-'));
  const store = new BridgeStore(':memory:');
  store.execSchema(MEMORY_SCHEMA);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  store.db.prepare(
    'INSERT INTO raw_messages (event_uid, chat_key, scope, sender_uid, sender_name, role, text, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('e1', 'group:200000001', 'group:200000001', '1001', 'Alice', 'user', '今天天气真不错呀', Date.now());

  const sent = [];
  const plugin = createDiaryPlugin({ store });
  const ctx = {
    dataDir: root,
    getConfig: () => ({
      plugins: {
        diary: {
          dir: path.join(root, 'diary'),
          greeting: { enabled: true, time: '00:00', targetGroups: ['200000001'], messageTemplate: '早安！' },
        },
      },
    }),
    security: { allowed: () => true },
    backend: { prompt: async () => '今天大家聊了天气，很开心。' },
    transport: { sendText: async (target, text) => sent.push({ target, text }) },
  };

  const dRes = await plugin.writeDailyDiary(ctx);
  assert.equal(dRes.ok, true);
  assert.ok(fs.existsSync(path.join(root, 'diary', `${diaryDateKey()}.md`)));

  const g1 = await plugin.maybeSendGreeting(ctx);
  const g2 = await plugin.maybeSendGreeting(ctx);
  assert.equal(g1.sent, true);
  assert.equal(g2.sent, false); // idempotent on same day
  assert.equal(sent.length, 1);
});

test('M9 video-extract validates URLs, applies selective proxy, and sends video safely', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(extractSupportedVideoUrl('看看这个 https://www.bilibili.com/video/BV1xx411c7mD'), 'https://www.bilibili.com/video/BV1xx411c7mD');
  assert.equal(extractSupportedVideoUrl('内网 http://127.0.0.1:8080/a.mp4'), '');
  assert.equal(shouldProxyVideoDomain('www.youtube.com'), true);
  assert.equal(shouldProxyVideoDomain('www.bilibili.com'), false);

  const sent = [];
  const plugin = createVideoExtractPlugin({
    downloadFn: async (_url, outDir) => {
      const f = path.join(outDir, 'demo.mp4');
      fs.writeFileSync(f, Buffer.from('FAKE_MP4_DATA'));
      return f;
    },
  });

  await plugin.onInbound(
    { kind: 'group', targetId: '200000001', chatKey: 'group:200000001', isSelf: false, text: 'https://youtu.be/dQw4w9WgXcQ' },
    {
      getConfig: () => ({ proxy: { url: 'http://127.0.0.1:7890' }, plugins: { 'video-extract': { cooldownMs: 0 } } }),
      transport: { sendSegments: async (target, segs) => sent.push({ target, segs }) },
      logger: { warn: () => {} },
    },
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].segs[0].type, 'video');
});
