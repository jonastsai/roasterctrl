#!/usr/bin/env bash
# ==============================================================================
# Skywalker Black Knight Hardware Bridge - 遠端安全更新部署腳本（SSH Key + rsync）
#
# 特點：
#   - 零明文密碼、強制驗證 SSH 主機金鑰（known_hosts），完全依賴本機 SSH Key
#   - 以 rsync 僅同步 app/bridge/ 核心程式碼（排除 .venv、__pycache__、deploy_bridge.py、pending_roasts.json）
#   - 若遠端 /etc/roaster-bridge.env 已存在則預設保留不覆寫（保護既有憑證）
#   - 透過標準輸入 (stdin) 安全寫入環境檔，避免 Token 出現在遠端行程指令列
#
# 環境變數：
#   RPI_HOST                      (必填) Raspberry Pi IP 或主機名，例如 192.168.1.50 或 roaster.local
#   RPI_USER                      (選填) SSH 登入帳號（預設: pi）
#   RPI_SSH_PORT                  (選填) SSH 連接埠（預設: 22）
#   RPI_REMOTE_DIR                (選填) 遠端安裝目錄（預設: ~/roaster-bridge）
#   ROASTER_BRIDGE_TOKEN          (選填) 若遠端尚未建立 /etc/roaster-bridge.env 時用以建立；若已存在則不覆寫
#   ROASTER_CLOUD_WS_URL          (選填) 僅於新建/覆寫 env 時使用（預設: wss://roast.meetate.cc/ws/bridge）
#   ROASTER_SERIAL_PORT           (選填) 僅於新建/覆寫 env 時使用（預設: /dev/ttyUSB0）
#   ROASTER_DISCONNECT_SAFETY_SEC (選填) 僅於新建/覆寫 env 時使用（預設: 120）
#   ROASTER_OVERWRITE_ENV         (選填) 設為 1 時才允許覆寫既有的 /etc/roaster-bridge.env（預設: 0）
#
# 用法：
#   RPI_HOST="roaster.local" RPI_USER="pi" ./scripts/deploy_bridge_remote.sh
#   ./scripts/deploy_bridge_remote.sh --host 192.168.1.50 --user pi
# ==============================================================================

set -euo pipefail

RPI_HOST="${RPI_HOST:-}"
RPI_USER="${RPI_USER:-pi}"
RPI_SSH_PORT="${RPI_SSH_PORT:-22}"
RPI_REMOTE_DIR="${RPI_REMOTE_DIR:-~/roaster-bridge}"
BRIDGE_TOKEN="${ROASTER_BRIDGE_TOKEN:-}"
CLOUD_WS_URL="${ROASTER_CLOUD_WS_URL:-wss://roast.meetate.cc/ws/bridge}"
SERIAL_PORT="${ROASTER_SERIAL_PORT:-/dev/ttyUSB0}"
SAFETY_SEC="${ROASTER_DISCONNECT_SAFETY_SEC:-120}"
OVERWRITE_ENV="${ROASTER_OVERWRITE_ENV:-0}"

usage() {
  sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      RPI_HOST="$2"
      shift 2
      ;;
    --user)
      RPI_USER="$2"
      shift 2
      ;;
    --port)
      RPI_SSH_PORT="$2"
      shift 2
      ;;
    --remote-dir)
      RPI_REMOTE_DIR="$2"
      shift 2
      ;;
    --overwrite-env)
      OVERWRITE_ENV="1"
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

if [[ -z "${RPI_HOST}" ]]; then
  echo "[ERROR] 請設定 RPI_HOST 環境變數或傳入 --host <IP/hostname>。" >&2
  echo "        範例：RPI_HOST=\"roaster.local\" RPI_USER=\"pi\" ./scripts/deploy_bridge_remote.sh" >&2
  exit 1
fi

for cmd in ssh rsync; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "[ERROR] 找不到必要指令 '${cmd}'，請先安裝後再試。" >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
BRIDGE_SRC="${REPO_ROOT}/app/bridge"

if [[ ! -f "${BRIDGE_SRC}/bridge.py" ]]; then
  echo "[ERROR] 找不到 ${BRIDGE_SRC}/bridge.py，請確認於專案目錄內執行。" >&2
  exit 1
fi

SSH_TARGET="${RPI_USER}@${RPI_HOST}"
SSH_OPTS=(-p "${RPI_SSH_PORT}")

