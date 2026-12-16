# 黑武士烘豆機網頁控制台 (Skywalker Roaster Console)

專為 **黑武士（Skywalker V1）1000W 碳纖維紅外線烘豆機** 與 **模組 B（SkyCommand / TC4 USB 控制器）** 設計的 Raspberry Pi 網頁遙控與烘焙曲線紀錄系統。

將 Raspberry Pi 透過 USB 連接烘豆機模組 B 後，即可直接用手機、平板或電腦瀏覽器連線控制烘豆機、即時監控溫度曲線、執行自動預熱與階段排程，並儲存烘焙歷史及匯出 Artisan `.alog` 檔案。

---

## 主要功能

- **即時控制與監控（WebSocket 1Hz 即時推播）**
  - 即時顯示豆溫（BT）、爐溫（ET）、15 秒滑動線性回歸升溫率（RoR）、烘焙階段與發展率（DTR）。
  - 完整控制火力（`OT1`）、排風／風門（`OT2`）、滾筒馬達（`DRUM`）、過濾排煙扇（`FILTER`）、冷卻風扇（`COOL`）。
  - 支援烘焙關鍵事件標記：預熱、入豆（Charge）、自動回溫點偵測（TP）、轉黃（DE）、一爆開始／結束（FCs/FCe）、二爆（SCs）、下豆（Drop，可勾選自動關火並全開冷卻與排風）。
- **智慧預熱恆溫與自動跟隨排程**
  - **自動預熱恆溫**：依據目標入豆溫比例式調降火力，到達目標溫度後自動停止升溫並維持恆溫，避免過衝。
  - **自動跟隨排程（Auto-Schedule）**：烘焙時依套用的曲線自動切換各階段火力與排風；若手動拖動火力或排風滑桿，系統會自動暫停排程，絕不與人手搶控制權。
- **內建 7 組黑武士專屬烘豆曲線庫**
  - 涵蓋淺焙、中淺焙、中焙、中深焙、深焙（肯亞 AA/AB、衣索比亞耶加雪菲水洗／日曬、瓜地馬拉安提瓜、哥倫比亞薇拉、巴西喜拉朵、蘇門答臘黃金曼特寧）。
  - 內含各階段火力／排風建議、烘豆邏輯與黑武士操作技巧，並可一鍵載入為即時 Ghost 背景參考曲線。
- **烘焙紀錄與 Artisan 相容匯出**
  - SQLite 本地持久化儲存（`app/data/roasts.db`），可編輯豆種、生熟豆重與杯測筆記。
  - 可將任一歷史紀錄載入為背景參考曲線，或匯出為 Artisan 相容 `.alog` 檔案。
- **離線熱力物理模擬器**
  - 內建針對黑武士 1000W 紅外線與 350g 生豆熱容量校準的模擬器（含吸熱脫水、一播放熱、探針熱慣性與 1x–10x 倍速模擬），可在不接實體機的情況下安全練習與測試。
- **軟硬體雙重安全保護**
  - 軟體過溫保護：實機模式豆溫達 **255°C** 自動觸發 `ESTOP`（火力歸 0、排風 100%）。
  - 指令節流（160ms pacing）防止 Arduino 序列埠緩衝黏包，並在連線／斷線時自動送出 `OFF` 確保安全。
  - 介面提供顯眼的「🚨 緊急停止 ESTOP」與「⏻ 全機關閉 OFF」按鈕，以及模組 B 即時指令 TX/RX 紀錄檢視。

---

## 系統需求與硬體接線

### 硬體需求
- **主機**：Raspberry Pi（建議 Pi 3B+ / 4 / 5 / Zero 2 W，執行 Raspberry Pi OS / Debian 11+，Python 3.9+）
- **烘豆機**：黑武士 Skywalker V1
- **通訊模組**：模組 B（相容 SkyCommand / TC4 序列埠協議，CH340 USB 轉序列晶片，預設 `115200 8N1`）

