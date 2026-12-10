import { createHash, randomUUID } from 'node:crypto';
import { AgentBackend } from '../interface.mjs';
import { DshRpcClient, blocksToText } from './rpc.mjs';
import { DshSessionStore } from './session-map.mjs';
import { fetchDshModels, normalizeDshModelConfig } from './models.mjs';

const hash = (s) => createHash('sha256').update(String(s)).digest('hex');

export class DshAmbiguousTurnError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DshAmbiguousTurnError';
    this.ambiguous = true;
  }
}

/**
 * DSH 0.2.2-rc.1 AgentBackend adapter.
 * Enforces `decision` mode (fail-closed approval denial), pre-submit baseline
 * turn attribution so stale `turn/end` frames on reconnect can NEVER masquerade
 * as current turn completion (Gate #2), and session quarantine on ambiguity.
 */
export class DshBackend extends AgentBackend {
  constructor({
    store,
    getConfig,
    logger = null,
    fetchImpl = fetch,
    WebSocketImpl = WebSocket,
  } = {}) {
    super();
    this.store = store;
    this.getConfig = getConfig || (() => ({}));
    this.logger = logger;
    this.sessions = new DshSessionStore(store);
    this.rpc = new DshRpcClient({
      getConfig: () => ({ backend: { dsh: this._cfg() } }),
      fetchImpl,
      WebSocketImpl,
      logger,
    });
    this._chains = new Map();
    this._seenTurnsBySession = new Map();
  }

  get name() {
    return 'dsh';
  }

  _cfg() {
    return this.getConfig()?.backend?.dsh || this.getConfig() || {};
  }

  _exclusive(slotKey, fn) {
    const prev = this._chains.get(slotKey) || Promise.resolve();
    const next = prev.then(fn, fn);
    this._chains.set(slotKey, next.then(() => {}, () => {}));
    return next;
  }

  _extractSnapshotTurns(snapshot) {
    const records = Array.isArray(snapshot?.records)
      ? snapshot.records
      : Array.isArray(snapshot?.events)
        ? snapshot.events
        : [];
    return records;
  }

