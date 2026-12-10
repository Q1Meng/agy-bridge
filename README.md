# agy-bridge

Linux-native, zero-dependency, extensible QQ (OneBot v11) ↔ Antigravity (`agy acp`) / DSH (`0.2.2-rc.1`) bridge built on **Node.js 24 LTS** (pure ESM + `node:sqlite` WAL/FTS5 + built-in `WebSocket`).

For daily server operations, Admin APIs, knowledge base usage, N:M multi-QQ expansion, and plugin/backend development recipes, see **[docs/OPS-AND-EXTENSION-GUIDE.md](docs/OPS-AND-EXTENSION-GUIDE.md)**.

## Architecture

- `src/core/`: Minimal kernel (`config` 0600 atomic write + N:M strict validation, `store` SQLite WAL + `turn_ledger` write-ahead recovery, `engine-lease` cross-process concurrency pool, `security` allow/deny/kicked-group/redaction, `protocol` balanced-brace JSON extraction + dynamic `ActionRegistry`, `net` SSRF-safe downloader, `plugin-host`, `pipeline` S/T prompt split + mixed-batch privilege guard + inline tool continuation).
- `src/backends/`: `AgentBackend` contract, `agy-acp` persistent pool (`--sandbox` for non-owner), `dsh` (`0.2.2-rc.1` `decision` mode + baseline turn attribution), and N:M `router`.
- `src/transports/`: `TransportAdapter` contract + `onebot` unified WS+HTTP client (`?access_token=` + `Bearer`, `botId` login identity gate, serial `sendChain`, `retcode=110` + `group_decrease` kick detection).
- `src/plugins/`:
  - `chat-rhythm` (M1): batching, mention priority, closure silence, fish-guard, rate limit.
  - `draw` (M2): Split static image (`draw` → `image`) and animated GIF (`draw_gif` → `gif`) with strict mutual exclusion (`globalMutex`). Supports `openai-http`, `unix-socket`, and custom providers.
  - `sticker` (M3): Local `meme-packs/*/index.db` n-gram search + `stickers.json` SSRF-safe fallback.
  - `memory` (M4): Memory Engine V3 anti-hallucination engine (`raw_messages` evidence verification, pragmatic filter, provenance stripping, `tombstones`, 4-stage quality gate, SQL-isolated L0+L2 FTS5 hybrid recall).
  - `private-persona` (M5): Per-QQ custom speaking style (`/persona`) in non-owner private chats.
  - `ops-commands` (M6): `/status`, `/sw`, `/kicked`, `/mem`.
  - `diary` (M7): Daily first-person diary (`/diary`) + idempotent morning greeting.
  - `voice-tts` (M8, default disabled): Multi-provider TTS interface supporting **8 mainstream protocols** (`openai`, `edge`, `azure`, `elevenlabs`, `fish`, `minimax`, `volcengine`, `voxd`) + custom registry.
  - `video-extract` (M9, default disabled): Group video link extractor (`yt-dlp` + selective proxy + cooldown/dedup).
  - `web-search`: Zero-throttle, SSRF-safe web search (`auto` -> DeepSeek/Tavily/Serper/Brave/SearXNG or Bing RSS/HTML fallback) with inline same-turn continuation.
  - `knowledge`: Local zero-cost SQLite FTS5 knowledge base (`global/`, `groups/<gid>/`, `bots/<botId>/` isolation, `.md`/`.txt`/`.json`, hot `/kb reload`, optional `/v1/embeddings` hybrid RRF).
- `src/admin/`: Loopback-only HTTP API (`127.0.0.1`) with Host check, constant-time token auth, and CSRF JSON guard.
- `scripts/migrate-from-dsh.mjs`: Read-only, idempotent migrator from legacy `~/.dsh/`.
- `scripts/update-ops-snapshot.sh`: Parameterized, secret-redacted operations snapshot generator for external monitoring.

## Quick Start

```bash
cp deploy/config.example.json config.json && chmod 600 config.json
npm test
npm start
```

## License

[MIT](LICENSE)
