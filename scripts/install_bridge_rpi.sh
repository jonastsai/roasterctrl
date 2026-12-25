#!/usr/bin/env bash
# ==============================================================================
# Skywalker Black Knight Headless Hardware Bridge - Raspberry Pi 安裝腳本
#
# 功能：
#   1. 檢查並安裝 python3 / python3-venv（若缺漏且系統有 apt-get）
#   2. 將執行使用者加入 dialout 群組（確保 /dev/ttyUSB0 存取權限）
#   3. 可選關閉 Wi-Fi 省電模式（--disable-wifi-powersave 或 ROASTER_DISABLE_WIFI_POWERSAVE=1）
#   4. 複製 app/bridge 至 ~/roaster-bridge 並建立輕量虛擬環境（pyserial + websockets）
#   5. 建立 /etc/roaster-bridge.env（權限 640）與 systemd 服務（含 SupplementaryGroups=dialout）
#   6. 徹底停用並移除舊版 port 8600 的 roaster-console.service（system/user）與 Avahi 服務檔
#
# 用法：
#   ROASTER_CLOUD_WS_URL="wss://<your-roaster-domain>/ws/bridge" \
#   ROASTER_BRIDGE_TOKEN="<your-bridge-token>" \
#   ./scripts/install_bridge_rpi.sh [選項]
#
# 選項：
#   --ws-url <URL>             覆寫雲端 Bridge WebSocket URL
#   --serial <DEVICE>          TC4 控制器 USB 序列埠路徑（預設: /dev/ttyUSB0）
#   --safety-sec <SECONDS>     斷網加熱自動急停保護秒數（預設: 120）
#   --disable-wifi-powersave   關閉目前作用中 Wi-Fi 的省電休眠模式
#   --skip-apt                 跳過 apt-get 套件檢查與安裝
#   -h, --help                 顯示此說明
# ==============================================================================

set -euo pipefail

CLOUD_WS_URL="${ROASTER_CLOUD_WS_URL:-wss://roast.meetate.cc/ws/bridge}"
BRIDGE_TOKEN="${ROASTER_BRIDGE_TOKEN:-}"
SERIAL_PORT="${ROASTER_SERIAL_PORT:-/dev/ttyUSB0}"
SAFETY_SEC="${ROASTER_DISCONNECT_SAFETY_SEC:-120}"
DISABLE_WIFI_POWERSAVE="${ROASTER_DISABLE_WIFI_POWERSAVE:-0}"
SKIP_APT="false"

usage() {
  sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ws-url)
      CLOUD_WS_URL="$2"
      shift 2
      ;;
    --serial)
      SERIAL_PORT="$2"
      shift 2
      ;;
    --safety-sec)
      SAFETY_SEC="$2"
      shift 2
      ;;
    --disable-wifi-powersave)
      DISABLE_WIFI_POWERSAVE="1"
      shift
      ;;
    --skip-apt)
      SKIP_APT="true"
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

INSTALL_DIR="${TARGET_HOME}/roaster-bridge"
ENV_FILE="/etc/roaster-bridge.env"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -z "${BRIDGE_TOKEN}" ]] && ! ${SUDO} test -f "${ENV_FILE}"; then
  echo "[ERROR] 請先設定 ROASTER_BRIDGE_TOKEN 環境變數再執行安裝。" >&2
  echo "        範例：ROASTER_BRIDGE_TOKEN=\"<your-token>\" ./scripts/install_bridge_rpi.sh" >&2
  exit 1
fi

echo "============================================================"
echo "  黑武士 Headless Hardware Bridge - Raspberry Pi 安裝程式"
echo "============================================================"
echo "  執行使用者 : ${TARGET_USER}"
echo "  安裝目錄   : ${INSTALL_DIR}"
echo "  雲端 WSS   : ${CLOUD_WS_URL}"
echo "  序列埠路徑 : ${SERIAL_PORT}"
echo "  斷網保護   : ${SAFETY_SEC} 秒"
echo "  Wi-Fi 防休眠: $([[ "${DISABLE_WIFI_POWERSAVE}" == "1" ]] && echo "啟用" || echo "未啟用（可加 --disable-wifi-powersave）")"
echo "============================================================"
echo ""

# [1/6] 檢查 Python3 與 python3-venv
echo "[1/6] 檢查 Python3 與 python3-venv..."
VENV_READY="false"
if command -v python3 >/dev/null 2>&1 && python3 -c "import venv, ensurepip" >/dev/null 2>&1; then
  VENV_READY="true"
fi

