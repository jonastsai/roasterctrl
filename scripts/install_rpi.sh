#!/usr/bin/env bash
# ==============================================================================
# Skywalker Roaster Console (黑武士烘豆機控制台) - Raspberry Pi 環境安裝腳本
#
# 功能：
#   1. 安裝系統必要套件 (python3, python3-venv, python3-pip, curl, avahi-daemon)
#   2. 將使用者加入 dialout 群組以存取 USB 序列埠 (/dev/ttyUSB0)
#   3. 設定固定 mDNS 主機名 (roaster.local)、雙網卡無衝突設定與關閉 Wi-Fi 省電
#   4. 建立 Python 虛擬環境 (app/.venv) 並安裝 requirements.txt
#   5. 建立並啟動 systemd 開機自啟動服務 (預設 port 8600，衝突自動 +100)
#   6. 驗證 HTTP API 與 mDNS 狀態並顯示連線網址
#
# 用法：
#   ./scripts/install_rpi.sh [選項]
#
# 選項：
#   --port <PORT>            Web 服務起始埠號，若衝突將自動 +100 (預設: 8600)
#   --hostname <NAME>        設定 mDNS 固定主機名，區網以 <NAME>.local 連線 (預設: roaster)
#   --serial <DEVICE>        模組 B USB 序列埠路徑 (預設: /dev/ttyUSB0)
#   --mode <hardware|simulator> 啟動預設模式 (預設: hardware)
#   --no-service             僅安裝 Python 環境，不安裝 systemd 服務
#   --skip-mdns              跳過修改主機名與 Avahi mDNS 設定
#   --skip-apt               跳過 apt-get update / install
#   -h, --help               顯示此說明
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
APP_DIR="${REPO_DIR}/app"
VENV_DIR="${APP_DIR}/.venv"
SERVICE_NAME="roaster-console"

PORT="8600"
MDNS_HOST="roaster"
SERIAL_PORT="/dev/ttyUSB0"
DEFAULT_MODE="hardware"
INSTALL_SERVICE="true"
SKIP_MDNS="false"
SKIP_APT="false"

usage() {
  sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      PORT="$2"
      shift 2
      ;;
    --hostname)
      MDNS_HOST="$2"
      shift 2
      ;;
    --serial)
      SERIAL_PORT="$2"
      shift 2
      ;;
    --mode)
      DEFAULT_MODE="$2"
      if [[ "$DEFAULT_MODE" != "hardware" && "$DEFAULT_MODE" != "simulator" ]]; then
        echo "[ERROR] --mode 必須是 hardware 或 simulator" >&2
        exit 1
      fi
      shift 2
      ;;
    --no-service)
      INSTALL_SERVICE="false"
      shift
      ;;
    --skip-mdns)
      SKIP_MDNS="true"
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
  RUN_USER="${SUDO_USER:-root}"
  SUDO=""
else
  RUN_USER="$(id -un)"
  SUDO="sudo"
fi

echo "============================================================"
echo "  黑武士烘豆機控制台 (Skywalker Roaster Console) RPI 安裝程式"
echo "============================================================"
echo "  專案目錄   : ${REPO_DIR}"
echo "  執行使用者 : ${RUN_USER}"
echo "  服務埠號   : ${PORT} (衝突自動 +100)"
echo "  固定網域   : http://${MDNS_HOST}.local:${PORT}"
echo "  序列埠路徑 : ${SERIAL_PORT}"
echo "  預設模式   : ${DEFAULT_MODE}"
echo "============================================================"
echo ""

# 1. 安裝系統套件
if [[ "${SKIP_APT}" == "false" ]]; then
  if command -v apt-get >/dev/null 2>&1; then
    echo "[1/6] 安裝系統相依套件 (python3, python3-venv, python3-pip, curl, avahi-daemon)..."
    ${SUDO} apt-get update -qq
    ${SUDO} apt-get install -y -qq python3 python3-venv python3-pip curl avahi-daemon avahi-utils
  else
    echo "[1/6] 找不到 apt-get，請確認系統已安裝 python3、venv、pip 與 avahi-daemon。"
  fi
else
  echo "[1/6] 已跳過 apt 套件安裝 (--skip-apt)。"
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "[ERROR] 找不到 python3，請先安裝 Python 3.9+。" >&2
  exit 1