### 接線方式
```text
[手機 / 平板 / 電腦瀏覽器]
          │  Wi-Fi / 區網 HTTP + WebSocket (Port 8000)
          ▼
    [Raspberry Pi]  ─── 執行 roaster-console (FastAPI + Uvicorn)
          │  USB 線 (/dev/ttyUSB0, 115200 8N1)
          ▼
     [模組 B 控制器]
          │  控制器連接線
          ▼
  [黑武士烘豆機本體]
```

---

## Raspberry Pi 快速安裝

### 1. 下載專案
在 Raspberry Pi 終端機執行：

```bash
git clone https://github.com/jonastsai/roasterctrl.git
cd roasterctrl
```

### 2. 執行一鍵安裝腳本
```bash
chmod +x scripts/*.sh
./scripts/install_rpi.sh
```

安裝腳本會自動完成以下步驟：
1. 安裝系統必要套件（`python3`、`python3-venv`、`python3-pip`、`curl`）。
2. 將目前使用者加入 `dialout` 群組，取得 `/dev/ttyUSB0` 序列埠存取權限。
3. 在 `app/.venv` 建立獨立 Python 虛擬環境並安裝 `app/requirements.txt`。
4. 建立並啟用開機自啟動服務 `/etc/systemd/system/roaster-console.service`。
5. 自動進行 HTTP 健康檢查並顯示 Raspberry Pi 的區域網路連線網址（預設 `http://<RPI_IP>:8000`）。

### 安裝腳本常用參數
```bash
# 自訂埠號或序列埠路徑
./scripts/install_rpi.sh --port 8080 --serial /dev/ttyUSB0

# 若尚未連接硬體，預設以離線模擬模式啟動
./scripts/install_rpi.sh --mode simulator

# 僅安裝 Python 虛擬環境，不註冊 systemd 服務
./scripts/install_rpi.sh --no-service
```

### 服務管理與更新
```bash
# 查看服務狀態
sudo systemctl status roaster-console

# 即時查看執行日誌
journalctl -u roaster-console -f

# 重新啟動 / 停止服務
sudo systemctl restart roaster-console
sudo systemctl stop roaster-console

# 更新到最新版本
cd ~/roasterctrl
git pull
./scripts/install_rpi.sh --skip-apt

# 移除服務（預設保留 app/data 烘焙紀錄）
./scripts/uninstall_rpi.sh
```

---

## 本機開發與模擬測試

若要在一般電腦或 Raspberry Pi 上前景啟動測試（不影響 systemd 服務）：

```bash
# 以離線模擬模式啟動（不需連接硬體）
./scripts/run_dev.sh --simulator

# 以實機模式啟動並指定序列埠
./scripts/run_dev.sh --hardware --serial /dev/ttyUSB0 --port 8000
```

啟動後開啟瀏覽器前往 `http://127.0.0.1:8000`。

### 環境變數
| 環境變數 | 預設值 | 說明 |
| --- | --- | --- |
| `ROASTER_SERIAL_PORT` | `/dev/ttyUSB0` | 模組 B USB 序列埠裝置路徑 |
| `ROASTER_DEFAULT_MODE` | `hardware` | 啟動預設模式：`hardware`（實機）或 `simulator`（離線模擬） |

---

## 專案目錄結構