if [[ "${VENV_READY}" != "true" ]]; then
  if [[ "${SKIP_APT}" == "false" ]] && command -v apt-get >/dev/null 2>&1; then
    echo "      偵測到缺少 python3-venv / ensurepip，正在透過 apt-get 安裝..."
    ${SUDO} apt-get update -qq
    ${SUDO} apt-get install -y -qq python3 python3-venv python3-pip
  else
    echo "[ERROR] 系統缺少 python3 或 python3-venv，請先執行：sudo apt-get install -y python3 python3-venv python3-pip" >&2
    exit 1
  fi
fi

if ! python3 -c "import venv, ensurepip" >/dev/null 2>&1; then
  echo "[ERROR] python3-venv 仍無法使用，請確認套件已正確安裝。" >&2
  exit 1
fi
echo "      Python 版本: $(python3 --version)"

# [2/6] 設定 dialout 群組權限（存取 TC4 控制器 USB 序列埠）
echo "[2/6] 設定 USB 序列埠權限 (dialout 群組)..."
if getent group dialout >/dev/null 2>&1; then
  if id -nG "${TARGET_USER}" | grep -qw dialout; then
    echo "      使用者 ${TARGET_USER} 已在 dialout 群組中。"
  else
    ${SUDO} usermod -aG dialout "${TARGET_USER}"
    echo "      已將 ${TARGET_USER} 加入 dialout 群組（systemd 亦會附加 SupplementaryGroups=dialout）。"
  fi
else
  echo "      [提示] 系統無 dialout 群組，略過群組設定。"
fi

USB_DEVS="$(ls /dev/ttyUSB* /dev/ttyACM* 2>/dev/null || true)"
if [[ -n "${USB_DEVS}" ]]; then
  echo "      偵測到 USB 序列裝置: ${USB_DEVS//$'\n'/ }"
else
  echo "      [提示] 目前尚未偵測到 /dev/ttyUSB*，接上 TC4 控制器後 Bridge 會自動重連。"
fi

# [3/6] 可選關閉 Wi-Fi 省電模式
if [[ "${DISABLE_WIFI_POWERSAVE}" == "1" ]]; then
  echo "[3/6] 關閉 Wi-Fi 省電休眠模式..."
  WIFI_CONFIGURED="false"
  if command -v nmcli >/dev/null 2>&1; then
    WIFI_CONN="$(nmcli -t -f NAME,TYPE con show --active 2>/dev/null | awk -F: '$2=="802-11-wireless"{print $1; exit}')"
    if [[ -n "${WIFI_CONN}" ]]; then
      ${SUDO} nmcli connection modify "${WIFI_CONN}" connection.autoconnect yes 802-11-wireless.powersave 2 || true
      echo "      已透過 NetworkManager 關閉 Wi-Fi (${WIFI_CONN}) 省電休眠並啟用開機自動連線。"
      WIFI_CONFIGURED="true"
    fi
  fi
  if [[ "${WIFI_CONFIGURED}" == "false" ]] && command -v iw >/dev/null 2>&1; then
    WIFI_DEV="$(iw dev 2>/dev/null | awk '$1=="Interface"{print $2; exit}')"
    if [[ -n "${WIFI_DEV}" ]]; then
      ${SUDO} iw dev "${WIFI_DEV}" set power_save off || true
      echo "      已透過 iw 關閉 ${WIFI_DEV} 省電休眠（重開機後若需永久生效建議改用 NetworkManager 設定）。"
      WIFI_CONFIGURED="true"
    fi
  fi
  if [[ "${WIFI_CONFIGURED}" == "false" ]]; then
    echo "      [提示] 未偵測到作用中 Wi-Fi 介面或 nmcli/iw，略過 Wi-Fi 省電設定。"
  fi
else
  echo "[3/6] 略過 Wi-Fi 省電設定（如需關閉省電，請加上 --disable-wifi-powersave）。"
fi

# [4/6] 複製 app/bridge 並建立輕量虛擬環境
echo "[4/6] 同步 app/bridge -> ${INSTALL_DIR} 並建立輕量虛擬環境..."
${SUDO} mkdir -p "${INSTALL_DIR}"
${SUDO} rm -rf "${INSTALL_DIR}/drivers"
${SUDO} cp "${REPO_ROOT}/app/bridge/bridge.py" "${REPO_ROOT}/app/bridge/requirements.txt" "${INSTALL_DIR}/"
${SUDO} cp -r "${REPO_ROOT}/app/bridge/drivers" "${INSTALL_DIR}/drivers"
${SUDO} find "${INSTALL_DIR}/drivers" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
${SUDO} chown -R "${TARGET_USER}:${TARGET_USER}" "${INSTALL_DIR}"

