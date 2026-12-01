#!/usr/bin/env bash
# Installs (or removes) a macOS launchd agent that runs Vault Discovery at login and restarts it if it stops.
#   scripts/install-launchd.sh "$HOME/Documents/MyVault"        install / update
#   scripts/install-launchd.sh --uninstall                      remove
#   scripts/install-launchd.sh --print "<vault>"                print the plist, change nothing
# Optional env when installing: PORT, ALLOWED_HOSTS (e.g. my-mac.tailnet.ts.net), HOST.
set -euo pipefail

LABEL="com.vault-discovery"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Library/Logs/vault-discovery"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOMAIN="gui/$(id -u)"

esc() { local s=$1; s=${s//&/&amp;}; s=${s//</&lt;}; s=${s//>/&gt;}; printf '%s' "$s"; }

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL. Your token and vault are untouched."
  exit 0
fi

PRINT=0
if [[ "${1:-}" == "--print" ]]; then PRINT=1; shift; fi
VAULT="${1:-}"
[[ -n "$VAULT" && -d "$VAULT" ]] || { echo "Usage: $0 [--print] /path/to/your/vault   (folder must exist)" >&2; exit 1; }
VAULT="$(cd "$VAULT" && pwd)"
NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || { echo "node not found on PATH. Install Node 20+ first (https://nodejs.org or 'brew install node')." >&2; exit 1; }
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "Node 20+ required (found $("$NODE" -v))." >&2; exit 1; }

PORT="${PORT:-47821}"
plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$(esc "$NODE")</string><string>$(esc "$APP_DIR/server.mjs")</string></array>
  <key>WorkingDirectory</key><string>$(esc "$APP_DIR")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>VAULT_PATH</key><string>$(esc "$VAULT")</string>
    <key>PORT</key><string>$(esc "$PORT")</string>
    <key>HOST</key><string>$(esc "${HOST:-127.0.0.1}")</string>
    <key>ALLOWED_HOSTS</key><string>$(esc "${ALLOWED_HOSTS:-}")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(esc "$LOGDIR/out.log")</string>
  <key>StandardErrorPath</key><string>$(esc "$LOGDIR/err.log")</string>
</dict>
</plist>
PLIST
}

if (( PRINT )); then plist; exit 0; fi

mkdir -p "$LOGDIR" "$(dirname "$PLIST")"
plist > "$PLIST"
chmod 644 "$PLIST"
loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }
# Unload any previous copy and wait until launchd has really let go of it; bootstrapping too early fails with
# "Bootstrap failed: 5: Input/output error".
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in $(seq 1 20); do loaded || break; sleep 0.5; done
STARTED=0
for _ in 1 2 3 4 5; do
  if launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null; then STARTED=1; break; fi
  sleep 2
done
if (( ! STARTED )); then
  echo "launchctl bootstrap kept failing; trying the older load method..." >&2
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load -w "$PLIST" || { echo "Could not load the agent. Try: launchctl bootout $DOMAIN/$LABEL; sleep 3; launchctl bootstrap $DOMAIN $PLIST" >&2; exit 1; }
fi
launchctl kickstart -k "$DOMAIN/$LABEL" 2>/dev/null || true

TOKEN_FILE="${VAULT_TOKEN_FILE:-$HOME/.config/vault-discovery/token}"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && { UP=1; break; }; sleep 1
done
if [[ "${UP:-0}" == 1 ]]; then
  TOKEN="$(cat "$TOKEN_FILE" 2>/dev/null || true)"
  echo "Running: http://localhost:$PORT"
  if [[ -n "$TOKEN" ]]; then
    LINK="http://localhost:$PORT/#token=$TOKEN"
    echo "Sign-in link (stores the token in that browser, then hides it): $LINK"
    echo "Token, for your password manager: $TOKEN"
    [[ -z "${NO_OPEN:-}" ]] && command -v open >/dev/null && open "$LINK"
  else
    echo "Access token: see $TOKEN_FILE"
  fi
  echo "Logs: $LOGDIR   Remove: $0 --uninstall"
else
  echo "Installed, but it is not answering on port $PORT. Check: tail $LOGDIR/err.log $LOGDIR/out.log" >&2
  echo "If the vault is in Documents/Desktop/iCloud, macOS may be blocking node: see README 'Auto-start'." >&2
  exit 1
fi
