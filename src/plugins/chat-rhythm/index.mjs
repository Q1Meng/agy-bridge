/**
 * M1 Plugin: chat-rhythm
 * Controls group/private reply pacing, mention priority, multi-bot fish-guard,
 * conversation closure silence, and per-minute rate limiting.
 */

const CLOSURE_CUE_RE = /^(?:晚安|睡了|先睡了|去睡了|拜拜|再见|先走了|下线了|好的收到|嗯嗯好的)[！!~～。.]*$/;

export function createChatRhythmPlugin() {
  const recentRepliesByChat = new Map(); // chatKey -> number[] (timestamps)
  const peerBotBursts = new Map(); // groupId -> number[] (timestamps of suspected bot/rapid chatter)
  const silenceUntilByChat = new Map(); // chatKey -> ts

  return {
    name: 'chat-rhythm',

    shouldRespond(batch, ctx) {
      const cfg = ctx.getConfig()?.plugins?.['chat-rhythm'] || {};
      const now = Date.now();
      const { chatKey, kind, targetId, rows, last } = batch;

      const isDirected = rows.some((r) => r.directed) || kind === 'private';

      // Per-minute rate limit
      const maxPerMin = Math.max(1, Number(cfg.maxPerMinute ?? 12));
      const stamps = (recentRepliesByChat.get(chatKey) || []).filter((t) => now - t < 60_000);
      if (stamps.length >= maxPerMin && !ctx.security.isOwner(last?.userId)) {
        return { allow: false, reason: 'rate_limit' };
      }

      // Conversation closure: if user said goodbye and didn't mention bot, stay quiet briefly
      if (!isDirected && CLOSURE_CUE_RE.test(String(last?.text || '').trim())) {
        const silenceMs = Math.max(0, Number(cfg.closureSilenceMs ?? 300_000));
        silenceUntilByChat.set(chatKey, now + silenceMs);
        return { allow: false, reason: 'closure_cue' };
      }

      const silencedUntil = silenceUntilByChat.get(chatKey) || 0;
      if (!isDirected && now < silencedUntil) {
        return { allow: false, reason: 'closure_silence' };
      }

      // Multi-bot fish-guard for undirected group chatter
      if (kind === 'group' && !isDirected) {
        const limit = Math.max(2, Number(cfg.fishGuardLimit ?? 4));
        const winMs = Math.max(5000, Number(cfg.fishGuardWindowMs ?? 60_000));
        const groupHits = (peerBotBursts.get(targetId) || []).filter((t) => now - t < winMs);
        groupHits.push(now);
        peerBotBursts.set(targetId, groupHits);
        if (groupHits.length > limit) {
          return { allow: false, reason: 'fish_guard' };
        }

        if (cfg.proactiveEnabled !== true) {
          return { allow: false, reason: 'undirected_group_off' };
        }
        const prob = Math.min(1, Math.max(0, Number(cfg.proactiveProb ?? 0.15)));
        if (Math.random() > prob) {
          return { allow: false, reason: 'proactive_skip' };
        }
      }

      stamps.push(now);
      recentRepliesByChat.set(chatKey, stamps);
      return { allow: true };
    },
  };
}
