import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateFromDsh } from '../scripts/migrate-from-dsh.mjs';

test('migrateFromDsh migrates legacy DSH state idempotently without modifying sourceDir', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mig-'));
  const src = path.join(root, 'old-dsh');
  const dstData = path.join(root, 'new-data');
  const dstCfg = path.join(root, 'new-config.json');

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(src, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(src, 'state'), { recursive: true });
  fs.mkdirSync(path.join(src, 'surfcore-data', 'state'), { recursive: true });
  fs.mkdirSync(path.join(src, 'surfcore', 'backups'), { recursive: true });

  fs.writeFileSync(path.join(src, 'roles', '小鲸鱼.md'), '# 小鲸鱼\n性格温柔');
  fs.writeFileSync(path.join(src, 'state', 'current-role.json'), JSON.stringify({ role: '小鲸鱼' }));
  fs.writeFileSync(path.join(src, 'config.json'), JSON.stringify({
    ownerQQ: '123456',
    consolePort: 3100,
    consoleToken: 'tok_console_test',
    snowluma: { wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000', accessToken: 'tok_http_test' },
    allow: { groups: ['200000001'] },
    dsh: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
  }));
  fs.writeFileSync(path.join(src, 'surfcore-data', 'config.json'), JSON.stringify({
    agy: { directModel: 'gemini-4-neon-medium', directThought: 'high' },
  }));
  fs.writeFileSync(path.join(src, 'state', 'kicked-groups.json'), JSON.stringify({
    version: 1,
    groups: { '200000002': { at: 1700000000000, reason: 'retcode=110' } },
  }));
  fs.writeFileSync(path.join(src, 'state', 'affinity.json'), JSON.stringify({
    scores: { '123456': 88 },
  }));
  fs.writeFileSync(path.join(src, 'surfcore-data', 'state', 'slang.json'), JSON.stringify({
    items: [{ term: '翻页', meaning: '换话题', status: 'confirmed' }],
  }));
  fs.writeFileSync(path.join(src, 'state', 'social-v2.json'), JSON.stringify({
    conversations: { 'group:200000001': { lastReadThroughSeq: 42, wakeConfig: { wakeCount: 5 } } },
  }));
  fs.writeFileSync(path.join(src, 'surfcore', 'backups', 'memory-card-2026-12-10.json'), JSON.stringify({
    items: [
      { scope: 'group:200000001', text: '群友小明喜欢玩游戏' },
      { scope: 'group:200000001', text: '密钥在 /home/ubuntu/.dsh/config.json' }, // must be filtered out
    ],
  }));

  const r1 = migrateFromDsh({ sourceDir: src, targetDataDir: dstData, targetConfigPath: dstCfg });
  assert.equal(r1.personas, 1);
  assert.equal(r1.activePersona, '小鲸鱼');
  assert.equal(r1.kickedGroups, 1);
  assert.equal(r1.affinities, 1);
  assert.equal(r1.slang, 1);
  assert.equal(r1.watermarks, 1);
  assert.equal(r1.memoryCardItems, 1); // sensitive item filtered!

  const cfg = JSON.parse(fs.readFileSync(dstCfg, 'utf8'));
  assert.equal(cfg.dsh, undefined, 'DSH config must be stripped');
  assert.equal(cfg.backend.model, 'gemini-4-neon-medium');
  assert.equal(cfg.allow.groups[0], '200000001');

  // Re-run must be idempotent
  const r2 = migrateFromDsh({ sourceDir: src, targetDataDir: dstData, targetConfigPath: dstCfg });
  assert.equal(r2.kickedGroups, 0);
  assert.equal(r2.memoryCardItems, 0);

  const db = new DatabaseSync(path.join(dstData, 'bridge.sqlite'));
  const memCount = db.prepare('SELECT COUNT(*) AS c FROM memories').get().c;
  assert.equal(memCount, 1);
  db.close();
});

