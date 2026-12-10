import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridge } from '../src/index.mjs';
import { writeJsonAtomic0600 } from '../src/core/config.mjs';
import { createFakeOneBot } from './fake-onebot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAcp = path.join(here, 'fake-acp.mjs');

test('End-to-end bridge pipeline: inbound OneBot -> ACP -> protocol -> outbound + Admin API', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-e2e-'));
  const dataDir = path.join(root, 'data');
  const configPath = path.join(root, 'config.json');
  const ob = await createFakeOneBot();

  writeJsonAtomic0600(configPath, {
    ownerQQ: '10001',
    botNickname: 'AGYTest',
    onebot: { wsUrl: ob.wsUrl, httpUrl: ob.httpUrl, sendDelayMs: 0 },
    admin: { host: '127.0.0.1', port: 0, token: 'admin-secret-tok' },
    allow: { groups: ['200000001'], private: ['10001'] },
    backend: { bin: fakeAcp, geminiDir: path.join(root, 'gemini'), maxSlots: 2 },
    plugins: {
      'chat-rhythm': { enabled: true, batchWindowMs: 20 },
      memory: { enabled: true },
      'ops-commands': { enabled: true },
    },
  });

  const app = await startBridge({ configPath, dataDir });
  t.after(async () => {
    await app.stop();
    await ob.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  await new Promise((r) => setTimeout(r, 120));

  // 1. Admin API auth & kicked-groups unblock (no double JSON.parse bug)
  const baseUrl = `http://127.0.0.1:${app.addr.port}`;
  const unauth = await fetch(`${baseUrl}/api/status`);
  assert.equal(unauth.status, 401);

  const stRes = await fetch(`${baseUrl}/api/status`, {
    headers: { 'x-console-token': 'admin-secret-tok' },
  });
  assert.equal(stRes.status, 200);
  const stJson = await stRes.json();
  assert.equal(stJson.ok, true);
  assert.equal(stJson.backend, 'agy-acp');

  const unblockRes = await fetch(`${baseUrl}/api/kicked-groups/unblock`, {
    method: 'POST',
    headers: { 'x-console-token': 'admin-secret-tok', 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: '999999999' }),
  });
  assert.equal(unblockRes.status, 200);
  assert.deepEqual(await unblockRes.json(), { ok: true, removed: false });

  // 2. Owner slash command /status
  ob.pushEvent({
    post_type: 'message',
    message_type: 'private',
    message_id: 101,
    user_id: 10001,
    self_id: 999000,
    sender: { user_id: 10001, nickname: 'Owner' },
    message: [{ type: 'text', data: { text: '/status' } }],
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(ob.sent.some((m) => m.action === 'send_private_msg' && JSON.stringify(m.body).includes('agy-acp')));

  // 3. Group @mention message -> ACP with trailing prose -> salvaged cleanly
  ob.pushEvent({
    post_type: 'message',
    message_type: 'group',
    message_id: 102,
    group_id: 200000001,
    user_id: 20002,
    self_id: 999000,
    sender: { user_id: 20002, nickname: 'Member' },
    message: [{ type: 'at', data: { qq: '999000' } }, { type: 'text', data: { text: ' __TRAILING__' } }],
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(ob.sent.some((m) => m.action === 'send_group_msg' && JSON.stringify(m.body).includes('收到啦')));
});
