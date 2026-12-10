import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeStore } from '../src/core/store.mjs';
import { DshAmbiguousTurnError, DshBackend } from '../src/backends/dsh/client.mjs';
import { DshAuthError } from '../src/backends/dsh/rpc.mjs';
import { createFakeDsh } from './fake-dsh.mjs';

test('DshBackend runs decision mode turn, ignores assistant/chunk, and denies approvals fail-closed', async (t) => {
  const store = new BridgeStore(':memory:');
  const dsh = await createFakeDsh({ emitApprovalOnPrompt: true });
  t.after(async () => {
    await dsh.close();
    store.close();
  });

  const backend = new DshBackend({
    store,
    getConfig: () => ({
      backend: {
        dsh: {
          baseUrl: dsh.baseUrl,
          authToken: 'dsh-test-token',
          mode: 'decision',
          preset: 'qq-chat-clean',
          model: 'deepseek-v4.1-flash',
          timeoutMs: 5000,
        },
      },
    }),
  });

  const out = await backend.prompt({
    key: 'group:200000001',
    systemPrompt: 'persona',
    text: '你好呀',
    turnId: 'turn_test_1',
  });

  assert.match(out, /DSH回复:你好呀/);
  assert.equal(out.includes('CHUNK_SHOULD_BE_IGNORED'), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(dsh.approvals.length, 1);
  assert.deepEqual(dsh.approvals[0].outcome, { approved: false, decision: 'deny' });
});

test('Gate #2: DshBackend rejects stale turn/end on reconnect snapshot and quarantines session', async (t) => {
  const store = new BridgeStore(':memory:');
  const dsh = await createFakeDsh({
    dropMuxOnFirstPrompt: true,
    staleSnapshotOnReconnect: true,
  });
  t.after(async () => {
    await dsh.close();
    store.close();
  });

  const backend = new DshBackend({
    store,
    getConfig: () => ({
      backend: {
        dsh: {
          baseUrl: dsh.baseUrl,
          authToken: 'dsh-test-token',
          mode: 'decision',
          timeoutMs: 2200,
        },
      },
    }),
  });

  // Pre-seed a stale completed turn in ses_2 (created on first prompt)
  dsh.seedHistory('ses_2', [
    { type: 'turn/start', data: { turn: 'stale_turn_0', requestId: 'old_req_0' } },
    { type: 'assistant/message', data: { turn: 'stale_turn_0', message: { content: [{ type: 'text', text: '{"reply":["旧回复绝不能发出"]}' }] } } },
    { type: 'turn/end', data: { turn: 'stale_turn_0', requestId: 'old_req_0', reason: 'completed' } },
  ]);

  await assert.rejects(
    backend.prompt({
      key: 'group:200000001',
      systemPrompt: 'persona',
      text: '新消息',
      turnId: 'turn_new_1',
    }),
    (err) => err instanceof DshAmbiguousTurnError && err.ambiguous === true,
  );

  // Must have quarantined session, bumped session_gen, and called cancel/archive
  const sesRow = backend.sessions.get('group:200000001');
  assert.equal(sesRow.quarantined, 1);
  assert.equal(sesRow.session_gen, 2);
  assert.ok(dsh.cancelled.length >= 1);
  assert.ok(dsh.archived.length >= 1);
});

test('DshBackend recovers current turn from reconnect snapshot when requestId matches', async (t) => {
  const store = new BridgeStore(':memory:');
  const dsh = await createFakeDsh({
    dropMuxOnFirstPrompt: true,
    staleSnapshotOnReconnect: false,
  });
  t.after(async () => {
    await dsh.close();
    store.close();
  });

  const backend = new DshBackend({
    store,
    getConfig: () => ({
      backend: {
        dsh: {
          baseUrl: dsh.baseUrl,
          authToken: 'dsh-test-token',
          mode: 'decision',
          timeoutMs: 4000,
        },
      },
    }),
  });

  const out = await backend.prompt({
    key: 'group:1001',
    systemPrompt: 'persona',
    text: '断线重连测试',
    turnId: 'turn_rec_1',
  });
  assert.match(out, /重连恢复成功/);
});

test('DshBackend rejects bad authToken with DshAuthError and blocks non-loopback by default', async (t) => {
  const store = new BridgeStore(':memory:');
  const dsh = await createFakeDsh({ validToken: 'real-tok' });
  t.after(async () => {
    await dsh.close();
    store.close();
  });

  const badAuth = new DshBackend({
    store,
    getConfig: () => ({
      backend: { dsh: { baseUrl: dsh.baseUrl, authToken: 'wrong-tok', mode: 'decision' } },
    }),
  });
  await assert.rejects(
    badAuth.prompt({ key: 'dm:1', systemPrompt: 'p', text: 'hi' }),
    (err) => err instanceof DshAuthError,
  );

  const remoteBlocked = new DshBackend({
    store,
    getConfig: () => ({
      backend: { dsh: { baseUrl: 'http://192.168.1.50:8080', allowRemote: false, authToken: 'real-tok' } },
    }),
  });
  await assert.rejects(
    remoteBlocked.prompt({ key: 'dm:1', systemPrompt: 'p', text: 'hi' }),
    (err) => err instanceof DshAuthError && /non-loopback/i.test(err.message),
  );
});
