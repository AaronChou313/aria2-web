#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.ariadeck.web"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_BIN="$(command -v node || true)"
ARIA2_BIN="$(command -v aria2c || true)"

if [[ -z "$NODE_BIN" ]]; then
  echo "找不到 node，请先安装 Node.js 20.12+。" >&2
  exit 1
fi
if [[ -z "$ARIA2_BIN" ]]; then
  echo "找不到 aria2c，请先安装 aria2 并确保它在 PATH 中。" >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data"
NODE_DIR="$(dirname "$NODE_BIN")"
ARIA2_DIR="$(dirname "$ARIA2_BIN")"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$ROOT/server.mjs</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$NODE_DIR:$ARIA2_DIR:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>ARIA2_BIN</key>
    <string>$ARIA2_BIN</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$ROOT/data/server.log</string>
  <key>StandardErrorPath</key>
  <string>$ROOT/data/server.log</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl enable "gui/$(id -u)/$LABEL"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

sleep 1
echo "AriaDeck 已安装为登录服务：$LABEL"
echo "配置文件：$PLIST"
echo "日志：$ROOT/data/server.log"
echo "停止：launchctl bootout gui/$(id -u)/$LABEL"
