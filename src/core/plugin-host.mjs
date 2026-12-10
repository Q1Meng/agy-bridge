/**
 * Extensible plugin host for BridgePlugin modules.
 *
 * A plugin object may define:
 * - name: string (required)
 * - schema?: string (SQLite DDL executed on boot)
 * - init?(ctx): Promise<void> | void
 * - onInbound?(event, ctx): Promise<{ handled?: boolean } | void>
 * - shouldRespond?(batch, ctx): Promise<{ allow: boolean, reason?: string }> | { allow: boolean, reason?: string }
 * - staticPrompt?(ctx): string | string[]
 * - turnContext?(turnCtx): Promise<string | string[]> | string | string[]
 * - actions?: Array<{ name, description, validate?, execute(action, turnCtx) }>
 * - commands?: Record<string, (cmdCtx) => Promise<string | null> | string | null>
 * - adminRoutes?: Array<{ method, path, handler(req, res, helpers) }>
 * - schedules?: Array<{ name, intervalMs, run(ctx) }>
 * - close?(): Promise<void> | void
 */
export class PluginHost {
  constructor({ store, registry, getConfig, logger }) {
    this.store = store;
    this.registry = registry;
    this.getConfig = getConfig;
    this.logger = logger;
    this.plugins = [];
    this._commands = new Map();
    this._routes = [];
    this._timers = [];
    this._ctx = null;
  }

  register(plugin) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name) {
      throw new TypeError('Plugin must have a non-empty name');
    }
    if (this.plugins.some((p) => p.name === plugin.name)) {
      throw new Error(`Duplicate plugin: ${plugin.name}`);
    }
    const cfg = this.getConfig()?.plugins?.[plugin.name];
    if (cfg && cfg.enabled === false) {
      this.logger?.info(`Plugin disabled by config: ${plugin.name}`);
      return false;
    }
    this.plugins.push(plugin);
    if (Array.isArray(plugin.actions)) {
      for (const a of plugin.actions) {
        this.registry.register(a);
      }
    }
    if (plugin.commands && typeof plugin.commands === 'object') {
      for (const [cmd, fn] of Object.entries(plugin.commands)) {
        this._commands.set(cmd.toLowerCase(), { plugin: plugin.name, fn });
      }
    }
    if (Array.isArray(plugin.adminRoutes)) {
      for (const r of plugin.adminRoutes) {
        this._routes.push({ plugin: plugin.name, ...r });
      }
    }
    return true;
  }

  async boot(ctx) {
    this._ctx = ctx;
    for (const p of this.plugins) {
      if (p.schema) this.store.execSchema(p.schema);
    }
    for (const p of this.plugins) {
      if (typeof p.init === 'function') {
        await p.init(ctx);
      }
    }
    for (const p of this.plugins) {
      if (Array.isArray(p.schedules)) {
        for (const s of p.schedules) {
          if (!s?.intervalMs || typeof s.run !== 'function') continue;
          const t = setInterval(() => {
            Promise.resolve(s.run(ctx)).catch((e) => this.logger?.warn(`Schedule ${p.name}/${s.name} failed:`, e));
          }, s.intervalMs);
          t.unref?.();
          this._timers.push(t);
        }
      }
    }
  }

  async onInbound(event) {
    for (const p of this.plugins) {
      if (typeof p.onInbound === 'function') {
        const res = await p.onInbound(event, this._ctx);
        if (res?.handled) return res;
      }
    }
    return { handled: false };
  }

  async shouldRespond(batch) {
    for (const p of this.plugins) {
      if (typeof p.shouldRespond === 'function') {
        const res = await p.shouldRespond(batch, this._ctx);
        if (res && res.allow === false) return res;
      }
    }
    return { allow: true };
  }

  collectStaticPrompt(turnInfo) {
    const parts = [];
    for (const p of this.plugins) {
      if (typeof p.staticPrompt === 'function') {
        const res = p.staticPrompt(turnInfo, this._ctx);
        if (Array.isArray(res)) parts.push(...res.filter(Boolean));
        else if (res) parts.push(res);
      }
    }
    return parts.join('\n\n');
  }

  async collectTurnContext(turnInfo) {
    const parts = [];
    for (const p of this.plugins) {
      if (typeof p.turnContext === 'function') {
        const res = await p.turnContext(turnInfo, this._ctx);
        if (Array.isArray(res)) parts.push(...res.filter(Boolean));
        else if (res) parts.push(res);
      }
    }
    return parts.join('\n\n');
  }

  async dispatchCommand(cmdName, cmdCtx) {
    const entry = this._commands.get(String(cmdName || '').toLowerCase());
    if (!entry) return { matched: false, reply: null };
    const reply = await entry.fn(cmdCtx, this._ctx);
    return { matched: true, reply };
  }

  async dispatchActions(actions, turnCtx) {
    const results = [];
    for (const action of actions) {
      const spec = this.registry.get(action.type);
      if (!spec || typeof spec.execute !== 'function') continue;
      const out = await spec.execute(action, turnCtx, this._ctx);
      results.push({ type: action.type, ok: true, out });
    }
    return results;
  }

  getAdminRoutes() {
    return [...this._routes];
  }

  listPlugins() {
    return this.plugins.map((p) => p.name);
  }

  async shutdown() {
    for (const t of this._timers) clearInterval(t);
    this._timers = [];
    for (const p of [...this.plugins].reverse()) {
      if (typeof p.close === 'function') {
        try { await p.close(); } catch (e) { this.logger?.warn(`Plugin ${p.name} close error:`, e); }
      }
    }
  }
}
