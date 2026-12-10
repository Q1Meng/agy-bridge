import { isValidGif, isValidStaticImage, runDrawChannel } from './providers.mjs';

const ASPECT_RATIOS = new Set(['1:1', '16:9', '9:16']);

/**
 * M2 Plugin: Split Image & GIF Drawing with Strict Mutual Exclusion.
 *
 * - `image` channel handles static PNG/JPEG/WebP (`draw` action).
 * - `gif` channel handles animated GIF (`draw_gif` action, or `draw` with `output_format: "gif"`).
 * - Mutual exclusion: while a static image is drawing, GIF drawing is blocked, and vice versa
 *   (both across concurrent tasks and within the same turn's actions array).
 */
export function createDrawPlugin(deps = {}) {
  const activeTaskByChat = new Map(); // chatKey -> { mode: 'image' | 'gif', startedAt }
  let activeGlobalTask = null;
  const cooldownUntilByChat = new Map(); // chatKey -> ts
  const turnSeen = new Set(); // turnId strings that already dispatched a draw/gif action

  function isGroupAllowed(cfg, kind, targetId) {
    if (kind !== 'group') return true;
    const deny = (cfg.denyGroups || []).map(String);
    return !deny.includes(String(targetId));
  }

  async function executeDraw(mode, action, turnCtx, ctx) {
    const cfg = ctx.getConfig()?.plugins?.draw || {};
    const { chatKey, kind, targetId, turnId } = turnCtx;

    if (!isGroupAllowed(cfg, kind, targetId)) {
      return { ok: false, reason: 'group_denied' };
    }

    // Same-turn mutual exclusion: only the first draw/draw_gif in one turn may run
    if (turnId) {
      if (turnSeen.has(turnId)) {
        return { ok: false, reason: 'same_turn_mutex' };
      }
      turnSeen.add(turnId);
      if (turnSeen.size > 200) {
        const first = turnSeen.values().next().value;
        turnSeen.delete(first);
      }
    }

    const chCfg = cfg[mode] || {};
    if (chCfg.enabled !== true) {
      const msg = mode === 'gif' ? 'GIF 通道未开启，暂时不能绘制动图。' : '画图通道未开启。';
      await ctx.transport.sendText({ kind, id: targetId }, msg);
      return { ok: false, reason: `${mode}_disabled` };
    }

    // Cross-request mutual exclusion lock (image <-> gif)
    const existing = (cfg.globalMutex ? activeGlobalTask : null) || activeTaskByChat.get(chatKey);
    if (existing) {
      const busyMsg = existing.mode === 'gif'
        ? '当前正在绘制 GIF，暂时不能同时画图，请等这张动图完成再试。'
        : '当前正在画图，暂时不能同时绘制 GIF，请等这张画完再试。';
      await ctx.transport.sendText({ kind, id: targetId }, busyMsg);
      return { ok: false, reason: `mutex_conflict:${existing.mode}` };
    }

    const now = Date.now();
    const cdUntil = cooldownUntilByChat.get(chatKey) || 0;
    if (now < cdUntil) {
      const sec = Math.max(1, Math.ceil((cdUntil - now) / 1000));
      await ctx.transport.sendText({ kind, id: targetId }, `画图冷却中，请 ${sec} 秒后再试。`);
      return { ok: false, reason: 'cooldown' };
    }

    const lockEntry = { mode, startedAt: now };
    activeTaskByChat.set(chatKey, lockEntry);
    if (cfg.globalMutex) activeGlobalTask = lockEntry;
    cooldownUntilByChat.set(chatKey, now + Math.max(0, Number(cfg.cooldownMs ?? 30_000)));

    try {
      const buf = await runDrawChannel(chCfg, {
        mode,
        prompt: String(action.prompt).trim(),
        aspectRatio: action.aspectRatio || '1:1',
        quality: action.quality,
        frameCount: action.frameCount ?? action.frame_count,
        frameDurationMs: action.frameDurationMs ?? action.frame_duration_ms,
        background: action.background,
      }, deps);

      const valid = mode === 'gif' ? isValidGif(buf) : isValidStaticImage(buf);
      if (!valid) {
        throw new Error(mode === 'gif' ? 'GIF output is not a valid GIF87a/GIF89a buffer' : 'Image output is not a valid PNG/JPEG/WebP buffer');
      }

      await ctx.transport.sendSegments(
        { kind, id: targetId },
        [{ type: 'image', data: { file: `base64://${buf.toString('base64')}` } }],
      );
      return { ok: true, mode, bytes: buf.length };
    } catch (err) {
      ctx.logger?.warn(`[draw:${mode}] failed (${chatKey}): ${err.message}`);
      await ctx.transport.sendText({ kind, id: targetId }, mode === 'gif' ? `绘制 GIF 失败：${err.message.slice(0, 80)}` : `画图失败：${err.message.slice(0, 80)}`);
      return { ok: false, error: err.message };
    } finally {
      if (activeTaskByChat.get(chatKey) === lockEntry) activeTaskByChat.delete(chatKey);
      if (activeGlobalTask === lockEntry) activeGlobalTask = null;
    }
  }

  return {
    name: 'draw',

    turnContext(turnInfo, ctx) {
      const cfg = ctx.getConfig()?.plugins?.draw || {};
      if (!isGroupAllowed(cfg, turnInfo.kind, turnInfo.targetId)) return '';
      const imgOn = cfg.image?.enabled === true;
      const gifOn = cfg.gif?.enabled === true;
      if (!imgOn && !gifOn) return '';
      const notes = [];
      if (imgOn) notes.push('画静图用 action {type:"draw", prompt:"画面描述(30-200字)", aspectRatio?:"1:1"|"16:9"|"9:16", quality?:"standard"|"4k"}');
      if (gifOn) notes.push('画GIF动图用 action {type:"draw_gif", prompt:"动图描述", aspectRatio?, frameCount?:2..32, frameDurationMs?:40..2000}');
      notes.push('注意：同一轮只允许选 draw 或 draw_gif 其中之一，不能同时画图和画GIF。');
      return `[绘图能力]\n${notes.join('；')}`;
    },

    actions: [
      {
        name: 'draw',
        description: '{type:"draw",prompt,aspectRatio?,quality?}',
        validate(a) {
          if (typeof a.prompt !== 'string' || !a.prompt.trim() || a.prompt.length > 2000) {
            throw new TypeError('Invalid draw prompt');
          }
          if (a.aspectRatio !== undefined && !ASPECT_RATIOS.has(a.aspectRatio)) {
            throw new TypeError('Invalid draw aspectRatio');
          }
          if (a.quality !== undefined && !['standard', '4k'].includes(a.quality)) {
            throw new TypeError('Invalid draw quality');
          }
        },
        execute(a, turnCtx, ctx) {
          const mode = String(a.output_format || a.outputFormat || '').toLowerCase() === 'gif' ? 'gif' : 'image';
          return executeDraw(mode, a, turnCtx, ctx);
        },
      },
      {
        name: 'draw_gif',
        description: '{type:"draw_gif",prompt,aspectRatio?,frameCount?,frameDurationMs?,background?}',
        validate(a) {
          if (typeof a.prompt !== 'string' || !a.prompt.trim() || a.prompt.length > 2000) {
            throw new TypeError('Invalid draw_gif prompt');
          }
          if (a.aspectRatio !== undefined && !ASPECT_RATIOS.has(a.aspectRatio)) {
            throw new TypeError('Invalid draw_gif aspectRatio');
          }
          const fc = a.frameCount ?? a.frame_count;
          if (fc !== undefined && (!Number.isInteger(fc) || fc < 2 || fc > 32)) {
            throw new TypeError('Invalid draw_gif frameCount');
          }
          const fd = a.frameDurationMs ?? a.frame_duration_ms;
          if (fd !== undefined && (!Number.isInteger(fd) || fd < 40 || fd > 2000)) {
            throw new TypeError('Invalid draw_gif frameDurationMs');
          }
        },
        execute(a, turnCtx, ctx) {
          return executeDraw('gif', a, turnCtx, ctx);
        },
      },
    ],

    commands: {
      draw: ({ isOwner, args }, ctx) => {
        if (!isOwner) return null;
        const cfg = ctx.getConfig()?.plugins?.draw || {};
        if (args[0] === 'image' && (args[1] === 'on' || args[1] === 'off')) {
          cfg.image = { ...(cfg.image || {}), enabled: args[1] === 'on' };
          return `静图通道已${args[1] === 'on' ? '开启' : '关闭'}`;
        }
        if (args[0] === 'gif' && (args[1] === 'on' || args[1] === 'off')) {
          cfg.gif = { ...(cfg.gif || {}), enabled: args[1] === 'on' };
          return `GIF 通道已${args[1] === 'on' ? '开启' : '关闭'}`;
        }
        return [
          `静图通道(image): ${cfg.image?.enabled ? '开' : '关'} (${cfg.image?.provider || 'openai-http'})`,
          `动图通道(gif):   ${cfg.gif?.enabled ? '开' : '关'} (${cfg.gif?.provider || 'unix-socket'})`,
          `进行中任务: ${activeTaskByChat.size} 个 (互斥锁生效)`,
        ].join('\n');
      },
    },

    adminRoutes: [
      {
        method: 'GET',
        path: '/api/draw/status',
        handler: async (_req, _res, { sendJson }) => {
          sendJson({
            ok: true,
            activeChats: [...activeTaskByChat.entries()].map(([k, v]) => ({ chatKey: k, ...v })),
          });
        },
      },
    ],
  };
}
