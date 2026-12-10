import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  collectConfigSecrets,
  loadConfigWithRaw,
  loadEnginesRegistry,
  resolvePaths,
  validateInstanceConfig,
} from './core/config.mjs';
import { createLogger } from './core/logger.mjs';
import { BridgeStore } from './core/store.mjs';
import { EngineLeasePool } from './core/engine-lease.mjs';
import { SecurityGuard } from './core/security.mjs';
import { ActionRegistry } from './core/protocol.mjs';
import { PluginHost } from './core/plugin-host.mjs';
import { MessagePipeline } from './core/pipeline.mjs';
import { AgyAcpBackend } from './backends/agy-acp/client.mjs';
import { DshBackend } from './backends/dsh/client.mjs';
import { RouterBackend } from './backends/router.mjs';
import { OneBotTransport } from './transports/onebot/client.mjs';
import { createChatRhythmPlugin } from './plugins/chat-rhythm/index.mjs';
import { createMemoryPlugin } from './plugins/memory/index.mjs';
import { createOpsCommandsPlugin } from './plugins/ops-commands/index.mjs';
import { createDrawPlugin } from './plugins/draw/index.mjs';
import { createStickerPlugin } from './plugins/sticker/index.mjs';
import { createPrivatePersonaPlugin } from './plugins/private-persona/index.mjs';
import { createDiaryPlugin } from './plugins/diary/index.mjs';
import { createVoiceTtsPlugin } from './plugins/voice-tts/index.mjs';
import { createVideoExtractPlugin } from './plugins/video-extract/index.mjs';
import { createWebSearchPlugin } from './plugins/web-search/index.mjs';
import { createKnowledgePlugin } from './plugins/knowledge/index.mjs';
import { createAdminServer } from './admin/server.mjs';

function loadPersonaText(cfg, dataDir) {
  const dir = path.resolve(cfg?.persona?.dir || path.join(dataDir, 'personas'));
  const name = String(cfg?.persona?.name || 'default').trim();
  const candidates = [
    path.join(dir, `${name}.md`),
    path.join(dir, 'default.md'),
  ];
  for (const fp of candidates) {
    if (fs.existsSync(fp)) {
      return fs.readFileSync(fp, 'utf8').trim();
    }
  }
  return '';
}