test('migrateFromDsh handles real production server schemas and remains idempotent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mig-prod-'));
  const src = path.join(root, 'old-dsh');
  const dstData = path.join(root, 'new-data');
  const dstCfg = path.join(root, 'new-config.json');

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(src, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(src, 'state', 'private-personas', '100000003'), { recursive: true });
  fs.mkdirSync(path.join(src, 'surfcore-data', 'state'), { recursive: true });
  fs.mkdirSync(path.join(src, 'surfcore', 'characters', 'char-test0001', 'memory'), { recursive: true });
  fs.mkdirSync(path.join(src, 'surfcore', 'backups'), { recursive: true });
  fs.mkdirSync(path.join(src, 'diary'), { recursive: true });

  fs.writeFileSync(path.join(src, 'roles', 'TestBot.md'), '# TestBot (legacy)');
  fs.writeFileSync(path.join(src, 'state', 'current-role.json'), JSON.stringify({ role: '默认角色', mode: 'active' }));
  fs.writeFileSync(path.join(src, 'surfcore', 'characters', 'current.json'), JSON.stringify({
    version: 1,
    id: 'char-test0001',
    name: 'TestBot',
  }));
  fs.writeFileSync(path.join(src, 'surfcore', 'characters', 'char-test0001', 'persona.md'), '# TestBot\n性格活泼');

  fs.writeFileSync(path.join(src, 'config.json'), JSON.stringify({
    ownerQQ: '100000002',
    consolePort: 3100,
    consoleToken: 'tok_console_prod',
    snowluma: {
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      wsToken: 'tok_ws_prod',
      accessToken: 'tok_http_prod',
    },
    allow: { groups: ['200000001'], private: ['100000002'], privateFromGroupChatters: true },
    deny: { users: ['100000004'] },
    agy: { directModel: 'gemini-4-neon-low', models: ['gemini-4-neon-low'] },
    socialV2: { draw: { socket: '/run/user/1000/qq-draw/draw.sock', denyGroups: ['200000002'] } },
  }));
  fs.writeFileSync(path.join(src, 'config-draw-api.json'), JSON.stringify({
    baseUrl: 'https://example.invalid',
    apiKey: 'sk-draw-test-123456',
    model: 'gpt-image-2.6-sunburst',
  }));
  fs.writeFileSync(path.join(src, 'config-draw-route.json'), JSON.stringify({
    backend: 'openai-http',
    denyGroups: ['200000002'],
  }));

  fs.writeFileSync(path.join(src, 'state', 'kicked-groups.json'), JSON.stringify({
    groups: { '200000002': { at: 1700000000000, reason: 'retcode=110' } },
  }));
  fs.writeFileSync(path.join(src, 'state', 'private-safety.json'), JSON.stringify({
    '100000003': { warnings: ['w1', 'w2'], cooldowns: [1700000000000], banUntil: Date.now() + 60_000, banReason: 'spam' },
  }));
  fs.writeFileSync(path.join(src, 'state', 'social-v2.json'), JSON.stringify({
    conversations: {
      'group:200000001': {
        lastUnreadSeq: 5178,
        recentMessages: [{ seq: 5170 }, { seq: 5178 }],
        wakeConfig: { wakeCount: 1900, lastWakeAt: 1700000000000 },
      },
    },
  }));
  fs.writeFileSync(path.join(src, 'state', 'affinity.json'), JSON.stringify({
    version: 1,
    members: { '100000003': { 分数: 66, 昵称: '小鱼' } },
  }));
  fs.writeFileSync(path.join(src, 'surfcore-data', 'state', 'slang.json'), JSON.stringify([
    { id: 's1', content: '绝绝子', meaning: '特别厉害', status: 'confirmed' },
  ]));
  fs.writeFileSync(path.join(src, 'state', 'stickers.json'), '[]');
  fs.writeFileSync(path.join(src, 'diary', 'diary.md'), '# 日记');
  fs.writeFileSync(path.join(src, 'state', 'private-personas', '100000003', 'persona.md'), '说话带波浪号');

  // Legacy qq-social.sqlite with social_memories & social_followups
  const ldb = new DatabaseSync(path.join(src, 'state', 'qq-social.sqlite'));
  ldb.exec('CREATE TABLE social_memories (scope TEXT, text TEXT);');
  ldb.exec('CREATE TABLE social_followups (scope TEXT, id TEXT, text TEXT, dueAt INTEGER, done INTEGER);');
  ldb.prepare('INSERT INTO social_memories VALUES (?, ?)').run('group:200000001', '群友小王最喜欢喝乌龙茶');
  ldb.prepare('INSERT INTO social_followups VALUES (?, ?, ?, ?, ?)').run('private:100000003', 'f1', '记得问他考试结果', 1700000000000, 0);
  ldb.close();

  // Stats file must be ignored in favor of real records
  fs.writeFileSync(path.join(src, 'surfcore', 'backups', 'memory-card-full-stats-2026-12-10.json'), JSON.stringify({ records: 2276 }));
  fs.writeFileSync(path.join(src, 'surfcore', 'characters', 'char-test0001', 'memory', 'memory-card.json'), JSON.stringify({
    records: [
      { id: 'r1', groupId: '200000001', speaker: '100000003', text: '小鱼周末喜欢去猫咖撸猫', pinned: true, importance: 4 },
      { id: 'r2', groupId: '200000001', text: '敏感条目应该被跳过', sensitive: true },
    ],
  }));

  const r1 = migrateFromDsh({ sourceDir: src, targetDataDir: dstData, targetConfigPath: dstCfg });
  assert.equal(r1.activePersona, 'TestBot');
  assert.equal(r1.affinities, 1);
  assert.equal(r1.slang, 1);
  assert.equal(r1.watermarks, 1);
  assert.equal(r1.privateSafety, 1);
  assert.equal(r1.socialSqliteMemories, 1);
  assert.equal(r1.socialSqliteFollowups, 1);
  assert.equal(r1.memoryCardTotal, 2);
  assert.equal(r1.memoryCardItems, 1);
  assert.equal(r1.memoryCardSkipped, 1);
  assert.equal(r1.privatePersonas, 1);
  assert.equal(r1.diaryFilesCopied, 1);
  assert.equal(r1.stickersCopied, true);

  const cfg = JSON.parse(fs.readFileSync(dstCfg, 'utf8'));
  assert.equal(cfg.botNickname, 'TestBot');
  assert.equal(cfg.plugins['voice-tts'].enabled, false);
  assert.equal(cfg.plugins.draw.globalMutex, true);
  assert.equal(cfg.plugins.draw.image.enabled, true);
  assert.equal(cfg.plugins.draw.gif.enabled, true);
  assert.equal(cfg.plugins.draw.gif.socketPath, '/run/user/1000/qq-draw/draw.sock');
  assert.deepEqual(cfg.plugins.draw.denyGroups, ['200000002']);

  // Idempotent re-run must not insert duplicate memories or FTS rows
  const r2 = migrateFromDsh({ sourceDir: src, targetDataDir: dstData, targetConfigPath: dstCfg });
  assert.equal(r2.memoryCardItems, 0);
  assert.equal(r2.socialSqliteMemories, 0);

  const db = new DatabaseSync(path.join(dstData, 'bridge.sqlite'));
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories_fts').get().c, 2);
  assert.equal(db.prepare('SELECT last_read_seq FROM chat_watermarks WHERE chat_key = ?').get('group:200000001').last_read_seq, 5178);
  assert.equal(db.prepare('SELECT score FROM affinities WHERE user_id = ?').get('100000003').score, 66);
  assert.equal(db.prepare('SELECT banned, strikes FROM private_safety WHERE user_id = ?').get('100000003').banned, 1);
  db.close();
});
