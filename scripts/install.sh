#!/bin/sh
# Installs or reinstalls the worker as a LaunchAgent and serves it on the tailnet.
# Run from the logged-in desktop session: the worker calls `claude`, which needs the login keychain.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PLIST="$HOME/Library/LaunchAgents/com.secondbrain.worker.plist"
TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale

cd "$ROOT"
pnpm install --frozen-lockfile
mkdir -p data/logs
[ -f .env ] || { echo "missing .env (see docs/setup.md)"; exit 1; }

sed -e "s#__ROOT__#$ROOT#g" -e "s#__HOME__#$HOME#g" -e "s#__NODE__#$(command -v node)#g" \
	launchd/com.secondbrain.worker.plist.template > "$PLIST"
launchctl bootout "gui/$(id -u)/com.secondbrain.worker" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

PORT=$(grep -E '^\s+port:' config/brain.yaml | awk '{print $2}')
"$TS" serve --bg --https=10000 "http://127.0.0.1:$PORT"
echo "installed; app at $(grep publicUrl config/brain.yaml | awk '{print $2}')"