fi
echo "      Python 版本: $(python3 --version)"

# 2. 序列埠權限設定 (dialout)
echo "[2/6] 設定 USB 序列埠權限 (dialout 群組)..."
if getent group dialout >/dev/null 2>&1; then
  if id -nG "${RUN_USER}" | grep -qw dialout; then
    echo "      使用者 ${RUN_USER} 已在 dialout 群組中。"
  else
    ${SUDO} usermod -aG dialout "${RUN_USER}"
    echo "      已將 ${RUN_USER} 加入 dialout 群組（若手動執行程式請重新登入生效；systemd 服務已自動附加群組權限）。"
  fi
fi

# 檢查目前偵測到的 USB 序列埠
USB_DEVS="$(ls /dev/ttyUSB* /dev/ttyACM* 2>/dev/null || true)"
if [[ -n "${USB_DEVS}" ]]; then
  echo "      偵測到 USB 序列裝置: ${USB_DEVS//$'\n'/ }"
else
  echo "      [提示] 目前尚未偵測到 /dev/ttyUSB*，接上模組 B 後即可於網頁端點選重新連線。"
fi

# 3. 設定固定 mDNS 主機名 (roaster.local)、雙網卡防衝突與 Wi-Fi 穩定化
if [[ "${SKIP_MDNS}" == "false" ]]; then
  echo "[3/6] 設定區網固定名稱 (${MDNS_HOST}.local) 與 Wi-Fi 防休眠..."
  if command -v hostnamectl >/dev/null 2>&1; then
    ${SUDO} hostnamectl set-hostname "${MDNS_HOST}" || true
  fi
  if grep -q '^127\.0\.1\.1' /etc/hosts 2>/dev/null; then
    ${SUDO} sed -i "s/^127\.0\.1\.1.*/127.0.1.1\t${MDNS_HOST}/" /etc/hosts
  else
    echo -e "127.0.1.1\t${MDNS_HOST}" | ${SUDO} tee -a /etc/hosts >/dev/null
  fi

  if [[ -d /etc/avahi ]]; then
    ${SUDO} tee /etc/avahi/avahi-daemon.conf >/dev/null <<EOF
[server]
host-name=${MDNS_HOST}
domain-name=local
use-ipv4=yes
use-ipv6=no
allow-interfaces=wlan0,eth0
ratelimit-interval-usec=1000000
ratelimit-burst=1000

[wide-area]
enable-wide-area=no

[publish]
publish-addresses=yes
publish-hinfo=no
publish-workstation=no
publish-domain=yes

[reflector]
enable-reflector=no

[rlimits]
EOF
    ${SUDO} mkdir -p /etc/avahi/services
    ${SUDO} touch /etc/avahi/services/roaster-console.service
    ${SUDO} chown "${RUN_USER}:${RUN_USER}" /etc/avahi/services/roaster-console.service
    ${SUDO} systemctl enable avahi-daemon >/dev/null 2>&1 || true
    ${SUDO} systemctl restart avahi-daemon || true
  fi

  # 關閉 Wi-Fi 省電並開啟自動連線（陽台無線使用更穩定）
  if command -v nmcli >/dev/null 2>&1; then
    WIFI_CONN="$(nmcli -t -f NAME,TYPE con show --active 2>/dev/null | awk -F: '$2=="802-11-wireless"{print $1; exit}')"
    if [[ -n "${WIFI_CONN}" ]]; then
      ${SUDO} nmcli connection modify "${WIFI_CONN}" connection.autoconnect yes 802-11-wireless.powersave 2 || true
      echo "      已關閉 Wi-Fi (${WIFI_CONN}) 省電休眠並啟用開機自動連線。"
    fi
  fi
else
  echo "[3/6] 已跳過 mDNS 主機名設定 (--skip-mdns)。"
fi

# 4. 建立資料目錄與 Python 虛擬環境
echo "[4/6] 建立 Python 虛擬環境並安裝依賴套件..."
mkdir -p "${APP_DIR}/data"
if [[ ! -d "${VENV_DIR}" ]]; then
  python3 -m venv "${VENV_DIR}"
