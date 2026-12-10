import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { normalizeConfig, writeJsonAtomic0600 } from '../src/core/config.mjs';
import { BridgeStore } from '../src/core/store.mjs';
import { MEMORY_SCHEMA } from '../src/plugins/memory/schema.mjs';
import { MemoryLedger } from '../src/plugins/memory/firewall.mjs';
import { isSensitiveMemory, normalizeFactKey } from '../src/plugins/memory/quality-gate.mjs';

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function countFilesRecursive(src) {
  if (!fs.existsSync(src)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    if (entry.isDirectory()) count += countFilesRecursive(s);
    else if (entry.isFile()) count += 1;
  }
  return count;
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  let count = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      count += copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      count += 1;
    }
  }
  return count;
}

function normalizeScope(rawScope, isSelf = false) {
  const raw = String(rawScope || '').trim();
  if (!raw) return isSelf ? 'bot_self' : 'user_public';
  const stripped = raw.replace(/^.*?:(group:|private:|dm:)/, '$1');
  if (stripped.startsWith('private:')) return `dm:${stripped.slice(8)}`;
  if (stripped.startsWith('group:') || stripped.startsWith('dm:') || stripped === 'user_public' || stripped === 'bot_self') {
    return stripped;
  }
  return isSelf ? 'bot_self' : 'user_public';
}

/**
 * Lossless, read-only, idempotent migration from legacy `~/.dsh/` into `agy-bridge`.
 */