  _recordBaseline(sessionId, records) {
    let set = this._seenTurnsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this._seenTurnsBySession.set(sessionId, set);
    }
    for (const ev of records) {
      const turn = ev?.data?.turn;
      if (turn) set.add(String(turn));
    }
    return set;
  }

  async _ensureSession(slotKey, policyHash, systemPrompt, cfg) {
    let rec = this.sessions.get(slotKey);
    const maxTurns = Math.max(1, Number(cfg.maxTurns || 30));
    const maxAgeMs = Math.max(60_000, Number(cfg.maxAgeMs || 86_400_000));
    const expired = rec && (
      rec.quarantined
      || rec.policy_hash !== policyHash
      || rec.turns >= maxTurns
      || (Date.now() - rec.created_at >= maxAgeMs)
    );

    let nextGen = Number(rec?.session_gen || 1);
    if (expired) {
      await this.rpc.stopSessionWork(rec.session_id).catch(() => {});
      await this.rpc.archiveSession(rec.workspace_id, rec.session_id).catch(() => {});
      nextGen += 1;
      this.sessions.delete(slotKey);
      rec = null;
    }

    if (!rec) {
      const wsRes = await this.rpc.callUnary('workspace/create', {
        name: `bridge:${slotKey}`,
      });
      const workspaceId = String(wsRes?.workspace?.workspaceId || wsRes?.workspaceId || '');
      if (!workspaceId) throw new Error('DSH workspace/create did not return workspaceId');

      const sesRes = await this.rpc.callUnary('session/create', {
        workspaceId,
        agentPreset: String(cfg.preset || 'qq-chat-clean'),
        systemPrompt,
      });
      const sessionId = String(sesRes?.session?.sessionId || sesRes?.sessionId || '');
      if (!sessionId) throw new Error('DSH session/create did not return sessionId');

      this.sessions.save(slotKey, {
        workspaceId,
        sessionId,
        sessionGen: nextGen,
        policyHash,
        turns: 0,
        createdAt: Date.now(),
      });
      rec = this.sessions.get(slotKey);

      const mCfg = normalizeDshModelConfig(cfg);
      if (mCfg.model) {
        await this.rpc.callUnary('session/selectModel', {
          sessionId,
          ...(mCfg.provider ? { provider: mCfg.provider } : {}),
          model: mCfg.model,
          ...(mCfg.reasoningEffort ? { reasoningEffort: mCfg.reasoningEffort } : {}),
        });
      }
    }

    return rec;
  }

  async _quarantineSession(slotKey, rec, reason) {
    this.logger?.warn(`[dsh] Quarantining session ${rec.session_id} for ${slotKey}: ${reason}`);
    try {
      await this.rpc.stopSessionWork(rec.session_id);
      await this.rpc.archiveSession(rec.workspace_id, rec.session_id);
    } catch (err) {
      this.logger?.warn(`[dsh] Quarantine cleanup failed (${rec.session_id}): ${err.message}`);
    }
    this.sessions.quarantineAndBumpGen(slotKey);
  }

  async prompt({
    key,
    systemPrompt = '',
    policySeed = null,
    text,
    images = [],
    owner = false,
    turnId = '',
  }) {
    const cfg = this._cfg();
    const mode = String(cfg.mode || 'decision').toLowerCase();
    if (mode !== 'decision') {
      throw new Error(`Unsupported DSH mode "${mode}" (only "decision" is enabled in prototype)`);
    }

    const slotKey = owner ? `owner\u0000${key}` : key;
    const policyHash = hash(policySeed != null ? String(policySeed) : systemPrompt);

    return this._exclusive(slotKey, async () => {
      const rec = await this._ensureSession(slotKey, policyHash, systemPrompt, cfg);
      const sessionId = rec.session_id;
      const requestId = turnId || randomUUID();
      const timeoutMs = Math.max(2000, Number(cfg.timeoutMs || 180_000));
      const deadline = Date.now() + timeoutMs;

      // 1. Anchor baseline turns BEFORE submitting session/prompt (Gate #2)
      const baselineTurnIds = new Set(this._seenTurnsBySession.get(sessionId) || []);
      let promptSubmitted = false;
      let settled = false;
      let muxHandle = null;
      const candidateTurns = new Map(); // turn -> { text, requestId, userText }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('DSH turn timed out')), timeoutMs);
      timer.unref?.();

      const processEvent = (ev, fromSnapshot = false) => {
        if (!ev || typeof ev !== 'object') return null;
        const turn = ev?.data?.turn ? String(ev.data.turn) : '';
        if (!turn) return null;

        if (baselineTurnIds.has(turn)) {
          return null; // Explicitly reject any pre-submit / stale turn!
        }

        if (ev.type === 'turn/start') {
          if (!candidateTurns.has(turn)) {
            candidateTurns.set(turn, {
              text: '',
              requestId: ev.data?.requestId ? String(ev.data.requestId) : '',
              userText: ev.data?.userText ? String(ev.data.userText) : '',
            });
          }
          return null;
        }

        if (ev.type === 'assistant/chunk') {
          return null; // Never double-append streaming chunks
        }

        if (ev.type === 'assistant/message') {
          let entry = candidateTurns.get(turn);
          if (!entry) {
            entry = { text: '', requestId: '', userText: '' };
            candidateTurns.set(turn, entry);
          }
          entry.text += blocksToText(ev.data?.message?.content);
          return null;
        }

        if (ev.type === 'turn/end') {
          const entry = candidateTurns.get(turn);
          if (!entry) return null;
          const endReqId = ev.data?.requestId ? String(ev.data.requestId) : entry.requestId;
          // Attribution proof:
          // (a) explicit requestId match, OR
          // (b) strictly new turn not in baselineTurnIds AND (if userText present, matches submitted text)
          if (endReqId && endReqId !== requestId) {
            return null;
          }
          if (!endReqId && entry.userText && entry.userText !== String(text)) {
            return null;
          }
          if (!promptSubmitted && !fromSnapshot) {
            return null;
          }
          baselineTurnIds.add(turn);
          this._recordBaseline(sessionId, [{ data: { turn } }]);
          return entry.text;
        }
        return null;
      };

      try {
        while (!settled && Date.now() < deadline) {
          let resolveAttempt;
          let rejectAttempt;
          const attemptPromise = new Promise((res, rej) => {
            resolveAttempt = res;
            rejectAttempt = rej;
          });

          let initialSnapshotSeen = false;
          let resolveInitialSnap;
          const initialSnapPromise = new Promise((res) => { resolveInitialSnap = res; });

          muxHandle = await this.rpc.openMuxStream({
            sessionId,
            signal: controller.signal,
            onSnapshot: (snap) => {
              const recs = this._extractSnapshotTurns(snap);
              if (!promptSubmitted) {
                for (const ev of recs) {
                  if (ev?.data?.turn) baselineTurnIds.add(String(ev.data.turn));
                }
                this._recordBaseline(sessionId, recs);
                initialSnapshotSeen = true;
                resolveInitialSnap();
                return;
              }
              for (const ev of recs) {
                const doneText = processEvent(ev, true);
                if (doneText !== null) {
                  settled = true;
                  resolveAttempt(doneText);
                  return;
                }
              }
            },
            onEvent: (ev) => {
              const doneText = processEvent(ev, false);
              if (doneText !== null) {
                settled = true;
                resolveAttempt(doneText);
              }
            },
            onApproval: async () => false, // Gate #3: decision mode always fail-closed denies remote tools
            onClose: (why) => {
              if (!settled) {
                rejectAttempt(Object.assign(new Error(`Mux closed: ${why}`), { muxClosed: true }));
              }
            },
          });

          if (!promptSubmitted) {
            await Promise.race([
              initialSnapPromise,
              new Promise((r) => setTimeout(r, 800)).then(() => {
                if (!initialSnapshotSeen) resolveInitialSnap();
              }),
            ]);
            const promptBlocks = cfg.visionMode === 'native' && images.length
              ? [{ type: 'text', text }, ...images]
              : text;
            await this.rpc.callUnary('session/prompt', {
              sessionId,
              requestId,
              prompt: promptBlocks,
            }, controller.signal);
            promptSubmitted = true;
          }

          try {
            const finalText = await attemptPromise;
            this.sessions.bumpTurn(slotKey);
            if (this.store && turnId) {
              this.store.updateTurn?.(turnId, {
                sessionId,
                sessionGen: rec.session_gen,
                requestId,
              });
            }
            return finalText.trim();
          } catch (err) {
            if (controller.signal.aborted || Date.now() >= deadline) {
              break;
            }
            if (err?.muxClosed) {
              // Check projections before reconnecting
              const proj = await this.rpc.callUnary('session/projections', { sessionId }, controller.signal).catch(() => null);
              void proj;
              await new Promise((r) => setTimeout(r, 60));
              continue;
            }
            throw err;
          } finally {
            muxHandle?.close();
            muxHandle = null;
          }
        }

        await this._quarantineSession(slotKey, rec, 'Turn timed out or Mux disconnected without verified turn/end');
        throw new DshAmbiguousTurnError('DSH turn could not be verified as completed; session quarantined');
      } finally {
        clearTimeout(timer);
        muxHandle?.close();
      }
    });
  }

  async rotate(key) {
    let hit = false;
    for (const sk of [key, `owner\u0000${key}`]) {
      const rec = this.sessions.get(sk);
      if (rec) {
        await this.rpc.stopSessionWork(rec.session_id).catch(() => {});
        await this.rpc.archiveSession(rec.workspace_id, rec.session_id).catch(() => {});
        this.sessions.delete(sk);
        hit = true;
      }
    }
    return hit;
  }

  async listModels() {
    return fetchDshModels(this.rpc);
  }

  stats() {
    return this.sessions.list();
  }

  async close() {
    // RPC connections are per-turn/mux; nothing persistent to tear down beyond session state.
  }
}
