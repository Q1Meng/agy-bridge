import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyAcpBackend, isReadOnlyCommand } from '../src/backends/agy-acp/client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAcp = path.join(here, 'fake-acp.mjs');

test('isReadOnlyCommand rejects chaining, subshells, and unsafe pipe stages', () => {
  assert.equal(isReadOnlyCommand('ls -la /tmp'), true);
  assert.equal(isReadOnlyCommand('cat a.txt | grep foo'), true);
  assert.equal(isReadOnlyCommand('ls && rm -rf /tmp/x'), false);
  assert.equal(isReadOnlyCommand('cat a.txt | tee out.txt'), false);
  assert.equal(isReadOnlyCommand('find . -name "*.tmp" -delete'), false);
  assert.equal(isReadOnlyCommand('echo $(whoami)'), false);
});

test('AgyAcpBackend honors policySeed, isolates owner/sandbox, and protects active slots from reapIdle', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-acp-test-'));
  const geminiDir = path.join(root, 'gemini');
  await fs.mkdir(geminiDir, { recursive: true });

  const backend = new AgyAcpBackend({
    stateDir: path.join(root, 'slots'),
    getConfig: () => ({
      backend: {
        bin: fakeAcp,
        geminiDir,
        maxSlots: 2,
        idleTtlMs: 10_000,
        transcriptSubdir: '',
      },
    }),
  });

  t.after(async () => {
    await backend.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  // 1. policySeed keeps session stable even when dynamic systemPrompt changes
  const r1 = await backend.prompt({
    key: 'group:100',
    systemPrompt: 'static + dynamic=A',
    policySeed: 'stable-seed-1',
    text: 'hi',
    owner: false,
  });
  const r2 = await backend.prompt({
    key: 'group:100',
    systemPrompt: 'static + dynamic=B',
    policySeed: 'stable-seed-1',
    text: 'hello',
    owner: false,
  });
  const sid1 = JSON.parse(r1).reply.split(':').pop();
  const sid2 = JSON.parse(r2).reply.split(':').pop();
  assert.equal(sid1, sid2, 'sessionId must not rotate when policySeed is unchanged');

  // 2. Sandbox blocks tool calls, owner allows
  await assert.rejects(
    backend.prompt({ key: 'group:100', systemPrompt: 's', policySeed: 'stable-seed-1', text: '__TOOL__', owner: false }),
    /tool use blocked/,
  );
  const rOwner = await backend.prompt({
    key: 'group:100',
    systemPrompt: 's',
    policySeed: 'owner-seed',
    text: '__TOOL__',
    owner: true,
  });
  assert.match(JSON.parse(rOwner).reply, /^echo:owner:/);

  // 3. Transcript check with empty transcriptSubdir ("") works
  const ownerSlot = backend.stats().find((s) => s.slotKey.startsWith('owner:'));
  assert.ok(ownerSlot);

  // 4. reapIdle does not drop active/recent slots
  const reapedNow = await backend.reapIdle({ now: Date.now() });
  assert.equal(reapedNow.length, 0);

  // Reaps when idle exceeds TTL
  const reapedFuture = await backend.reapIdle({ now: Date.now() + 60_000 });
  assert.ok(reapedFuture.length >= 1);
});