export async function startBridge({ configPath: customConfigPath, dataDir: customDataDir } = {}) {
  const resolved = resolvePaths(process.cwd());
  const configPath = customConfigPath || resolved.configPath;
  const dataDir = customDataDir || resolved.dataDir;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const { raw, cfg } = loadConfigWithRaw(configPath);
  const enginesReg = loadEnginesRegistry(cfg, configPath);
  validateInstanceConfig(raw, cfg, enginesReg);
  const getConfig = () => cfg;

  const logger = createLogger({
    knownSecrets: () => collectConfigSecrets(cfg, enginesReg),
  });

  const store = new BridgeStore(path.join(dataDir, 'bridge.sqlite'));
  const recovery = store.recoverInFlightTurns();
  if (recovery.sentUnconfirmed || recovery.inFlightQuarantined) {
    logger.warn(`Recovered interrupted turns on startup: sending=${recovery.sentUnconfirmed}, submitted=${recovery.inFlightQuarantined}`);
  }

  const security = new SecurityGuard({ store, getConfig, logger });
  const registry = new ActionRegistry();
  const pluginHost = new PluginHost({ store, registry, getConfig, logger });

  const backendType = String(cfg?.backend?.type || 'agy-acp').trim().toLowerCase();
  let leasePool = null;
  let backend;

  const createEngineBackend = (engineId, def) => {
    const harness = String(def.harness || def.type).toLowerCase();
    if (harness === 'agy-acp') {
      const slotRoot = cfg.botId
        ? path.join(dataDir, 'acp-slots', `${engineId}-${cfg.botId}`)
        : path.join(dataDir, 'acp-slots', engineId);
      return new AgyAcpBackend({
        stateDir: slotRoot,
        getConfig: () => ({
          ...cfg,
          backend: { ...cfg.backend, ...def },
          proxy: def.proxy || cfg.proxy,
        }),
        logger,
      });
    }
    if (harness === 'dsh') {
      return new DshBackend({
        store,
        getConfig: () => ({
          ...cfg,
          backend: { ...cfg.backend, dsh: { ...(cfg.backend?.dsh || {}), ...def } },
        }),
        logger,
      });
    }
    throw new Error(`Unsupported engine harness: "${harness}"`);
  };

  if (backendType === 'router') {
    const leasesDb = cfg.leasesDbPath || path.join(dataDir, 'engine-leases.sqlite');
    leasePool = new EngineLeasePool({ dbPath: leasesDb, logger });
    const builtEngines = {};
    for (const [eid, def] of Object.entries(enginesReg)) {
      builtEngines[eid] = {
        harness: String(def.harness || def.type).toLowerCase(),
        profileAlias: def.profileAlias || eid,
        config: def,
        backend: createEngineBackend(eid, def),
      };
    }
    backend = new RouterBackend({
      engines: builtEngines,
      defaultEngineId: cfg.routing.defaultEngine,
      overrides: cfg.routing.overrides || {},
      botId: cfg.botId,
      leasePool,
      logger,
    });
  } else if (backendType === 'dsh') {
    backend = new DshBackend({ store, getConfig, logger });
  } else if (backendType === 'agy-acp') {
    backend = new AgyAcpBackend({
      stateDir: path.join(dataDir, 'acp-slots'),
      getConfig,
      logger,
    });
  } else {
    throw new Error(`Unknown backend.type: "${backendType}"`);
  }

  const transport = new OneBotTransport({
    getConfig,
    logger,
    onGroupKicked: (gid, reason) => security.markGroupKicked(gid, reason),
  });

  pluginHost.register(createChatRhythmPlugin());
  pluginHost.register(createMemoryPlugin({ store }));
  pluginHost.register(createOpsCommandsPlugin());
  pluginHost.register(createDrawPlugin());
  pluginHost.register(createStickerPlugin());
  pluginHost.register(createPrivatePersonaPlugin({ store }));
  pluginHost.register(createDiaryPlugin({ store }));
  pluginHost.register(createVoiceTtsPlugin());
  pluginHost.register(createVideoExtractPlugin());
  pluginHost.register(createWebSearchPlugin());
  pluginHost.register(createKnowledgePlugin({ store }));

  const ctx = {
    store,
    security,
    registry,
    pluginHost,
    backend,
    transport,
    getConfig,
    configPath,
    dataDir,
    logger,
  };
  await pluginHost.boot(ctx);

  const pipeline = new MessagePipeline({
    store,
    security,
    registry,
    pluginHost,
    backend,
    transport,
    getConfig,
    getPersonaText: () => loadPersonaText(cfg, dataDir),
    logger,
  });

  transport.onMessage((ev) => {
    pipeline.handleMessage(ev).catch((err) => logger.error('Pipeline error:', err));
  });

  let shuttingDown = false;
  const gracefulExit = async (reason = 'exit', exitProcess = false) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Shutting down (${reason})...`);
    clearInterval(reaperTimer);
    await pipeline.stop();
    await admin.close().catch(() => {});
    await transport.stop().catch(() => {});
    await pluginHost.shutdown().catch(() => {});
    await Promise.race([
      backend.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
    leasePool?.close();
    store.close();
    if (exitProcess) process.exit(0);
  };

  const admin = createAdminServer({
    getConfig,
    configPath,
    store,
    security,
    backend,
    transport,
    pluginHost,
    onRestart: () => gracefulExit('api/restart', true),
    logger,
  });

  const addr = await admin.listen();
  logger.info(`Admin API listening on http://${addr.address}:${addr.port}`);
  await transport.start();

  const reaperTimer = setInterval(() => {
    backend.reapIdle().catch((e) => logger.warn('Idle reaper error:', e));
  }, 10 * 60_000);
  reaperTimer.unref?.();

  return {
    cfg,
    store,
    security,
    backend,
    transport,
    pluginHost,
    pipeline,
    admin,
    addr,
    stop: () => gracefulExit('stop', false),
    gracefulExit,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBridge().then((app) => {
    process.on('SIGINT', () => app.gracefulExit('SIGINT', true));
    process.on('SIGTERM', () => app.gracefulExit('SIGTERM', true));
    process.on('unhandledRejection', (err) => app.cfg && console.error('[unhandledRejection]', err?.stack || err));
  }).catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}