if [[ "${TARGET_USER}" == "$(id -un)" ]]; then
  ([ -d "${INSTALL_DIR}/.venv" ] || python3 -m venv "${INSTALL_DIR}/.venv")
  "${INSTALL_DIR}/.venv/bin/pip" install -q -r "${INSTALL_DIR}/requirements.txt"
else
  ${SUDO} -u "${TARGET_USER}" bash -lc "cd '${INSTALL_DIR}' && ([ -d .venv ] || python3 -m venv .venv) && .venv/bin/pip install -q -r requirements.txt"
fi

# [5/6] 寫入 /etc/roaster-bridge.env 與 systemd 服務
echo "[5/6] 設定 ${ENV_FILE} 與 /etc/systemd/system/roaster-bridge.service..."
if [[ -n "${BRIDGE_TOKEN}" ]]; then
  ${SUDO} tee "${ENV_FILE}" >/dev/null <<EOF
ROASTER_CLOUD_WS_URL=${CLOUD_WS_URL}
ROASTER_BRIDGE_TOKEN=${BRIDGE_TOKEN}
ROASTER_SERIAL_PORT=${SERIAL_PORT}
ROASTER_DISCONNECT_SAFETY_SEC=${SAFETY_SEC}
EOF
  ${SUDO} chown "root:${TARGET_USER}" "${ENV_FILE}"
  ${SUDO} chmod 640 "${ENV_FILE}"
else
  echo "      未指定 ROASTER_BRIDGE_TOKEN，保留既有 ${ENV_FILE} 設定。"
fi

${SUDO} tee /etc/systemd/system/roaster-bridge.service >/dev/null <<EOF
[Unit]
Description=Skywalker Black Knight Hardware Bridge (Cloudflare WSS)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${TARGET_USER}
SupplementaryGroups=dialout
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
Environment=PYTHONUNBUFFERED=1
ExecStart=${INSTALL_DIR}/.venv/bin/python3 ${INSTALL_DIR}/bridge.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# [6/6] 徹底清理舊版 port-8600 roaster-console 服務與 Avahi 檔，並啟動新版 Bridge
echo "[6/6] 徹底清理舊版 roaster-console 殘留服務並啟動 roaster-bridge.service..."
# 6a. System-level legacy service
if ${SUDO} test -f /etc/systemd/system/roaster-console.service \
  || ${SUDO} systemctl is-active --quiet roaster-console.service 2>/dev/null \
  || ${SUDO} systemctl is-enabled --quiet roaster-console.service 2>/dev/null; then
  ${SUDO} systemctl stop roaster-console.service 2>/dev/null || true
  ${SUDO} systemctl disable roaster-console.service 2>/dev/null || true
  ${SUDO} rm -f /etc/systemd/system/roaster-console.service
  echo "      已移除舊版 system-level 服務: /etc/systemd/system/roaster-console.service"
fi

# 6b. User-level legacy service
USER_UNIT="${TARGET_HOME}/.config/systemd/user/roaster-console.service"
if [[ -f "${USER_UNIT}" ]] || [[ -L "${TARGET_HOME}/.config/systemd/user/default.target.wants/roaster-console.service" ]]; then
  if [[ "${TARGET_USER}" == "$(id -un)" ]]; then
    systemctl --user stop roaster-console.service 2>/dev/null || true
    systemctl --user disable roaster-console.service 2>/dev/null || true
  else
    ${SUDO} -u "${TARGET_USER}" systemctl --user stop roaster-console.service 2>/dev/null || true
    ${SUDO} -u "${TARGET_USER}" systemctl --user disable roaster-console.service 2>/dev/null || true
  fi
  ${SUDO} rm -f "${USER_UNIT}" "${TARGET_HOME}/.config/systemd/user/default.target.wants/roaster-console.service"
  if [[ "${TARGET_USER}" == "$(id -un)" ]]; then
    systemctl --user daemon-reload 2>/dev/null || true
  else
    ${SUDO} -u "${TARGET_USER}" systemctl --user daemon-reload 2>/dev/null || true
  fi
  echo "      已移除舊版 user-level 服務: ${USER_UNIT}"
fi

# 6c. Legacy Avahi mDNS service file
if ${SUDO} test -f /etc/avahi/services/roaster-console.service; then
  ${SUDO} rm -f /etc/avahi/services/roaster-console.service
  ${SUDO} systemctl reload-or-restart avahi-daemon 2>/dev/null || true
  echo "      已移除舊版 Avahi 服務檔: /etc/avahi/services/roaster-console.service"
fi

${SUDO} systemctl daemon-reload
${SUDO} systemctl enable roaster-bridge.service
${SUDO} systemctl restart roaster-bridge.service
sleep 3
${SUDO} systemctl status roaster-bridge.service --no-pager -l
