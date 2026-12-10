import { writeJsonAtomic0600 } from '../../core/config.mjs';
import { listConfiguredModels } from '../../backends/agy-acp/models.mjs';

/**
 * M6 Plugin: Owner ops slash commands (/status, /sw, /kicked, /mem).
 */
export function createOpsCommandsPlugin() {
  return {
    name: 'ops-commands',
    commands: {
      status: ({ isOwner }, ctx) => {
        if (!isOwner) return null;
        const cfg = ctx.getConfig();
        const h = ctx.transport.health();
        const pool = ctx.backend.stats();
        const kicked = ctx.security.listKickedGroups().length;
        const routes = ctx.backend.describeRoutes?.();
        const quarantined = ctx.store?.countQuarantinedTurns?.() ?? 0;
        const routeLine = routes
          ? `路由默认: ${routes.defaultEngine.engineId} (${routes.defaultEngine.harness}/${routes.defaultEngine.profileAlias})`
          : `后端: ${ctx.backend.name}`;
        return [
          `状态: WS=${h.connected ? '在线' : '断开'} | botId=${cfg?.botId || h.selfUserId || '-'} | 账号=${h.selfNickname || h.selfUserId || '-'}`,
          `${routeLine} | 活跃槽位=${pool.length} | 拉黑群=${kicked} | 隔离轮次=${quarantined}`,
          `插件: ${ctx.pluginHost.listPlugins().join(', ')}`,
        ].join('\n');
      },

      sw: ({ isOwner, args, event }, ctx) => {
        if (!isOwner) return null;
        const cfg = ctx.getConfig();
        const route = ctx.backend.resolveRoute?.(event?.chatKey);
        const activeHarness = route?.harness || String(cfg?.backend?.type || ctx.backend.name || 'agy-acp').toLowerCase();
        if (activeHarness !== 'agy-acp') {
          return `当前会话后端为 ${activeHarness} (${route?.engineId || ctx.backend.name})，/sw 暂不支持该后端，未修改任何配置。`;
        }
        const view = listConfiguredModels(cfg);
        if (!args.length) {
          return `当前模型: ${view.current} (thought=${view.thoughtLevel})\n可选: ${view.models.join(', ')}\n用法: /sw <模型名> [low|medium|high]`;
        }
        const nextModel = args[0];
        const nextThought = args[1] && ['low', 'medium', 'high'].includes(args[1]) ? args[1] : view.thoughtLevel;
        cfg.backend.model = nextModel;
        cfg.backend.thoughtLevel = nextThought;
        if (ctx.configPath) writeJsonAtomic0600(ctx.configPath, cfg);
        return `已切换模型为 ${nextModel} (thought=${nextThought})`;
      },

      kicked: ({ isOwner, args }, ctx) => {
        if (!isOwner) return null;
        if (args[0] === 'unblock' && /^\d+$/.test(args[1] || '')) {
          const ok = ctx.security.unmarkGroupKicked(args[1]);
          return ok ? `已解除群 ${args[1]} 拉黑` : `群 ${args[1]} 不在拉黑列表`;
        }
        const list = ctx.security.listKickedGroups();
        if (!list.length) return '当前没有被踢拉黑的群';
        return list.map((g) => `- ${g.groupId}: ${g.reason}`).join('\n');
      },

      mem: ({ isOwner, args, event }, ctx) => {
        if (!isOwner) return null;
        const memPlugin = ctx.pluginHost.plugins.find((p) => p.name === 'memory');
        if (!memPlugin) return '记忆插件未启用';
        const scope = event.kind === 'group' ? event.chatKey : `dm:${event.userId}`;
        if (args[0] === 'forget' && args[1]) {
          const out = memPlugin.ledger.forget({ scope, factKey: args.slice(1).join('_'), reason: 'owner_cmd' });
          return `已写入墓碑并撤回 ${out.retracted} 条记忆`;
        }
        const items = memPlugin.retriever.search({ scope, query: args.join(' '), limit: 5 });
        if (!items.length) return '未查到相关记忆';
        return items.map((m) => `- [${m.fact_key}] ${m.text} (conf=${m.confidence.toFixed(2)})`).join('\n');
      },
    },
  };
}
