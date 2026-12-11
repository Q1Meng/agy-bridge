import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseOneBotSegments } from '../src/transports/onebot/format.mjs';
import {
  countGifFrames,
  describeImageFailures,
  extractAnimatedStoryboard,
  isAnimatedWebp,
  materializeInboundImage,
  sniffImageMime,
} from '../src/core/inbound-image.mjs';
import { MessagePipeline } from '../src/core/pipeline.mjs';
import { ActionRegistry } from '../src/core/protocol.mjs';
import { PluginHost } from '../src/core/plugin-host.mjs';
import { BridgeStore } from '../src/core/store.mjs';
import { SecurityGuard } from '../src/core/security.mjs';
import { createChatRhythmPlugin } from '../src/plugins/chat-rhythm/index.mjs';
import { AgyAcpBackend } from '../src/backends/agy-acp/client.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
  'base64',
);
const TINY_GIF_1F = Buffer.from('R0lGODlhAQABAPAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
// Valid 2-frame 2x2 GIF89a
const TINY_GIF_2F = Buffer.from(
  'R0lGODlhAgACAPAAAP8AAP///yH5BAAAAAAALAAAAAACAAIAAAIChFEAOw==',
  'base64',
);
// Build a real 2-frame GIF89a buffer (two 0x2C image descriptors)
function makeTwoFrameGif() {
  const header = Buffer.from('GIF89a\x02\x00\x02\x00\x80\x00\x00\xff\x00\x00\x00\x00\xff', 'latin1');
  const gce1 = Buffer.from('\x21\xf9\x04\x00\x05\x00\x00\x00', 'latin1');
  const img1 = Buffer.from('\x2c\x00\x00\x00\x00\x02\x00\x02\x00\x00\x02\x02\x84\x51\x00', 'latin1');
  const gce2 = Buffer.from('\x21\xf9\x04\x00\x05\x00\x00\x00', 'latin1');
  const img2 = Buffer.from('\x2c\x00\x00\x00\x00\x02\x00\x02\x00\x00\x02\x02\x8c\x51\x00', 'latin1');
  const trailer = Buffer.from('\x3b', 'latin1');
  return Buffer.concat([header, gce1, img1, gce2, img2, trailer]);
}

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('parseOneBotSegments handles image sub_type, mface stickers, and CQ-code strings', () => {
  const parsedArr = parseOneBotSegments([
    { type: 'at', data: { qq: '100000001' } },
    { type: 'image', data: { url: 'https://93.184.216.34/a.jpg', file: 'a.jpg', sub_type: 1, summary: '[动画表情]' } },
    { type: 'mface', data: { url: 'https://93.184.216.34/b.png', emoji_id: 'e123', emoji_package_id: 'p456', summary: '[兔兔]' } },
  ], '100000001');

  assert.equal(parsedArr.mentionedSelf, true);
  assert.equal(parsedArr.images.length, 2);
  assert.equal(parsedArr.images[0].subType, '1');
  assert.equal(parsedArr.images[1].kind, 'sticker');
  assert.equal(parsedArr.images[1].emojiId, 'e123');

  const parsedCq = parseOneBotSegments('[CQ:at,qq=100000001] 看看图 [CQ:image,file=test.png,url=https://93.184.216.34/c.png,sub_type=0]', '100000001');
  assert.equal(parsedCq.mentionedSelf, true);
  assert.equal(parsedCq.text, '看看图');
  assert.equal(parsedCq.images.length, 1);
  assert.equal(parsedCq.images[0].file, 'test.png');
  assert.equal(parsedCq.images[0].subType, '0');
});

test('sniffImageMime, countGifFrames, and isAnimatedWebp detect formats by magic bytes', () => {
  assert.equal(sniffImageMime(TINY_PNG), 'image/png');
  assert.equal(sniffImageMime(TINY_GIF_1F), 'image/gif');
  assert.equal(countGifFrames(TINY_GIF_1F), 1);
  assert.equal(countGifFrames(makeTwoFrameGif()), 2);

  const animWebp = Buffer.concat([
    Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00', 'latin1'),
    Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  ]);
  assert.equal(sniffImageMime(animWebp), 'image/webp');
  assert.equal(isAnimatedWebp(animWebp), true);
  assert.equal(TINY_GIF_2F.length > 0, true);
});

test('extractAnimatedStoryboard renders multi-frame GIF into PNG when ffmpeg is available', async (t) => {
  if (!hasFfmpeg()) {
    t.skip('ffmpeg not installed in this environment');
    return;
  }
  const gif2 = makeTwoFrameGif();
  const res = await extractAnimatedStoryboard(gif2, 'gif', { ffmpegBin: 'ffmpeg', maxFrames: 4 });
  assert.equal(res.ok, true);
  assert.equal(res.mimeType, 'image/png');
  assert.equal(sniffImageMime(res.buffer), 'image/png');
  assert.equal(res.frameCount, 2);
});

test('materializeInboundImage falls back to get_image, validates magic bytes, and formats failures', async () => {
  let getImageCalls = 0;
  const out = await materializeInboundImage(
    { kind: 'image', url: '', file: 'cached-file.png', subType: '0' },
    {
      getImage: async (f) => {
        getImageCalls += 1;
        assert.equal(f, 'cached-file.png');
        return { url: 'https://93.184.216.34/cached.png' };
      },
      fetchImpl: async () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/jpeg' } }),
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    },
  );
  assert.equal(getImageCalls, 1);
  assert.equal(out.ok, true);
  assert.equal(out.image.mimeType, 'image/png'); // magic bytes override wrong content-type

  const fail = await materializeInboundImage({ kind: 'image', url: '', file: '', subType: '1' });
  assert.equal(fail.ok, false);
  assert.equal(fail.reason, 'no_url');
  assert.match(describeImageFailures([fail]), /动画表情没打开/);
});

test('MessagePipeline pairs pre-sent image, follow-up image after @bot, and reply image via getMsg', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pipe-img-'));
  const store = new BridgeStore(path.join(dir, 'bridge.sqlite'));
  const cfg = {
    botId: '100000001',
    ownerQQ: '100000002',
    allow: { groups: ['200000001'], private: ['100000002'] },
    plugins: { 'chat-rhythm': { batchWindowMs: 0, proactiveEnabled: false, followUpImageWindowMs: 25_000 } },
  };
  const prompts = [];
  const sent = [];

  try {
  const registry = new ActionRegistry();
  const pluginHost = new PluginHost({ store, registry, getConfig: () => cfg });
  pluginHost.register(createChatRhythmPlugin());
  await pluginHost.boot({ store, registry, pluginHost, getConfig: () => cfg });

  const pipeline = new MessagePipeline({
    store,
    security: new SecurityGuard({ store, getConfig: () => cfg }),
    registry,
    pluginHost,
    backend: {
      name: 'fake',
      async prompt(args) {
        prompts.push(args);
        return JSON.stringify({ reply: ['看见图啦'], actions: [] });
      },
    },
    transport: {
      async sendText(target, text) {
        sent.push({ target, text });
        return [{ message_id: 's1' }];
      },
      async getMsg(id) {
        if (String(id) === 'm-old') {
          return {
            messageId: 'm-old',
            userId: '20002',
            senderName: '群友B',
            text: '原图在这里',
            images: [{ kind: 'image', mimeType: 'image/png', data: TINY_PNG.toString('base64'), summary: '[图片]' }],
          };
        }
        return null;
      },
    },
    getConfig: () => cfg,
  });

  // Case 1: User sends undirected image first, then bare @bot -> image is paired and consumed
  await pipeline.handleMessage({
    eventUid: 'e1',
    seq: 1,
    messageId: 'm1',
    kind: 'group',
    targetId: '200000001',
    chatKey: 'group:200000001',
    userId: '20001',
    senderName: '群友A',
    ts: Date.now(),
    text: '',
    directed: false,
    images: [{ kind: 'image', mimeType: 'image/png', data: TINY_PNG.toString('base64'), summary: '[动画表情]' }],
    isSelf: false,
  });
  assert.equal(prompts.length, 0);

  await pipeline.handleMessage({
    eventUid: 'e2',
    seq: 2,
    messageId: 'm2',
    kind: 'group',
    targetId: '200000001',
    chatKey: 'group:200000001',
    userId: '20001',
    senderName: '群友A',
    ts: Date.now(),
    text: '',
    directed: true,
    images: [],
    isSelf: false,
  });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].images.length, 1);
  assert.match(prompts[0].text, /本轮已附带 1 张图片\/动图/);

  // Next unrelated @bot turn must NOT re-attach already consumed m1 image
  await pipeline.handleMessage({
    eventUid: 'e3',
    seq: 3,
    messageId: 'm3',
    kind: 'group',
    targetId: '200000001',
    chatKey: 'group:200000001',
    userId: '20001',
    senderName: '群友A',
    ts: Date.now(),
    text: '在干嘛',
    directed: true,
    images: [],
    isSelf: false,
  });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].images.length, 0);

  // Case 2: @bot text followed by standalone image without @bot -> followUpImage wakes bot
  await pipeline.handleMessage({
    eventUid: 'e4',
    seq: 4,
    messageId: 'm4',
    kind: 'group',
    targetId: '200000001',
    chatKey: 'group:200000001',
    userId: '20001',
    senderName: '群友A',
    ts: Date.now(),
    text: '',
    directed: false,
    images: [{ kind: 'image', mimeType: 'image/png', data: TINY_PNG.toString('base64'), summary: '[图片]' }],
    isSelf: false,
  });
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2].images.length, 1);

  // Case 3: Reply message (`replyToId`) fetches replied image via transport.getMsg
  await pipeline.handleMessage({
    eventUid: 'e5',
    seq: 5,
    messageId: 'm5',
    kind: 'group',
    targetId: '200000001',
    chatKey: 'group:200000001',
    userId: '20003',
    senderName: '群友C',
    ts: Date.now(),
    text: '你看这张',
    directed: true,
    replyToId: 'm-old',
    images: [],
    isSelf: false,
  });
  assert.equal(prompts.length, 4);
  assert.equal(prompts[3].images.length, 1);
  assert.match(prompts[3].text, /引用消息中来自 群友B/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgyAcpBackend skips invalid/oversized images instead of crashing the turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-img-skip-'));
  const warnings = [];
  try {
    const fakeAcp = path.join(dir, 'fake-acp.mjs');
    fs.writeFileSync(fakeAcp, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n');
        else if (m.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1' } }) + '\\n');
        else if (m.method === 'session/set_config_option') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
        else if (m.method === 'session/prompt') {
          const imgCount = (m.params?.prompt || []).filter((b) => b.type === 'image').length;
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'imgs=' + imgCount } } } }) + '\\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) + '\\n');
        }
      });
    `);
    const backend = new AgyAcpBackend({
      stateDir: dir,
      getConfig: () => ({ backend: { bin: fakeAcp, geminiDir: dir, model: 'm1', thoughtLevel: 'low' }, proxy: { url: '' } }),
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    });
    const out = await backend.prompt({
      key: 'group:200000001',
      systemPrompt: 'sys',
      text: 'hi',
      images: [
        { mimeType: 'image/png', data: TINY_PNG.toString('base64') },
        { mimeType: 'application/pdf', data: 'AAAA', label: 'bad.pdf' },
      ],
    });
    assert.equal(out, 'imgs=1');
    assert.equal(warnings.some((w) => w.includes('not attached') && w.includes('bad.pdf')), true);
    await backend.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
