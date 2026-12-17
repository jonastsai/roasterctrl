#!/usr/bin/env bash
# ==============================================================================
# Skywalker Roaster Console - 移除 systemd 服務腳本
#
# 用法：
#   ./scripts/uninstall_rpi.sh          # 移除服務，保留烘焙資料庫 (app/data)
#   ./scripts/uninstall_rpi.sh --purge  # 移除服務並刪除虛擬環境 (app/.venv)
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_NAME="roaster-console"
PURGE="false"

if [[ "${1:-}" == "--purge" ]]; then
  PURGE="true"
fi

if [[ "${EUID}" -eq 0 ]]; then
  SUDO=""
else
  SUDO="sudo"
fi

echo "正在停止並移除 ${SERVICE_NAME} 服務..."

if [[ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]]; then
  ${SUDO} systemctl stop "${SERVICE_NAME}.service" 2>/dev/null || true
  ${SUDO} systemctl disable "${SERVICE_NAME}.service" 2>/dev/null || true
  ${SUDO} rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
  ${SUDO} systemctl daemon-reload
  echo "已移除 system-level 服務: /etc/systemd/system/${SERVICE_NAME}.service"
fi

if [[ -f "${HOME}/.config/systemd/user/${SERVICE_NAME}.service" ]]; then
  systemctl --user stop "${SERVICE_NAME}.service" 2>/dev/null || true
  systemctl --user disable "${SERVICE_NAME}.service" 2>/dev/null || true
  rm -f "${HOME}/.config/systemd/user/${SERVICE_NAME}.service"
  systemctl --user daemon-reload 2>/dev/null || true
  echo "已移除 user-level 服務: ~/.config/systemd/user/${SERVICE_NAME}.service"
fi

if [[ -f "/etc/avahi/services/${SERVICE_NAME}.service" ]]; then
  ${SUDO} rm -f "/etc/avahi/services/${SERVICE_NAME}.service"
  echo "已移除 Avahi mDNS 服務設定: /etc/avahi/services/${SERVICE_NAME}.service"
fi

if [[ "${PURGE}" == "true" ]]; then
  rm -rf "${REPO_DIR}/app/.venv"
  echo "已刪除 Python 虛擬環境 (${REPO_DIR}/app/.venv)。"
fi

echo "✅ 移除完成。（烘焙歷史資料 ${REPO_DIR}/app/data 仍已保留）"
