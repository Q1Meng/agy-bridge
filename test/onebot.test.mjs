import test from 'node:test';
import assert from 'node:assert/strict';
import { OneBotTransport } from '../src/transports/onebot/client.mjs';
import { createFakeOneBot } from './fake-onebot.mjs';

test('OneBotTransport detects retcode=110 and group_decrease kick_me/leave', async (t) => {
  const ob = await createFakeOneBot();
  const kicked = [];
  const transport = new OneBotTransport({
    getConfig: () => ({
      onebot: {
        wsUrl: ob.wsUrl,
        httpUrl: ob.httpUrl,
        wsToken: 'test-ws',
        accessToken: 'test-http',
        sendDelayMs: 0,
      },
    }),
    onGroupKicked: (gid, reason) => kicked.push({ gid, reason }),
  });

  t.after(async () => {
    await transport.stop();
    await ob.close();
  });

  await transport.start();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(transport.connected, true);
  assert.equal(transport.selfUserId, '999000');
  assert.equal(ob.wsUpgradeUrls.some((u) => u.includes('access_token=test-ws')), true);

  // 1. Real-time group_decrease kick_me triggers kick callback
  ob.pushEvent({ post_type: 'notice', notice_type: 'group_decrease', sub_type: 'kick_me', group_id: 200000002, user_id: 999000, self_id: 999000 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(kicked.some((k) => k.gid === '200000002'), true);

  // 2. Structured retcode=110 on send_group_msg triggers kick callback even with empty wording
  ob.setGroupFailure(110, '');
  await assert.rejects(
    transport.sendText({ kind: 'group', id: '888777' }, 'hello'),
    /retcode=110/,
  );
  assert.equal(kicked.some((k) => k.gid === '888777'), true);
});