fi
"${VENV_DIR}/bin/pip" install --quiet --upgrade pip
"${VENV_DIR}/bin/pip" install --quiet -r "${APP_DIR}/requirements.txt"
echo "      虛擬環境與套件安裝完成: ${VENV_DIR}"

# 5. 安裝並啟動 systemd 服務
if [[ "${INSTALL_SERVICE}" == "true" ]]; then
  echo "[5/6] 建立並啟用 systemd 開機自啟動服務 (${SERVICE_NAME}.service)..."

  # 若先前有安裝 user-level 服務，先停用避免佔用相同埠號
  if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet "${SERVICE_NAME}.service" 2>/dev/null; then
    echo "      偵測到舊版 user-level 服務，先停用避免埠號衝突..."
    systemctl --user stop "${SERVICE_NAME}.service" || true
    systemctl --user disable "${SERVICE_NAME}.service" || true
  fi

  UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
  ${SUDO} touch /etc/avahi/services/roaster-console.service 2>/dev/null || true
  ${SUDO} chown "${RUN_USER}:${RUN_USER}" /etc/avahi/services/roaster-console.service 2>/dev/null || true

  ${SUDO} tee "${UNIT_PATH}" >/dev/null <<EOF
[Unit]
Description=Skywalker Roaster Web Console (黑武士烘豆機控制台)
After=network-online.target avahi-daemon.service
Wants=network-online.target avahi-daemon.service

[Service]
Type=simple
User=${RUN_USER}
SupplementaryGroups=dialout
WorkingDirectory=${APP_DIR}
ExecStart=${VENV_DIR}/bin/python3 ${APP_DIR}/run_server.py
Restart=always
RestartSec=3
Environment=ROASTER_BASE_PORT=${PORT}
Environment=ROASTER_PORT_STEP=100
Environment=ROASTER_SERIAL_PORT=${SERIAL_PORT}
Environment=ROASTER_DEFAULT_MODE=${DEFAULT_MODE}
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
EOF

  ${SUDO} systemctl daemon-reload
  ${SUDO} systemctl enable "${SERVICE_NAME}.service"
  ${SUDO} systemctl restart "${SERVICE_NAME}.service"

  # 6. 健康檢查（讀取實際自動分配之埠號）
  echo "[6/6] 驗證服務啟動狀態..."
  HEALTH_OK="false"
  ACTIVE_PORT="${PORT}"
  for _ in $(seq 1 18); do
    if [[ -f "${APP_DIR}/data/active_port" ]]; then
      ACTIVE_PORT="$(cat "${APP_DIR}/data/active_port" 2>/dev/null || echo "${PORT}")"
    fi
    if curl -sf "http://127.0.0.1:${ACTIVE_PORT}/api/state" >/dev/null 2>&1; then
      HEALTH_OK="true"
      break
    fi
    sleep 1
  done

  if [[ "${HEALTH_OK}" == "true" ]]; then
    LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
    echo ""
    echo "============================================================"
    echo "  ✅ 安裝並啟動成功！"
    echo "  固定網址 : http://$(hostname).local:${ACTIVE_PORT}"
    echo "  本機網址 : http://127.0.0.1:${ACTIVE_PORT}"
    if [[ -n "${LAN_IP}" ]]; then
      echo "  區網網址 : http://${LAN_IP}:${ACTIVE_PORT}"
    fi
    echo ""
    echo "  常用服務管理指令："
    echo "    查看狀態 : sudo systemctl status ${SERVICE_NAME}"
    echo "    查看日誌 : journalctl -u ${SERVICE_NAME} -f"
    echo "    重新啟動 : sudo systemctl restart ${SERVICE_NAME}"
    echo "    停止服務 : sudo systemctl stop ${SERVICE_NAME}"
    echo "============================================================"
  else
    echo "[ERROR] 服務未在預期時間內回應，請執行以下指令查看日誌：" >&2
    echo "        journalctl -u ${SERVICE_NAME} -n 50 --no-pager" >&2
    exit 1
  fi
else
  echo "[4/5] 已跳過 systemd 服務安裝 (--no-service)。"
  echo "[5/5] 完成！可使用以下指令手動啟動："
  echo "      ./scripts/run_dev.sh --port ${PORT}"
fi
