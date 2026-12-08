#!/usr/bin/env bash
set -euo pipefail

LABEL="com.ariadeck.web"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "AriaDeck 登录服务已停止并移除。"
echo "运行数据保留在项目的 data/ 目录中。"
