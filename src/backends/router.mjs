import { AgentBackend } from './interface.mjs';

/**
 * N:M RouterBackend: dispatches each chatKey to its configured engine while
 * isolating workspace/session keys by `botId` and enforcing cross-process
 * global concurrency limits via `EngineLeasePool` (Gate #4).
 */
export class RouterBackend extends AgentBackend {
  constructor({
    engines,
    defaultEngineId,
    overrides = {},
    botId = '',
    leasePool = null,
    logger = null,
  } = {}) {
    super();
    if (!engines || typeof engines !== 'object') {
      throw new Error('RouterBackend requires an engines map');
    }
    if (!defaultEngineId || !engines[defaultEngineId]) {
      throw new Error(`RouterBackend defaultEngineId "${defaultEngineId}" not found in engines`);
    }
    for (const [chatKey, eid] of Object.entries(overrides || {})) {
      if (!engines[eid]) {
        throw new Error(`RouterBackend override "${chatKey}" -> unknown engine "${eid}"`);
      }
    }
    this.engines = engines;
    this.defaultEngineId = defaultEngineId;
    this.overrides = overrides || {};
    this.botId = String(botId || '').trim();
    this.leasePool = leasePool;
    this.logger = logger;
  }

  get name() {
    return 'router';
  }

  resolveRoute(chatKey) {
    const engineId = this.overrides[chatKey] || this.defaultEngineId;
    const entry = this.engines[engineId];
    if (!entry) {
      throw new Error(`No engine configured for "${engineId}" (chat=${chatKey})`);
    }
    return {
      engineId,
      harness: entry.harness,
      profileAlias: entry.profileAlias || engineId,
      engine: entry,
    };
  }

  _scopedKey(rawKey) {
    return this.botId ? `bot:${this.botId}:${rawKey}` : rawKey;
  }

  describeRoutes() {
    const def = this.engines[this.defaultEngineId];
    return {
      defaultEngine: {
        engineId: this.defaultEngineId,
        harness: def.harness,
        profileAlias: def.profileAlias || this.defaultEngineId,
      },
      overrides: Object.fromEntries(
        Object.entries(this.overrides).map(([k, eid]) => [
          k,
          {
            engineId: eid,
            harness: this.engines[eid].harness,
            profileAlias: this.engines[eid].profileAlias || eid,
          },
        ]),
      ),
    };
  }

  async prompt(req) {
    const route = this.resolveRoute(req.key);
    const { engineId, engine } = route;
    const maxConcurrent = Math.max(1, Number(engine.config?.maxConcurrent || engine.config?.maxSlots || 4));
    const waitTimeoutMs = Math.max(100, Number(engine.config?.leaseWaitTimeoutMs || 90_000));

    let lease = null;
    if (this.leasePool) {
      lease = await this.leasePool.acquire({
        engineId,
        botId: this.botId,
        maxConcurrent,
        waitTimeoutMs,
      });
    }

    try {
      return await engine.backend.prompt({
        ...req,
        key: this._scopedKey(req.key),
      });
    } finally {
      lease?.release();
    }
  }

  async rotate(key) {
    let any = false;
    const scoped = this._scopedKey(key);
    for (const entry of Object.values(this.engines)) {
      if (await entry.backend.rotate(scoped)) any = true;
    }
    return any;
  }

  async listModels() {
    const out = [];
    for (const [engineId, entry] of Object.entries(this.engines)) {
      const models = await entry.backend.listModels().catch(() => []);
      out.push({ engineId, harness: entry.harness, profileAlias: entry.profileAlias || engineId, models });
    }
    return out;
  }

  stats() {
    return Object.entries(this.engines).flatMap(([engineId, entry]) =>
      entry.backend.stats().map((s) => ({ engineId, harness: entry.harness, ...s })),
    );
  }

  async reapIdle() {
    const out = [];
    for (const entry of Object.values(this.engines)) {
      const dropped = await entry.backend.reapIdle().catch(() => []);
      out.push(...dropped);
    }
    return out;
  }

  async close() {
    for (const entry of Object.values(this.engines)) {
      await entry.backend.close().catch(() => {});
    }
  }
}