```text
roasterctrl/
├── README.md                        # 專案說明文件
├── scripts/
│   ├── install_rpi.sh               # Raspberry Pi 環境建置與 systemd 服務一鍵安裝腳本
│   ├── uninstall_rpi.sh             # 移除 systemd 服務腳本
│   └── run_dev.sh                   # 前景開發／模擬測試啟動腳本
└── app/
    ├── requirements.txt             # Python 套件相依清單
    ├── backend/
    │   ├── main.py                  # FastAPI 應用程式、REST API 與 WebSocket 端點
    │   ├── session.py               # 烘焙狀態機、RoR/DTR/TP 演算法、預熱恆溫與自動排程
    │   ├── profiles.py              # 內建 7 組黑武士預設烘豆曲線庫
    │   ├── storage.py               # SQLite 烘焙紀錄存取與 Artisan .alog 匯出
    │   └── drivers/
    │       ├── base.py              # 驅動程式抽象介面與 Telemetry 資料結構
    │       ├── skycommand.py        # 模組 B (SkyCommand TC4) 實體序列埠驅動
    │       └── simulator.py         # 黑武士 1000W 熱力物理離線模擬驅動
    └── frontend/
        ├── index.html               # 網頁控制台介面（即時控制／曲線庫／烘焙紀錄）
        ├── styles.css               # 響應式介面樣式（支援手機／平板／桌面）
        └── app.js                   # Canvas 曲線繪圖、WebSocket 同步與互動控制
```

---

## API 介面總覽

### 即時資料流
- `WebSocket /ws`：連線即回傳完整狀態與歷史取樣點，後續每 0.5–1 秒推播即時遙測與指標。

### 主要 REST API
| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| `GET` | `/api/state` | 取得完整即時狀態、遙測數值、指標與取樣點 |
| `POST` | `/api/control` | 設定 `heat`、`vent`、`drum`、`filter_fan`、`cool` |
| `POST` | `/api/preheat` | 啟動自動預熱與目標恆溫控制 |
| `POST` | `/api/event` | 標記烘焙事件（`CHARGE`、`TP`、`DRY_END`、`FC_START`、`FC_END`、`SC_START`、`DROP`） |
| `POST` | `/api/estop` | 緊急停止（火力歸 0、排風 100%） |
| `POST` | `/api/power_off` | 全機關閉（所有馬達與風扇歸 0） |
| `POST` | `/api/settings` | 更新預熱目標溫度、自動排程開關、生豆重量 |
| `POST` | `/api/mode` | 切換 `hardware`（實機）或 `simulator`（模擬）模式 |
| `POST` | `/api/reconnect` | 重新連線實體模組 B 序列埠 |
| `POST` | `/api/sim` | 調整模擬器倍速或快速預熱至指定溫度 |
| `GET` | `/api/profiles` | 取得內建預設烘豆曲線清單 |
| `POST` | `/api/ghost` | 設定或清除背景參考曲線（預設曲線或歷史紀錄） |
| `GET` / `POST` | `/api/roasts` / `/api/roasts/save` | 查詢歷史烘焙列表／儲存當前烘焙紀錄 |
| `GET` / `PATCH` / `DELETE` | `/api/roasts/{id}` | 檢視、更新筆記或刪除指定烘焙紀錄 |
| `GET` | `/api/roasts/{id}/export.alog` | 下載 Artisan 相容 `.alog` 檔案 |

---

## 模組 B (SkyCommand TC4) 指令參考

| 指令 | 說明 |
| --- | --- |
| `UNITS;C` / `CHAN;1200` | 初始化溫度單位為攝氏並設定回報通道 |
| `READ` | 讀取即時回報（格式：`ambient,ET,BT,heat,vent`） |
| `OT1;<0-100>` | 設定加熱火力百分比 |
| `OT2;<0-100>` | 設定排風／風門百分比 |
| `DRUM;<0\|100>` | 滾筒馬達開關 |
| `FILTER;<0-100>` | 過濾排煙扇百分比 |
| `COOL;<0-100>` | 冷卻盤風扇百分比 |
| `ESTOP` | 急停（火力 0%、排風 100%） |
| `OFF` | 全機關閉（所有輸出歸 0%） |

---

## 安全注意事項

> ⚠️ **高溫作業提醒**：烘焙咖啡屬於高溫電器操作，遠端網頁控制僅作輔助用途。實際烘豆過程中請務必保持人員在場監看，並確保環境通風良好與備妥防火措施，切勿無人看管運行。
