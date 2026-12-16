#!/usr/bin/env bash
# ==============================================================================
# Skywalker Roaster Console - 前景啟動腳本 (開發 / 測試 / 模擬模式)
#
# 用法：
#   ./scripts/run_dev.sh                         # 預設實機模式 (/dev/ttyUSB0, 起始 port 8600, 衝突 +100)
#   ./scripts/run_dev.sh --simulator             # 離線模擬模式啟動
#   ./scripts/run_dev.sh --serial /dev/ttyUSB1   # 指定序列埠
#   ./scripts/run_dev.sh --port 8080             # 指定埠號
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/../app" && pwd)"
VENV_DIR="${APP_DIR}/.venv"

PORT="8600"
SERIAL_PORT="${ROASTER_SERIAL_PORT:-/dev/ttyUSB0}"
MODE="${ROASTER_DEFAULT_MODE:-hardware}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --simulator)
      MODE="simulator"
      shift
      ;;
    --hardware)
      MODE="hardware"
      shift
      ;;
    --serial)
      SERIAL_PORT="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    *)
      echo "用法: $0 [--simulator|--hardware] [--serial /dev/ttyUSB0] [--port 8000]" >&2
      exit 1
      ;;
  esac
done

if [[ ! -x "${VENV_DIR}/bin/uvicorn" ]]; then
  echo "尚未建立虛擬環境，正在自動安裝..."
  python3 -m venv "${VENV_DIR}"
  "${VENV_DIR}/bin/pip" install --quiet --upgrade pip
  "${VENV_DIR}/bin/pip" install --quiet -r "${APP_DIR}/requirements.txt"
fi

cd "${APP_DIR}"
export ROASTER_BASE_PORT="${PORT}"
export ROASTER_PORT_STEP="100"
export ROASTER_SERIAL_PORT="${SERIAL_PORT}"
export ROASTER_DEFAULT_MODE="${MODE}"

echo "啟動黑武士烘豆控制台 (起始 port=${PORT}, 衝突自動 +100, mode=${MODE}, serial=${SERIAL_PORT})"
exec "${VENV_DIR}/bin/python3" "${APP_DIR}/run_server.py"
