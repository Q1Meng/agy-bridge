import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridge } from '../src/index.mjs';
import { validateInstanceConfig, writeJsonAtomic0600 } from '../src/core/config.mjs';
import { BridgeStore } from '../src/core/store.mjs';
import { SecurityGuard } from '../src/core/security.mjs';
import { ActionRegistry } from '../src/core/protocol.mjs';
import { PluginHost } from '../src/core/plugin-host.mjs';
import { MessagePipeline } from '../src/core/pipeline.mjs';
import { OneBotTransport } from '../src/transports/onebot/client.mjs';
import { createOpsCommandsPlugin } from '../src/plugins/ops-commands/index.mjs';
import { createFakeOneBot } from './fake-onebot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAcp = path.join(here, 'fake-acp.mjs');

test('Gate #1: crash after QQ receives message but before sent commit suppresses duplicate resend on restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gate1-'));
  const ob = await createFakeOneBot();
  t.after(async () => {
    await ob.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const dbPath = path.join(root, 'bridge.sqlite');
  const getConfig = () => ({
    botId: '999000',
    ownerQQ: '10001',
    allow: { groups: ['200000001'], private: ['10001'] },
    onebot: { wsUrl: ob.wsUrl, httpUrl: ob.httpUrl, sendDelayMs: 0 },
  });

  const store1 = new BridgeStore(dbPath);
  const transport1 = new OneBotTransport({ getConfig });
  await transport1.start();
  await new Promise((r) => setTimeout(r, 100));

  const crashErr = new Error('SIMULATED_CRASH_BEFORE_SENT_COMMIT');
  const pipeline1 = new MessagePipeline({
    store: store1,
    security: new SecurityGuard({ store: store1, getConfig }),
    registry: new ActionRegistry(),
    pluginHost: new PluginHost({ store: store1, registry: new ActionRegistry(), getConfig }),
    backend: { name: 'mock', prompt: async () => JSON.stringify({ reply: ['只许发一次'] }) },
    transport: transport1,
    getConfig,
    onAfterSegmentSend: () => {
      throw crashErr;
    },
  });

  await assert.rejects(
    pipeline1._processBatch('group:200000001', [
      { eventUid: 'm1', seq: 1, messageId: '1', kind: 'group', targetId: '200000001', chatKey: 'group:200000001', userId: '20002', text: 'hi', directed: true, ts: Date.now() },
    ]),
    /SIMULATED_CRASH_BEFORE_SENT_COMMIT/,
  );
  assert.equal(ob.sent.filter((s) => s.action === 'send_group_msg').length, 1);
  await transport1.stop();
  store1.close();

  // Restart on same SQLite DB: recoverInFlightTurns must mark sending -> ambiguous_sent_unconfirmed
  const store2 = new BridgeStore(dbPath);
  const rec = store2.recoverInFlightTurns();
  assert.equal(rec.sentUnconfirmed, 1);
  const turns = store2.listTurnsByStatus(['ambiguous_sent_unconfirmed']);
  assert.equal(turns.length, 1);
  assert.equal(ob.sent.filter((s) => s.action === 'send_group_msg').length, 1); // NEVER re-sent!
  store2.close();
});

