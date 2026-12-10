import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { synthesizeToFile } from '../src/plugins/voice-tts/index.mjs';
import { TtsProviderRegistry } from '../src/plugins/voice-tts/providers.mjs';

function makeWav(ms = 300) {
  const sr = 24000;
  const n = Math.floor((sr * ms) / 1000);
  const dataLen = n * 2;
  const b = Buffer.alloc(44 + dataLen);
  b.write('RIFF', 0); b.writeUInt32LE(36 + dataLen, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(dataLen, 40);
  return b;
}

test('TtsProviderRegistry supports 8 mainstream providers and handles OpenAI cache/errors cleanly', async (t) => {
  const reg = new TtsProviderRegistry();
  for (const name of ['openai', 'edge', 'azure', 'elevenlabs', 'fish', 'minimax', 'volcengine', 'voxd']) {
    assert.equal(reg.has(name), true, `Missing provider ${name}`);
  }

  let hits = 0;
  const seenUrls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    seenUrls.push(req.url);
    hits += 1;

    if (req.headers.authorization === 'Bearer bad-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
      return;
    }

    if (req.url === '/v1/t2a_v2') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { audio: Buffer.from('FAKE_MP3_DATA_123456').toString('hex') }, extra_info: { audio_length: 450 } }));
      return;
    }

    if (req.url === '/api/v1/tts') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: Buffer.from('FAKE_VOLC_MP3_123456').toString('base64'), addition: { duration: 520 } }));
      return;
    }

    const body = raw.startsWith('{') ? JSON.parse(raw) : {};
    if (body.response_format === 'mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(Buffer.from('ID3_FAKE_MP3_PAYLOAD_123456'));
      return;
    }
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(makeWav(300));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tts-'));
  t.after(() => {
    server.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;

  // 1. OpenAI with /v1 dedup + case-insensitive provider + wav duration calculation
  const r1 = await synthesizeToFile({
    text: '你好世界',
    provider: 'OpenAI',
    baseUrl: `${base}/v1/`,
    apiKey: 'good-key',
    voice: 'alloy',
    outDir,
  });
  assert.equal(r1.durationMs, 300);
  assert.equal(r1.cached, false);
  assert.equal(seenUrls[0], '/v1/audio/speech');

  // 2. Same params hit cache
  const r2 = await synthesizeToFile({
    text: '你好世界',
    provider: 'openai',
    baseUrl: base,
    apiKey: 'good-key',
    voice: 'alloy',
    outDir,
  });
  assert.equal(r2.cached, true);
  assert.equal(hits, 1);

  // 3. Different voice or mp3 format generates distinct cache file
  const r3 = await synthesizeToFile({
    text: '你好世界',
    provider: 'openai',
    baseUrl: base,
    apiKey: 'good-key',
    voice: 'nova',
    responseFormat: 'mp3',
    outDir,
  });
  assert.equal(r3.format, 'mp3');
  assert.ok(r3.path.endsWith('.mp3'));
  assert.equal(hits, 2);

  // 4. Readable OpenAI error
  await assert.rejects(
    synthesizeToFile({ text: '错误测试', provider: 'openai', baseUrl: base, apiKey: 'bad-key', outDir }),
    /Incorrect API key provided/,
  );

  // 5. Missing openai baseUrl does NOT fall back to 8765
  await assert.rejects(
    synthesizeToFile({ text: '无端点', provider: 'openai', baseUrl: '', outDir }),
    /endpoint missing/i,
  );

  // 6. MiniMax & Volcengine protocols
  const mm = await synthesizeToFile({ text: '测试', provider: 'minimax', baseUrl: base, apiKey: 'good-key', responseFormat: 'mp3', outDir });
  assert.equal(mm.durationMs, 450);

  const vc = await synthesizeToFile({ text: '测试', provider: 'volcengine', baseUrl: base, apiKey: 'good-key', responseFormat: 'mp3', outDir });
  assert.equal(vc.durationMs, 520);
});
