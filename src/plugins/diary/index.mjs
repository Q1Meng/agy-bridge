import fs from 'node:fs';
import path from 'node:path';

export function diaryDateKey(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function cleanChatLine(text) {
  return String(text || '')
    .replace(/\[([^\]]*)\]\((?:mqqapi|https?):\/\/[^)]*\)/g, '$1')
    .replace(/mqqapi:\/\/\S+/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[CQ:[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHhMm(str, fallback = '23:30') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || fallback).trim());
  if (!m) return { hh: 23, mm: 30 };
  return {
    hh: Math.min(23, Math.max(0, Number(m[1]))),
    mm: Math.min(59, Math.max(0, Number(m[2]))),
  };
}

/**
 * M7 Plugin: Daily Diary & Morning Greeting.
 */
export function createDiaryPlugin({ store }) {
  async function writeDailyDiary(ctx, { force = false, now = Date.now() } = {}) {
    const cfg = ctx.getConfig()?.plugins?.diary || {};
    const dateKey = diaryDateKey(now);
    if (!force && store.getMeta('last_diary_date') === dateKey) {
      return { ok: true, skipped: 'already_written', dateKey };
    }

    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const rows = store.db.prepare(
      `SELECT sender_name, role, text FROM raw_messages WHERE ts >= ? ORDER BY ts DESC LIMIT 60`,
    ).all(startOfDay.getTime());

    const lines = [];
    let used = 0;
    for (const r of rows.reverse()) {
      const clean = cleanChatLine(r.text);
      if (!clean || clean.length < 2) continue;
      const line = r.role === 'assistant' ? `我：${clean}` : `${r.sender_name || '群友'}：${clean}`;
      if (used + line.length > 3500) break;
      lines.push(line);
      used += line.length;
    }
    if (!lines.length) {
      return { ok: false, reason: 'no_material' };
    }

    const body = await ctx.backend.prompt({
      key: 'diary:daily',
      systemPrompt: '你在写自己的每日日记，第一人称，语气自然真诚，只输出日记正文（150-400字）。',
      policySeed: 'diary:daily:v1',
      text: `今天是 ${dateKey}，以下是今天的聊天片段：\n${lines.join('\n')}`,
      owner: false,
    });
    const entry = String(body || '').trim();
    if (!entry) return { ok: false, reason: 'empty_output' };

    const dir = path.resolve(cfg.dir || path.join(ctx.dataDir, 'diary'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${dateKey}.md`), `# ${dateKey}\n\n${entry}\n`, { mode: 0o600 });
    fs.appendFileSync(path.join(dir, 'diary.md'), `\n# ${dateKey}\n\n${entry}\n`, { mode: 0o600 });
    store.setMeta('last_diary_date', dateKey);
    return { ok: true, dateKey, entry };
  }

  async function maybeSendGreeting(ctx, now = Date.now()) {
    const cfg = ctx.getConfig()?.plugins?.diary?.greeting || {};
    if (cfg.enabled !== true) return { sent: false };
    const dateKey = diaryDateKey(now);
    if (store.getMeta('last_greeting_date') === dateKey) return { sent: false };

    const { hh, mm } = parseHhMm(cfg.time || '08:00', '08:00');
    const d = new Date(now);
    if (d.getHours() < hh || (d.getHours() === hh && d.getMinutes() < mm)) {
      return { sent: false };
    }

    const groups = Array.isArray(cfg.targetGroups) ? cfg.targetGroups.map(String) : [];
    const text = String(cfg.messageTemplate || '早安呀，新的一天开始啦~');
    let count = 0;
    for (const gid of groups) {
      if (!ctx.security.allowed('group', gid)) continue;
      await ctx.transport.sendText({ kind: 'group', id: gid }, text);
      count += 1;
    }
    store.setMeta('last_greeting_date', dateKey);
    return { sent: count > 0, count };
  }

  return {
    name: 'diary',
    writeDailyDiary,
    maybeSendGreeting,

    commands: {
      diary: async ({ isOwner, args }, ctx) => {
        if (!isOwner) return null;
        if (args[0] === 'write') {
          const res = await writeDailyDiary(ctx, { force: true });
          return res.ok ? `已写 ${res.dateKey} 日记（${res.entry.length} 字）` : `写日记跳过：${res.reason}`;
        }
        const cfg = ctx.getConfig()?.plugins?.diary || {};
        const dir = path.resolve(cfg.dir || path.join(ctx.dataDir, 'diary'));
        const file = path.join(dir, `${diaryDateKey()}.md`);
        if (fs.existsSync(file)) {
          return fs.readFileSync(file, 'utf8').slice(0, 800);
        }
        return '今天还没有写日记，发送 `/diary write` 可立即生成。';
      },
    },

    schedules: [
      {
        name: 'diary-and-greeting',
        intervalMs: 60_000,
        async run(ctx) {
          const cfg = ctx.getConfig()?.plugins?.diary || {};
          const now = Date.now();
          await maybeSendGreeting(ctx, now);
          const { hh, mm } = parseHhMm(cfg.time || '23:30', '23:30');
          const d = new Date(now);
          if (d.getHours() > hh || (d.getHours() === hh && d.getMinutes() >= mm)) {
            await writeDailyDiary(ctx, { force: false, now });
          }
        },
      },
    ],
  };
}