export function migrateFromDsh({
  sourceDir = '/home/ubuntu/.dsh',
  targetDataDir,
  targetConfigPath,
  dryRun = false,
} = {}) {
  if (!targetDataDir || !targetConfigPath) {
    throw new Error('targetDataDir and targetConfigPath are required');
  }

  const report = {
    sourceDir,
    dryRun,
    personas: 0,
    activePersona: 'default',
    kickedGroups: 0,
    privateSafety: 0,
    watermarks: 0,
    affinities: 0,
    slang: 0,
    socialSqliteMemories: 0,
    socialSqliteFollowups: 0,
    memoryCardTotal: 0,
    memoryCardItems: 0,
    memoryCardReinforced: 0,
    memoryCardSkipped: 0,
    privatePersonas: 0,
    diaryFilesCopied: 0,
    memeFilesCopied: 0,
    stickersCopied: false,
    configWritten: false,
  };

  // 1. Personas & active surfcore character
  const rolesDir = fs.existsSync(path.join(sourceDir, 'roles'))
    ? path.join(sourceDir, 'roles')
    : path.join(sourceDir, 'surfcore-data', 'roles');
  const currentRole = readJsonSafe(path.join(sourceDir, 'state', 'current-role.json'), {});
  const curChar = readJsonSafe(path.join(sourceDir, 'surfcore', 'characters', 'current.json'), null);

  const personasOut = path.join(targetDataDir, 'personas');
  const personaNames = new Set();

  if (fs.existsSync(rolesDir)) {
    for (const fn of fs.readdirSync(rolesDir)) {
      if (!fn.endsWith('.md') || fn.toLowerCase() === 'readme.md') continue;
      personaNames.add(fn.slice(0, -3));
      if (!dryRun) {
        fs.mkdirSync(personasOut, { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(rolesDir, fn), path.join(personasOut, fn));
      }
    }
  }

  if (curChar?.id && curChar?.name) {
    const charPersonaPath = path.join(sourceDir, 'surfcore', 'characters', String(curChar.id), 'persona.md');
    if (fs.existsSync(charPersonaPath)) {
      const charName = String(curChar.name).trim();
      personaNames.add(charName);
      if (!dryRun) {
        fs.mkdirSync(personasOut, { recursive: true, mode: 0o700 });
        fs.copyFileSync(charPersonaPath, path.join(personasOut, `${charName}.md`));
      }
    }
  }

  report.personas = personaNames.size;
  const roleCandidate = String(currentRole?.role || '').trim();
  if (roleCandidate && roleCandidate !== '默认角色' && personaNames.has(roleCandidate)) {
    report.activePersona = roleCandidate;
  } else if (curChar?.name && personaNames.has(String(curChar.name).trim())) {
    report.activePersona = String(curChar.name).trim();
  } else if (roleCandidate && roleCandidate !== '默认角色') {
    report.activePersona = roleCandidate;
  }

  // 2. Clean config (extract only non-DSH fields)
  const oldCfg = readJsonSafe(path.join(sourceDir, 'config.json'), {});
  const surfCfg = readJsonSafe(path.join(sourceDir, 'surfcore-data', 'config.json'), {});
  const drawApi = readJsonSafe(path.join(sourceDir, 'config-draw-api.json'), null);
  const drawRoute = readJsonSafe(path.join(sourceDir, 'config-draw-route.json'), null);

  const mergedDrawDenyGroups = [...new Set([
    ...(Array.isArray(drawRoute?.denyGroups) ? drawRoute.denyGroups : []),
    ...(Array.isArray(oldCfg?.socialV2?.draw?.denyGroups) ? oldCfg.socialV2.draw.denyGroups : []),
    ...(Array.isArray(oldCfg?.deny?.drawGroups) ? oldCfg.deny.drawGroups : []),
  ].map(String).filter(Boolean))];
  const drawSocket = String(oldCfg?.socialV2?.draw?.socket || '').trim();

  const pluginOverrides = {
    'voice-tts': { enabled: false },
  };
  if (fs.existsSync('/home/ubuntu/.local/bin/yt-dlp')) {
    pluginOverrides['video-extract'] = { ytdlpBin: '/home/ubuntu/.local/bin/yt-dlp' };
  }
  if (drawApi || drawRoute || drawSocket) {
    pluginOverrides.draw = {
      denyGroups: mergedDrawDenyGroups,
      globalMutex: true,
      ...(drawApi
        ? {
            image: {
              enabled: true,
              provider: 'openai-http',
              baseUrl: drawApi?.baseUrl || '',
              apiKey: drawApi?.apiKey || '',
              model: drawApi?.model || 'gpt-image-1',
            },
          }
        : {}),
      ...(drawSocket
        ? {
            gif: {
              enabled: true,
              provider: 'unix-socket',
              socketPath: drawSocket,
              timeoutMs: 240_000,
            },
          }
        : {}),
    };
  }

  const nextCfg = normalizeConfig({
    ownerQQ: oldCfg?.ownerQQ || '',
    botNickname: oldCfg?.botNickname || curChar?.name || 'AGY',
    persona: {
      name: report.activePersona,
      dir: path.join(targetDataDir, 'personas'),
    },
    onebot: {
      wsUrl: oldCfg?.snowluma?.wsUrl || 'ws://127.0.0.1:3001',
      httpUrl: oldCfg?.snowluma?.httpUrl || 'http://127.0.0.1:3000',
      wsToken: oldCfg?.snowluma?.wsToken || '',
      accessToken: oldCfg?.snowluma?.accessToken || '',
      sendDelayMs: Number(oldCfg?.sendDelayMs) || 600,
    },
    admin: {
      host: '127.0.0.1',
      port: Number(oldCfg?.consolePort) || 3100,
      token: oldCfg?.consoleToken || '',
    },
    allow: {
      groups: oldCfg?.allow?.groups || [],
      private: oldCfg?.allow?.private || [],
      privateFromGroupChatters: oldCfg?.allow?.privateFromGroupChatters !== false,
      allowAllWhenEmpty: oldCfg?.allowAllWhenEmpty === true,
    },
    deny: {
      groups: oldCfg?.deny?.groups || [],
      private: oldCfg?.deny?.private || [],
      users: oldCfg?.deny?.users || [],
    },
    backend: {
      bin: fs.existsSync('/home/ubuntu/.local/bin/agy') ? '/home/ubuntu/.local/bin/agy' : 'agy',
      model: oldCfg?.agy?.directModel || surfCfg?.agy?.directModel || oldCfg?.agy?.chatModel || surfCfg?.agy?.chatModel || 'gemini-4-neon-low',
      thoughtLevel: oldCfg?.agy?.directThought || surfCfg?.agy?.directThought || oldCfg?.agy?.chatThought || surfCfg?.agy?.chatThought || 'medium',
      models: Array.isArray(oldCfg?.agy?.models)
        ? oldCfg.agy.models
        : (Array.isArray(surfCfg?.agy?.models) ? surfCfg.agy.models : undefined),
      ownerUnrestricted: oldCfg?.agyDirect?.ownerUnrestricted !== false,
    },
    plugins: pluginOverrides,
  });

  if (!dryRun) {
    writeJsonAtomic0600(targetConfigPath, nextCfg);
    report.configWritten = true;
  }

  // 3. Static media assets (meme-packs, stickers.json, diary)
  const memeSrc = path.join(sourceDir, 'meme-packs');
  if (fs.existsSync(memeSrc)) {
    report.memeFilesCopied = dryRun
      ? countFilesRecursive(memeSrc)
      : copyDirRecursive(memeSrc, path.join(targetDataDir, 'meme-packs'));
  }
  const stickersSrc = path.join(sourceDir, 'state', 'stickers.json');
  if (fs.existsSync(stickersSrc)) {
    report.stickersCopied = true;
    if (!dryRun) {
      fs.mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
      fs.copyFileSync(stickersSrc, path.join(targetDataDir, 'stickers.json'));
    }
  }
  const diarySrc = path.join(sourceDir, 'diary');
  if (fs.existsSync(diarySrc)) {
    report.diaryFilesCopied = dryRun
      ? countFilesRecursive(diarySrc)
      : copyDirRecursive(diarySrc, path.join(targetDataDir, 'diary'));
  }

  // 4. SQLite state migration
  const store = dryRun ? new BridgeStore(':memory:') : new BridgeStore(path.join(targetDataDir, 'bridge.sqlite'));
  store.execSchema(MEMORY_SCHEMA);
  store.execSchema(`
    CREATE TABLE IF NOT EXISTS private_personas (
      user_id TEXT PRIMARY KEY,
      persona_text TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const ledger = new MemoryLedger(store);
  const now = Date.now();

  try {
    // 4a. kicked-groups.json
    const kicked = readJsonSafe(path.join(sourceDir, 'state', 'kicked-groups.json'), {});
    for (const [gid, info] of Object.entries(kicked?.groups || {})) {
      const res = store.db.prepare(
        'INSERT OR IGNORE INTO kicked_groups (group_id, reason, kicked_at) VALUES (?, ?, ?)',
      ).run(String(gid), String(info?.reason || 'migrated'), Number(info?.at) || now);
      report.kickedGroups += Number(res?.changes || 0);
    }

    // 4b. private-safety.json (supports both `users` map and top-level `<uid>` map with warnings/cooldowns/banUntil)
    const pSafety = readJsonSafe(path.join(sourceDir, 'state', 'private-safety.json'), {});
    for (const [uid, info] of Object.entries(pSafety?.users || pSafety || {})) {
      if (!/^\d+$/.test(uid) || !info || typeof info !== 'object') continue;
      const strikes = Number(info.strikes ?? (Array.isArray(info.warnings) ? info.warnings.length : 0));
      const cooldownVals = Array.isArray(info.cooldowns) ? info.cooldowns.map(Number).filter(Number.isFinite) : [];
      const cooldownUntil = Number(info.cooldownUntil || (cooldownVals.length ? Math.max(...cooldownVals) : 0) || 0);
      const banned = (info.banned || (Number(info.banUntil || 0) > now)) ? 1 : 0;
      const reason = String(info.reason || info.banReason || '');
      const res = store.db.prepare(
        `INSERT OR IGNORE INTO private_safety (user_id, strikes, cooldown_until, banned, last_reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(uid, strikes, cooldownUntil, banned, reason, Number(info.updatedAt) || now);
      report.privateSafety += Number(res?.changes || 0);
    }

    // 4c. social-v2.json -> chat_watermarks
    const socialV2 = readJsonSafe(path.join(sourceDir, 'state', 'social-v2.json'), {});
    for (const [chatKey, st] of Object.entries(socialV2?.conversations || {})) {
      if (!st || typeof st !== 'object') continue;
      const maxRecentSeq = Array.isArray(st.recentMessages)
        ? st.recentMessages.reduce((m, x) => Math.max(m, Number(x?.seq || 0)), 0)
        : 0;
      const seq = Math.max(Number(st.lastReadThroughSeq || 0), Number(st.lastUnreadSeq || 0), maxRecentSeq);
      const wakeAt = Number(st.wakeConfig?.lastWakeAt || 0);
      const wakeCount = Number(st.wakeConfig?.wakeCount || 0);
      const res = store.db.prepare(
        `INSERT OR IGNORE INTO chat_watermarks (chat_key, last_read_seq, last_wake_at, wake_count, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(chatKey, seq, wakeAt, wakeCount, now);
      report.watermarks += Number(res?.changes || 0);
    }

    // 4d. affinity.json -> affinities (supports `members["<qq>"]["分数"]` as well as `scores`/`users`)
    const aff = readJsonSafe(path.join(sourceDir, 'state', 'affinity.json'), {});
    for (const [uid, val] of Object.entries(aff?.members || aff?.scores || aff?.users || aff || {})) {
      if (!/^\d+$/.test(uid)) continue;
      const score = typeof val === 'number' ? val : Number(val?.['分数'] ?? val?.score ?? 0);
      const reason = typeof val === 'object' && val
        ? String(val.reason || (val['昵称'] ? `migrated:${val['昵称']}` : 'migrated'))
        : 'migrated';
      const res = store.db.prepare(
        'INSERT OR IGNORE INTO affinities (user_id, score, reason, updated_at) VALUES (?, ?, ?, ?)',
      ).run(uid, score, reason, now);
      report.affinities += Number(res?.changes || 0);
    }

    // 4e. slang.json -> slang (supports top-level Array with `content`/`meaning` or `{ items }` / `{ terms }`)
    const slangPath = fs.existsSync(path.join(sourceDir, 'surfcore-data', 'state', 'slang.json'))
      ? path.join(sourceDir, 'surfcore-data', 'state', 'slang.json')
      : path.join(sourceDir, 'state', 'slang.json');
    const slangData = readJsonSafe(slangPath, {});
    const slangItems = Array.isArray(slangData)
      ? slangData
      : (Array.isArray(slangData?.items) ? slangData.items : Object.values(slangData?.terms || slangData || {}));
    for (const item of slangItems) {
      if (!item || typeof item !== 'object') continue;
      const term = String(item.term || item.content || '').trim();
      const meaning = String(item.meaning || '').trim();
      if (!term || !meaning) continue;
      const res = store.db.prepare(
        'INSERT OR IGNORE INTO slang (term, meaning, status, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(term.slice(0, 60), meaning.slice(0, 240), String(item.status || 'confirmed'), 'global', now, now);
      report.slang += Number(res?.changes || 0);
    }

    // 4f. state/qq-social.sqlite (read-only)
    const legacySqlitePath = path.join(sourceDir, 'state', 'qq-social.sqlite');
    if (fs.existsSync(legacySqlitePath)) {
      const legacyDb = new DatabaseSync(legacySqlitePath, { readOnly: true });
      try {
        const tables = new Set(legacyDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
        for (const memTable of ['social_memories', 'memories']) {
          if (!tables.has(memTable)) continue;
          for (const row of legacyDb.prepare(`SELECT * FROM ${memTable}`).all()) {
            const text = String(row.text || row.content || '').trim();
            if (!text || isSensitiveMemory(text)) continue;
            const scope = normalizeScope(row.scope);
            const id = `leg_sq_${crypto.createHash('sha1').update(`${scope}|${text}`).digest('hex').slice(0, 16)}`;
            const r = ledger.writeMemory({
              id,
              scope,
              text,
              factKey: normalizeFactKey(text.slice(0, 28)) || 'legacy_note',
              evidenceOrigin: 'legacy_v3',
              confidence: 0.75,
            }, { trustedLegacy: true });
            if (r.ok && r.action === 'inserted') report.socialSqliteMemories += 1;
          }
        }
        for (const fuTable of ['social_followups', 'followups']) {
          if (!tables.has(fuTable)) continue;
          for (const row of legacyDb.prepare(`SELECT * FROM ${fuTable}`).all()) {
            const text = String(row.text || '').trim();
            if (!text) continue;
            const scope = normalizeScope(row.scope);
            const id = `leg_fu_${row.id || crypto.randomUUID().slice(0, 8)}`;
            const completedAt = Number(row.completed_at || (row.done ? now : 0));
            const res = store.db.prepare(
              'INSERT OR IGNORE INTO followups (id, scope, text, due_at, completed_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            ).run(id, scope, text, Number(row.due_at || row.dueAt || now), completedAt, now);
            report.socialSqliteFollowups += Number(res?.changes || 0);
          }
        }
        if (tables.has('social_affinity')) {
          for (const row of legacyDb.prepare('SELECT * FROM social_affinity').all()) {
            const uid = String(row.memberId || '').trim();
            if (!/^\d+$/.test(uid)) continue;
            const res = store.db.prepare(
              'INSERT OR IGNORE INTO affinities (user_id, score, reason, updated_at) VALUES (?, ?, ?, ?)',
            ).run(uid, Number(row.score || 0), String(row.reason || 'migrated_sqlite'), now);
            report.affinities += Number(res?.changes || 0);
          }
        }
        if (tables.has('social_knowledge')) {
          for (const row of legacyDb.prepare('SELECT * FROM social_knowledge').all()) {
            const term = String(row.term || '').trim();
            const meaning = String(row.meaning || '').trim();
            if (!term || !meaning) continue;
            const res = store.db.prepare(
              'INSERT OR IGNORE INTO slang (term, meaning, status, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            ).run(term.slice(0, 60), meaning.slice(0, 240), 'confirmed', normalizeScope(row.scope), now, now);
            report.slang += Number(res?.changes || 0);
          }
        }
      } finally {
        legacyDb.close();
      }
    }

    // 4g. Active character memory-card.json or latest non-stats surfcore/backups/memory-card-*.json
    let cardFile = '';
    if (curChar?.id) {
      const liveCard = path.join(sourceDir, 'surfcore', 'characters', String(curChar.id), 'memory', 'memory-card.json');
      if (fs.existsSync(liveCard)) cardFile = liveCard;
    }
    if (!cardFile) {
      const backupsDir = path.join(sourceDir, 'surfcore', 'backups');
      if (fs.existsSync(backupsDir)) {
        const files = fs.readdirSync(backupsDir)
          .filter((f) => f.startsWith('memory-card-') && f.endsWith('.json') && !f.includes('stats'))
          .sort();
        if (files.length) cardFile = path.join(backupsDir, files[files.length - 1]);
      }
    }
    if (cardFile) {
      const card = readJsonSafe(cardFile, {});
      const entries = Array.isArray(card?.records)
        ? card.records
        : Array.isArray(card?.items)
          ? card.items
          : Array.isArray(card?.memories)
            ? card.memories
            : [];
      report.memoryCardTotal = entries.length;
      for (const item of entries) {
        if (item?.sensitive === true) {
          report.memoryCardSkipped += 1;
          continue;
        }
        const text = String(item?.text || item?.content || item?.title || '').trim();
        if (!text || isSensitiveMemory(text)) {
          report.memoryCardSkipped += 1;
          continue;
        }
        let scope;
        if (typeof item?.conversationKey === 'string' && item.conversationKey.trim()) {
          scope = normalizeScope(item.conversationKey, item?.isSelf === true);
        } else if (item?.groupId) {
          scope = `group:${String(item.groupId).trim()}`;
        } else {
          scope = normalizeScope(item?.scope || item?.target, item?.isSelf === true);
        }
        const confidence = (item?.pinned || item?.anchor) ? 0.9 : 0.75;
        const ownerUid = String(item?.userId || item?.ownerUid || item?.speaker || '');
        const id = `leg_mc_${crypto.createHash('sha1').update(`${scope}|${text}`).digest('hex').slice(0, 16)}`;
        const r = ledger.writeMemory({
          id,
          scope,
          ownerUid,
          groupId: String(item?.groupId || ''),
          text,
          factKey: normalizeFactKey(item?.factKey || item?.title || text.slice(0, 28)) || 'legacy_card',
          importance: Number(item?.importance) || 3,
          evidenceOrigin: 'legacy_v3',
          confidence,
        }, { trustedLegacy: true });
        if (r.ok) {
          if (r.action === 'inserted') report.memoryCardItems += 1;
          else if (r.action === 'reinforced') report.memoryCardReinforced += 1;
        } else {
          report.memoryCardSkipped += 1;
        }
      }
    }

    // 4h. state/private-personas/<qq>/persona.md -> private_personas
    const ppDir = path.join(sourceDir, 'state', 'private-personas');
    if (fs.existsSync(ppDir)) {
      for (const entry of fs.readdirSync(ppDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[1-9]\d{4,11}$/.test(entry.name)) continue;
        const pFile = path.join(ppDir, entry.name, 'persona.md');
        if (!fs.existsSync(pFile)) continue;
        const body = fs.readFileSync(pFile, 'utf8').trim().slice(0, 2000);
        if (!body) continue;
        const res = store.db.prepare(
          'INSERT OR IGNORE INTO private_personas (user_id, persona_text, updated_at) VALUES (?, ?, ?)',
        ).run(entry.name, body, now);
        report.privatePersonas += Number(res?.changes || 0);
      }
    }
  } finally {
    store.close();
  }

  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const dryRun = args.includes('--dry-run');
  const sourceDir = getArg('--source', '/home/ubuntu/.dsh');
  const targetDataDir = getArg('--data', path.resolve('./data'));
  const targetConfigPath = getArg('--config', path.resolve('./config.json'));

  const result = migrateFromDsh({ sourceDir, targetDataDir, targetConfigPath, dryRun });
  console.log(JSON.stringify(result, null, 2));
}
