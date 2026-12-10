import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDrawPlugin } from '../src/plugins/draw/index.mjs';
import { ActionRegistry } from '../src/core/protocol.mjs';

const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const TINY_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');

test('draw plugin splits image/gif channels and enforces strict mutual exclusion', async (t) => {
  let releaseImage;
  const imageGate = new Promise((r) => { releaseImage = r; });
  const sentMessages = [];
  const sentSegments = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.output_format === 'gif') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: TINY_GIF.toString('base64') }] }));
      return;
    }
    await imageGate;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString('base64') }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const plugin = createDrawPlugin();
  const reg = new ActionRegistry();
  for (const a of plugin.actions) reg.register(a);

  const ctx = {
    getConfig: () => ({
      plugins: {
        draw: {
          enabled: true,
          cooldownMs: 0,
          denyGroups: ['200000002'],
          image: { enabled: true, provider: 'openai-http', baseUrl, apiKey: 'k-test', model: 'gpt-image-1' },
          gif: { enabled: true, provider: 'openai-http', baseUrl, apiKey: 'k-test', model: 'gif-maker' },
        },
      },
    }),
    transport: {
      sendText: async (target, text) => sentMessages.push({ target, text }),
      sendSegments: async (target, segs) => sentSegments.push({ target, segs }),
    },
    logger: { warn: () => {} },
  };

  // 1. Start static image draw (held open by imageGate)
  const imgSpec = reg.get('draw');
  const gifSpec = reg.get('draw_gif');
  const pImg = imgSpec.execute(
    { type: 'draw', prompt: 'a blue whale' },
    { chatKey: 'group:100', kind: 'group', targetId: '100', turnId: 't1' },
    ctx,
  );
  await new Promise((r) => setTimeout(r, 40));

  // 2. Concurrent draw_gif on same chat MUST be blocked by mutex
  const rGifBlocked = await gifSpec.execute(
    { type: 'draw_gif', prompt: 'a dancing cat' },
    { chatKey: 'group:100', kind: 'group', targetId: '100', turnId: 't2' },
    ctx,
  );
  assert.equal(rGifBlocked.ok, false);
  assert.equal(rGifBlocked.reason, 'mutex_conflict:image');
  assert.ok(sentMessages.some((m) => m.text.includes('正在画图')));

  // Finish static image
  releaseImage();
  const rImg = await pImg;
  assert.equal(rImg.ok, true);
  assert.equal(rImg.mode, 'image');

  // 3. Same-turn mutual exclusion: only first action in turn runs
  const turnId = 'same-turn-99';
  const rFirst = await gifSpec.execute(
    { type: 'draw_gif', prompt: 'blinking star' },
    { chatKey: 'group:100', kind: 'group', targetId: '100', turnId },
    ctx,
  );
  const rSecond = await imgSpec.execute(
    { type: 'draw', prompt: 'sunny sky' },
    { chatKey: 'group:100', kind: 'group', targetId: '100', turnId },
    ctx,
  );
  assert.equal(rFirst.ok, true);
  assert.equal(rFirst.mode, 'gif');
  assert.equal(rSecond.ok, false);
  assert.equal(rSecond.reason, 'same_turn_mutex');

  // 4. denyGroups blocks draw
  const rDenied = await imgSpec.execute(
    { type: 'draw', prompt: 'blocked' },
    { chatKey: 'group:200000002', kind: 'group', targetId: '200000002', turnId: 't-deny' },
    ctx,
  );
  assert.equal(rDenied.ok, false);
  assert.equal(rDenied.reason, 'group_denied');
});
