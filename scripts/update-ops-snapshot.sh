#!/usr/bin/env bash
set -euo pipefail

AGY_BRIDGE_DIR="${AGY_BRIDGE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
AGY_BRIDGE_SERVICE="${AGY_BRIDGE_SERVICE:-agy-bridge.service}"
OPS_SNAPSHOT_OUT="${OPS_SNAPSHOT_OUT:-/tmp/agy-bridge-ops-snapshot.md}"
ADMIN_PORT="${ADMIN_PORT:-3100}"
DSH_SERVICE="${DSH_SERVICE:-}"
DRAW_USER_SERVICE="${DRAW_USER_SERVICE:-qq-draw.service}"
DOCKER_CONTAINER="${DOCKER_CONTAINER:-}"
EXTRA_LOG_FILES="${EXTRA_LOG_FILES:-}"

OUT="$OPS_SNAPSHOT_OUT"
TMP="${OUT}.tmp"
mkdir -p "$(dirname "$OUT")"

{
  echo "# AGY Bridge Operations Snapshot"
  echo ""
  echo "- Active bridge service: \`${AGY_BRIDGE_SERVICE}\` (any paused legacy bridge or service-guard cron is an intentional cold backup, NOT an incident)"
  echo "- Bridge directory: \`${AGY_BRIDGE_DIR}\`"
  echo "- Updated at: $(date '+%F %T %Z')"
  echo "- Uptime & load: $(uptime)"
  echo ""
  echo "## 1. Memory & Disk"
  echo '```'
  free -m
  echo "---"
  df -h / /tmp
  echo '```'
  echo ""
  echo "## 2. Services, Ports & Containers"
  echo '```'
  echo "agy-bridge (${AGY_BRIDGE_SERVICE}): $(systemctl is-active "$AGY_BRIDGE_SERVICE" 2>/dev/null || echo 'inactive')"
  systemctl show "$AGY_BRIDGE_SERVICE" -p MainPID -p MemoryCurrent -p ActiveEnterTimestamp --no-pager 2>/dev/null || true
  ss -tlnp 2>/dev/null | grep ":${ADMIN_PORT}\b" || echo "port ${ADMIN_PORT} NOT LISTENING"
  if [ -n "$DRAW_USER_SERVICE" ]; then
    UID_NUM="$(id -u)"
    DRAW_STATE="$(XDG_RUNTIME_DIR="/run/user/${UID_NUM}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_NUM}/bus" systemctl --user is-active "$DRAW_USER_SERVICE" 2>/dev/null || echo 'unavailable')"
    echo "draw-user-service (${DRAW_USER_SERVICE}): ${DRAW_STATE}"
  fi
  if [ -n "$DSH_SERVICE" ]; then
    echo "dsh-service (${DSH_SERVICE}): $(systemctl is-active "$DSH_SERVICE" 2>/dev/null || echo 'inactive')"
  fi
  pgrep -af "gemini-bridge tunnel|cloudflared tunnel" || echo "no gemini-bridge/cloudflared tunnel detected"
  if [ -n "$DOCKER_CONTAINER" ]; then
    docker ps --filter "name=${DOCKER_CONTAINER}" --format '{{.Names}}\t{{.Status}}' 2>/dev/null || echo "docker unavailable"
  fi
  echo '```'
  echo ""
  echo "## 3. Live Bridge Telemetry (Redacted)"
  echo '```'
  echo -n "health: "
  curl -fsS --max-time 3 "http://127.0.0.1:${ADMIN_PORT}/health" 2>/dev/null || echo "UNREACHABLE"
  echo ""
  AGY_BRIDGE_DIR="$AGY_BRIDGE_DIR" ADMIN_PORT="$ADMIN_PORT" node --input-type=module << 'NODE' || echo '{"statusError":"probe_failed"}'
import fs from 'node:fs';
import path from 'node:path';

const bridgeDir = process.env.AGY_BRIDGE_DIR;
const port = Number(process.env.ADMIN_PORT || 3100);
const cfgPath = path.join(bridgeDir, 'config.json');

let token = '';
try {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  token = cfg?.admin?.token ? String(cfg.admin.token) : '';
} catch {
  // Ignore missing config
}

async function fetchJson(endpoint) {
  const headers = token ? { 'x-console-token': token } : {};
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    headers,
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

try {
  const st = await fetchJson('/api/status');
  let kb = null;
  let ws = null;
  try { kb = await fetchJson('/api/kb/status'); } catch {}
  try { ws = await fetchJson('/api/web-search/status'); } catch {}

  const summary = {
    botId: st?.botId ?? null,
    backend: st?.backend?.type ?? st?.backend ?? null,
    transportConnected: Boolean(st?.transport?.connected),
    identityVerified: st?.transport?.identityVerified ?? st?.identityVerified ?? null,
    quarantinedTurns: Number(st?.quarantinedTurns ?? st?.backend?.quarantinedTurns ?? 0),
    kickedGroupsCount: Array.isArray(st?.kickedGroups) ? st.kickedGroups.length : Number(st?.kickedGroupsCount ?? 0),
    activePlugins: Array.isArray(st?.plugins) ? st.plugins.map((p) => p.name || p) : (st?.activePlugins ?? []),
    kbFiles: kb?.files ?? kb?.fileCount ?? null,
    kbChunks: kb?.chunks ?? kb?.chunkCount ?? null,
    webSearchProvider: ws?.provider ?? null,
  };
  console.log(JSON.stringify(summary, null, 2));
} catch (err) {
  console.log(JSON.stringify({ statusError: err?.message || 'failed' }));
}
NODE
  echo '```'
  echo ""
  echo "## 4. Recent Bridge Errors & Warnings (journalctl, last 35m)"
  echo '```'
  journalctl -u "$AGY_BRIDGE_SERVICE" --since "35 min ago" --no-pager 2>/dev/null \
    | grep -iE '\[ERROR\]|\[WARN\]|fail|error|exception|timeout|ECONN|ETIMEDOUT|429|quarantine|ambiguous|mismatch|kick|refused|abort' \
    | tail -n 40 || echo "(no recent warnings or errors)"
  echo '```'
  if [ -n "$EXTRA_LOG_FILES" ]; then
    echo ""
    echo "## 5. Extra Cron & Auxiliary Logs"
    for f in $EXTRA_LOG_FILES; do
      echo "### $(basename "$f")"
      echo '```'
      if [ -f "$f" ]; then
        tail -n 60 "$f" \
          | grep -iE 'error|fail|429|timeout|exception|fatal|restart|killed|unhealthy|reap|warn' \
          | tail -n 15 || echo "(no recent errors)"
      else
        echo "(file not found)"
      fi
      echo '```'
    done
  fi
} > "$TMP"

mv "$TMP" "$OUT"