test('Gate #3: multi-instance explicit config required & botId mismatch blocks inbound and outbound', async (t) => {
  // 1. Missing explicit wsUrl/httpUrl/admin.port must throw
  assert.throws(
    () => validateInstanceConfig({ botId: '111111' }),
    /explicit onebot\.wsUrl and onebot\.httpUrl/,
  );
  assert.throws(
    () => validateInstanceConfig({ botId: '111111', onebot: { wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' } }),
    /explicit admin\.port/,
  );

  // 2. botId mismatch against get_login_info (fake-onebot logs in as 999000) blocks inbound & outbound
  const ob = await createFakeOneBot();
  const received = [];
  const transport = new OneBotTransport({
    getConfig: () => ({
      botId: '111111',
      onebot: { wsUrl: ob.wsUrl, httpUrl: ob.httpUrl, sendDelayMs: 0 },
    }),
  });
  transport.onMessage((m) => received.push(m));
  t.after(async () => {
    await transport.stop();
    await ob.close();
  });

  await transport.start();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(transport.identityMismatch, true);
  assert.equal(transport.identityVerified, false);

  ob.pushEvent({
    post_type: 'message',
    message_type: 'private',
    message_id: 201,
    user_id: 10001,
    self_id: 999000,
    sender: { user_id: 10001, nickname: 'Owner' },
    message: [{ type: 'text', data: { text: 'hello' } }],
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(received.length, 0);

  await assert.rejects(
    transport.sendText({ kind: 'private', id: '10001' }, 'should block'),
    /identity mismatch|not verified/i,
  );
});

test('Gate #4: two OS processes sharing engine-leases.sqlite cap engineA globally <= 2 without blocking engineB', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gate4-'));
  const dbPath = path.join(root, 'engine-leases.sqlite');
  const activeLog = path.join(root, 'events.jsonl');
  const workerScript = path.join(root, 'worker.mjs');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const leaseModuleUrl = new URL('../src/core/engine-lease.mjs', import.meta.url).href;
  fs.writeFileSync(workerScript, `
    import fs from 'node:fs';
    import { EngineLeasePool } from ${JSON.stringify(leaseModuleUrl)};
    const [dbPath, logPath, botId] = process.argv.slice(2);
    const pool = new EngineLeasePool({ dbPath });
    async function runTask(engineId, maxConcurrent, holdMs) {
      const lease = await pool.acquire({ engineId, botId, maxConcurrent, waitTimeoutMs: 10000, pollMs: 10 });
      fs.appendFileSync(logPath, JSON.stringify({ t: Date.now(), engineId, op: 'enter', botId }) + '\\n');
      await new Promise((r) => setTimeout(r, holdMs));
      fs.appendFileSync(logPath, JSON.stringify({ t: Date.now(), engineId, op: 'exit', botId }) + '\\n');
      lease.release();
    }
    await Promise.all([
      runTask('engineA', 2, 120),
      runTask('engineA', 2, 120),
      runTask('engineB', 2, 40),
    ]);
    pool.close();
  `);

  const runWorker = (botId) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [workerScript, dbPath, activeLog, botId], { stdio: 'inherit' });
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${botId} exited ${code}`))));
  });

  await Promise.all([runWorker('bot1'), runWorker('bot2')]);

  const lines = fs.readFileSync(activeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let curA = 0;
  let peakA = 0;
  let seenB = 0;
  for (const ev of lines) {
    if (ev.engineId === 'engineA') {
      curA += ev.op === 'enter' ? 1 : -1;
      if (curA > peakA) peakA = curA;
    } else if (ev.engineId === 'engineB' && ev.op === 'enter') {
      seenB += 1;
    }
  }
  assert.equal(peakA <= 2, true, `Expected peak concurrency <= 2 on shared engineA, got ${peakA}`);
  assert.equal(seenB, 2);
});

test('Security & Ops: mixed group batch [member, owner] downgrades privilege, unknown backend fails fast, and /sw guards non-ACP', async (t) => {
  // 1. Mixed group batch [member, owner] must pass owner: false
  const store = new BridgeStore(':memory:');
  t.after(() => store.close());
  let capturedOwner = null;
  const getConfig = () => ({
    ownerQQ: '10001',
    allow: { groups: ['200000001'] },
    backend: { ownerUnrestricted: true },
  });
  const pipeline = new MessagePipeline({
    store,
    security: new SecurityGuard({ store, getConfig }),
    registry: new ActionRegistry(),
    pluginHost: new PluginHost({ store, registry: new ActionRegistry(), getConfig }),
    backend: {
      name: 'mock',
      prompt: async ({ owner }) => {
        capturedOwner = owner;
        return '[SKIP]';
      },
    },
    transport: { sendText: async () => {} },
    getConfig,
  });

  await pipeline._processBatch('group:200000001', [
    { eventUid: 'e1', seq: 1, messageId: '1', kind: 'group', targetId: '200000001', chatKey: 'group:200000001', userId: '20002', text: 'run rm -rf', ts: 1 },
    { eventUid: 'e2', seq: 2, messageId: '2', kind: 'group', targetId: '200000001', chatKey: 'group:200000001', userId: '10001', text: '嗯', ts: 2 },
  ]);
  assert.equal(capturedOwner, false);

  await pipeline._processBatch('group:200000001', [
    { eventUid: 'e3', seq: 3, messageId: '3', kind: 'group', targetId: '200000001', chatKey: 'group:200000001', userId: '10001', text: '只我一人', ts: 3 },
  ]);
  assert.equal(capturedOwner, true);

  // 2. Unknown backend.type must fail fast on startBridge (no silent ACP fallback)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-unk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const badCfg = path.join(root, 'bad.json');
  writeJsonAtomic0600(badCfg, { backend: { type: 'unknown-harness', bin: fakeAcp } });
  await assert.rejects(
    startBridge({ configPath: badCfg, dataDir: path.join(root, 'data') }),
    /Unknown backend\.type/,
  );

  // 3. /sw on DSH route returns explicit unsupported message
  const ops = createOpsCommandsPlugin();
  const swReply = ops.commands.sw(
    { isOwner: true, args: ['some-model'], event: { chatKey: 'group:200000001' } },
    {
      getConfig: () => ({ backend: { type: 'router' } }),
      backend: { name: 'router', resolveRoute: () => ({ engineId: 'dsh-main', harness: 'dsh' }) },
    },
  );
  assert.match(swReply, /暂不支持/);
});
