#!/usr/bin/env bash
# ==============================================================================
# Skywalker Roaster - 移除 Raspberry Pi 服務腳本（同時支援舊版與新版）
#
# 功能：
#   - 停用並移除新版 Headless Bridge 服務：/etc/systemd/system/roaster-bridge.service
#   - 停用並移除舊版 port 8600 服務：
#       * /etc/systemd/system/roaster-console.service
#       * ~/.config/systemd/user/roaster-console.service
#       * /etc/avahi/services/roaster-console.service
#
# 用法：
#   ./scripts/uninstall_rpi.sh                # 同時移除新版 Bridge 與舊版 Console 服務（保留憑證與歷史資料）
#   ./scripts/uninstall_rpi.sh --legacy-only  # 僅移除舊版 roaster-console 服務與 Avahi 檔
#   ./scripts/uninstall_rpi.sh --bridge-only  # 僅移除新版 roaster-bridge 服務
#   ./scripts/uninstall_rpi.sh --purge        # 同時刪除 /etc/roaster-bridge.env 與 Python 虛擬環境 (.venv)
#   ./scripts/uninstall_rpi.sh -h | --help    # 顯示此說明
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

REMOVE_LEGACY="true"
REMOVE_BRIDGE="true"
PURGE="false"

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --legacy-only)
      REMOVE_LEGACY="true"
      REMOVE_BRIDGE="false"
      shift
      ;;
    --bridge-only)
      REMOVE_LEGACY="false"
      REMOVE_BRIDGE="true"
      shift
      ;;
    --purge)
      PURGE="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[ERROR] 未知參數: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -eq 0 ]]; then
  TARGET_USER="${SUDO_USER:-root}"
  SUDO=""
else
  TARGET_USER="$(id -un)"
  SUDO="sudo"
fi

TARGET_HOME="$(getent passwd "${TARGET_USER}" 2>/dev/null | cut -d: -f6 || true)"
if [[ -z "${TARGET_HOME}" ]]; then
  if [[ "${TARGET_USER}" == "root" ]]; then
    TARGET_HOME="/root"
  else
    TARGET_HOME="/home/${TARGET_USER}"
  fi
fi

BRIDGE_DIR="${TARGET_HOME}/roaster-bridge"
SYSTEMD_RELOAD_NEEDED="false"

# 1. 移除新版 roaster-bridge.service
if [[ "${REMOVE_BRIDGE}" == "true" ]]; then
  echo "正在檢查並移除新版服務 (roaster-bridge.service)..."
  if ${SUDO} test -f /etc/systemd/system/roaster-bridge.service \
    || ${SUDO} systemctl is-active --quiet roaster-bridge.service 2>/dev/null \
    || ${SUDO} systemctl is-enabled --quiet roaster-bridge.service 2>/dev/null; then
    ${SUDO} systemctl stop roaster-bridge.service 2>/dev/null || true
    ${SUDO} systemctl disable roaster-bridge.service 2>/dev/null || true
    ${SUDO} rm -f /etc/systemd/system/roaster-bridge.service
    SYSTEMD_RELOAD_NEEDED="true"
    echo "  已移除 system-level 服務: /etc/systemd/system/roaster-bridge.service"
  else
    echo "  未安裝 roaster-bridge.service，略過。"
  fi
fi

# 2. 移除舊版 roaster-console.service（system / user）與 Avahi 服務檔
if [[ "${REMOVE_LEGACY}" == "true" ]]; then
  echo "正在檢查並移除舊版服務 (roaster-console.service 與 Avahi 設定)..."
  if ${SUDO} test -f /etc/systemd/system/roaster-console.service \
    || ${SUDO} systemctl is-active --quiet roaster-console.service 2>/dev/null \
    || ${SUDO} systemctl is-enabled --quiet roaster-console.service 2>/dev/null; then
    ${SUDO} systemctl stop roaster-console.service 2>/dev/null || true
    ${SUDO} systemctl disable roaster-console.service 2>/dev/null || true
    ${SUDO} rm -f /etc/systemd/system/roaster-console.service
    SYSTEMD_RELOAD_NEEDED="true"
    echo "  已移除舊版 system-level 服務: /etc/systemd/system/roaster-console.service"
  fi

  USER_UNIT="${TARGET_HOME}/.config/systemd/user/roaster-console.service"
  USER_WANT="${TARGET_HOME}/.config/systemd/user/default.target.wants/roaster-console.service"
  if [[ -f "${USER_UNIT}" || -L "${USER_WANT}" ]]; then
    if [[ "${TARGET_USER}" == "$(id -un)" ]]; then
      systemctl --user stop roaster-console.service 2>/dev/null || true
      systemctl --user disable roaster-console.service 2>/dev/null || true
    else
      ${SUDO} -u "${TARGET_USER}" systemctl --user stop roaster-console.service 2>/dev/null || true
      ${SUDO} -u "${TARGET_USER}" systemctl --user disable roaster-console.service 2>/dev/null || true
    fi
    ${SUDO} rm -f "${USER_UNIT}" "${USER_WANT}"
    if [[ "${TARGET_USER}" == "$(id -un)" ]]; then
      systemctl --user daemon-reload 2>/dev/null || true
    else
      ${SUDO} -u "${TARGET_USER}" systemctl --user daemon-reload 2>/dev/null || true
    fi
    echo "  已移除舊版 user-level 服務: ${USER_UNIT}"
  fi

  if ${SUDO} test -f /etc/avahi/services/roaster-console.service; then
    ${SUDO} rm -f /etc/avahi/services/roaster-console.service
    ${SUDO} systemctl reload-or-restart avahi-daemon 2>/dev/null || true
    echo "  已移除舊版 Avahi mDNS 服務設定: /etc/avahi/services/roaster-console.service"
  fi
fi

if [[ "${SYSTEMD_RELOAD_NEEDED}" == "true" ]]; then
  ${SUDO} systemctl daemon-reload
fi

# 3. 選擇性深度清理 (--purge)
if [[ "${PURGE}" == "true" ]]; then
  if [[ "${REMOVE_BRIDGE}" == "true" ]]; then
    if ${SUDO} test -f /etc/roaster-bridge.env; then
      ${SUDO} rm -f /etc/roaster-bridge.env
      echo "  已刪除環境設定檔: /etc/roaster-bridge.env"
    fi
    if [[ -d "${BRIDGE_DIR}/.venv" ]]; then
      ${SUDO} rm -rf "${BRIDGE_DIR}/.venv"
      echo "  已刪除 Bridge 虛擬環境: ${BRIDGE_DIR}/.venv"
    fi
  fi
  if [[ "${REMOVE_LEGACY}" == "true" && -d "${REPO_DIR}/app/.venv" ]]; then
    rm -rf "${REPO_DIR}/app/.venv"
    echo "  已刪除舊版虛擬環境: ${REPO_DIR}/app/.venv"
  fi
fi

echo "✅ 移除完成。（雲端 D1 資料、本機 pending_roasts.json 暫存與舊版 app/data 皆未刪除）"