echo "============================================================"
echo "  黑武士 Hardware Bridge 遠端安全更新（SSH Key + rsync）"
echo "============================================================"
echo "  目標主機   : ${SSH_TARGET}:${RPI_SSH_PORT}"
echo "  遠端目錄   : ${RPI_REMOTE_DIR}"
echo "  覆寫 Env   : $([[ "${OVERWRITE_ENV}" == "1" ]] && echo "是 (--overwrite-env)" || echo "否（若已存在 /etc/roaster-bridge.env 則保留）")"
echo "============================================================"
echo ""

# [1/4] 確保遠端目錄存在並以 rsync 同步 app/bridge/
echo "[1/4] 透過 rsync 同步 app/bridge/ 至 ${SSH_TARGET}:${RPI_REMOTE_DIR} ..."
ssh "${SSH_OPTS[@]}" "${SSH_TARGET}" "mkdir -p ${RPI_REMOTE_DIR}"
rsync -az --delete \
  --exclude='.venv/' \
  --exclude='__pycache__/' \
  --exclude='*.pyc' \
  --exclude='deploy_bridge.py' \
  --exclude='pending_roasts.json' \
  --exclude='.env' \
  --exclude='.env.*' \
  -e "ssh -p ${RPI_SSH_PORT}" \
  "${BRIDGE_SRC}/" \
  "${SSH_TARGET}:${RPI_REMOTE_DIR}/"

# [2/4] 檢查遠端 Python 虛擬環境並更新依賴
echo "[2/4] 更新遠端虛擬環境套件 (requirements.txt)..."
ssh "${SSH_OPTS[@]}" "${SSH_TARGET}" "bash -lc '
  set -euo pipefail
  cd ${RPI_REMOTE_DIR}
  if [[ ! -d .venv ]]; then
    python3 -m venv .venv
  fi
  .venv/bin/pip install -q -r requirements.txt
'"

# [3/4] 檢查 /etc/roaster-bridge.env（已存在預設不覆寫）
echo "[3/4] 檢查遠端 /etc/roaster-bridge.env 設定..."
ENV_EXISTS="$(ssh "${SSH_OPTS[@]}" "${SSH_TARGET}" "if sudo test -f /etc/roaster-bridge.env; then echo yes; else echo no; fi")"

if [[ "${ENV_EXISTS}" == "yes" && "${OVERWRITE_ENV}" != "1" ]]; then
  echo "      偵測到遠端已存在 /etc/roaster-bridge.env，保留既有設定不覆寫。"
elif [[ -n "${BRIDGE_TOKEN}" ]]; then
  echo "      正在安全寫入 /etc/roaster-bridge.env（權限 640）..."
  printf 'ROASTER_CLOUD_WS_URL=%s\nROASTER_BRIDGE_TOKEN=%s\nROASTER_SERIAL_PORT=%s\nROASTER_DISCONNECT_SAFETY_SEC=%s\n' \
    "${CLOUD_WS_URL}" "${BRIDGE_TOKEN}" "${SERIAL_PORT}" "${SAFETY_SEC}" | \
    ssh "${SSH_OPTS[@]}" "${SSH_TARGET}" \
      "sudo tee /etc/roaster-bridge.env >/dev/null && sudo chown root:${RPI_USER} /etc/roaster-bridge.env && sudo chmod 640 /etc/roaster-bridge.env"
else
  echo "[ERROR] 遠端尚未建立 /etc/roaster-bridge.env，且未提供 ROASTER_BRIDGE_TOKEN。" >&2
  echo "        初次安裝請在 Raspberry Pi 執行 ./scripts/install_bridge_rpi.sh，或於執行本腳本時傳入 ROASTER_BRIDGE_TOKEN。" >&2
  exit 1
fi

# [4/4] 重啟 roaster-bridge.service 並驗證狀態
echo "[4/4] 重啟 roaster-bridge.service 並檢查服務狀態..."
ssh "${SSH_OPTS[@]}" "${SSH_TARGET}" "bash -lc '
  set -euo pipefail
  if ! sudo test -f /etc/systemd/system/roaster-bridge.service; then
    echo \"[ERROR] 遠端尚未安裝 /etc/systemd/system/roaster-bridge.service，請先於 RPI 執行 ./scripts/install_bridge_rpi.sh\" >&2
    exit 1
  fi
  sudo systemctl restart roaster-bridge.service
  sleep 2
  sudo systemctl is-active --quiet roaster-bridge.service
  sudo systemctl status roaster-bridge.service --no-pager -l
  echo \"--- 最近 15 行日誌 ---\"
  sudo journalctl -u roaster-bridge.service -n 15 --no-pager
'"

echo ""
echo "✅ 遠端部署與服務重啟驗證完成！"
