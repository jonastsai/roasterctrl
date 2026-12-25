# 黑武士烘豆機雲端無線控制台 (Skywalker Roaster Cloud Console)

專為 **黑武士（Skywalker V1）1000W 碳纖維紅外線烘豆機** 與 **TC4 控制器（SkyCommand USB 序列介面）** 設計的雲端化烘豆控制台、生豆庫存與待烘排程系統、精品曲線庫、瀏覽器物理模擬器與手機鎖屏推播平台。

v2.0 全面升級為 **Cloud-First 邊緣雲端架構**：Web 介面、生豆庫存、待烘批次、曲線庫與完整烘焙紀錄皆託管於 **Cloudflare Workers (`meetate-roaster`) + D1 (`roaster-db`) + SQLite Durable Object (`RoasterHub`)**，並由 **`meetate-gate` SSO** 統一控管權限；Raspberry Pi 精簡為純粹的 **Headless Hardware Bridge (`app/bridge/`)**，只負責對外建立安全 WSS 連線與本機硬體即時安全閉環。

> [!TIP]
> 即使沒有開機 Raspberry Pi，你依然可以隨時隨地用手機或電腦打開控制台：新增／盤點生豆庫存、排程待烘批次、瀏覽 13 組精品曲線、檢視與匯出 Artisan `.alog` 紀錄，甚至直接開啟**瀏覽器內建模擬器**練習烘豆！

---

## 整體系統架構

```mermaid
flowchart LR
    subgraph Client["使用者端（桌面 / 平板 / 手機 PWA）"]
        Browser["Web UI & 瀏覽器模擬器<br/>(app/frontend/simulator.js)"]
        Phone["手機 ntfy App<br/>鎖屏背景推播"]
    end

    subgraph CF["Cloudflare Edge 雲端"]
        Gate["meetate-gate SSO<br/>Google OAuth 2.0 + ACL<br/>Service Binding: ROASTER_APP"]
        Worker["meetate-roaster Worker<br/>REST API & 靜態資產 (ASSETS)"]
        DO["RoasterHub (SQLite Durable Object)<br/>WebSocket 休眠 + 按需拉取 + 14s 斷線 Alarm"]
        D1[("Cloudflare D1<br/>roaster-db<br/>生豆庫存 / 批次 / 紀錄 / 偏好")]
    end

    subgraph Balcony["陽台硬體端（本地安全閉環）"]
        RPI["Raspberry Pi Headless Bridge<br/>app/bridge/bridge.py<br/>PID 預熱 / 自動排程 / 255°C 保護 / 斷網急停"]
        TC4["TC4 控制器 (CH340 USB)<br/>115200 8N1<br/>10s 斷訊斷電 + 300°C 硬體保護"]
        Roaster["黑武士 Skywalker V1<br/>1000W 紅外線烘豆機"]
    end

    Browser <-->|"HTTPS / WSS (/ws)"| Gate
    Gate -->|"X-Meetate-Edge-Secret + User Headers"| Worker
    Worker <--> DO
    Worker <--> D1
    DO <--> D1
    DO -->|"ntfy.sh HTTPS Push"| Phone

    RPI <-->|"Outbound WSS (/ws/bridge)<br/>Bearer BRIDGE_TOKEN"| Gate
    RPI <-->|"USB Serial (/dev/ttyUSB0)<br/>480ms 節流 + 回讀重試"| TC4
    TC4 <-->|"5V 電氣隔離微秒脈衝"| Roaster
```

### 硬體接線與重要安全須知

> [!CAUTION]
> **千萬不要將黑武士烘豆機原本的 USB-A 線直接插入 Raspberry Pi 的 USB 孔！**
> 黑武士機身上的 USB-A 僅借用實體接頭（4 條 5V 線腳），底層跑的是自訂微秒級脈衝寬度編碼而非標準 USB 協定；直接插入 RPI 無法辨識且有燒毀 USB 埠風險，務必透過 **TC4 控制器** 轉接。

### 兩層硬體與雲端分工

| 層級 | 元件 | 職責與安全機制 |
| --- | --- | --- |
| **硬體即時安全層** | **TC4 控制器** | 5V 電氣隔離與微秒級脈衝通訊，內建獨立 **10 秒斷訊自動斷電** 與 **300°C 硬體超溫保護**，即使 RPI 當機仍能保底停機。 |
| **本地閉環控制層** | **Raspberry Pi Bridge** (`app/bridge/`) | 無本地 Web 介面、零本地網頁資料庫；獨佔 `/dev/ttyUSB0`（`115200 8N1`），負責 **480ms 指令節流與回讀確認重試**、抗飽和 PID 平滑預熱、自動曲線排程、BT ≥ 198°C 自動冷卻、≤ 60°C 全程降溫自動關機、**255°C 軟體超溫急停**、**斷網加熱 > 120 秒自動急停**，以及 `pending_roasts.json` 離線完烘暫存補傳。 |
| **雲端協調與持久化層** | **Cloudflare Workers + D1 + Durable Object** | 透過 `meetate-gate` 提供 Google SSO 存取保護；`RoasterHub` SQLite Durable Object 支援 **WebSocket Hibernation（休眠省資源）與按需拉取**，並以 Alarm 看門狗於 **14 秒內**偵測 RPI 異常斷電；D1 永久保存生豆庫存、待烘批次、烘焙曲線紀錄與通知設定。 |

### 硬體需求
- **雲端帳號**：Cloudflare 帳號（Workers + D1 + Durable Objects）與 `meetate-gate` SSO 入口
- **邊緣主機**：Raspberry Pi（建議 Pi 3B+ / 4 / 5 / Zero 2 W，Raspberry Pi OS / Debian 11+，Python 3.9+）
- **烘豆機**：黑武士 Skywalker V1（機頂獨立旋鈕控制滾筒轉速）
- **通訊模組**：**TC4 控制器**（SkyCommand 相容 CH340 USB 序列控制器）

---

## 核心功能特色

- **☁️ 雲端離線管理（RPI 關機也能用）**：
  - **生豆庫存管理**：記錄產區、處理法、莊園／批次、初始與剩餘克數、建議曲線，下豆（Drop）時自動扣除庫存，用罄自動隱藏。
  - **待烘批次排程**：事先排好今日要烘的多個批次（排序、複製、一鍵載入預熱），開機即烘。
  - **完整烘焙紀錄與 Artisan 互通**：雲端 D1 保存每筆曲線與風味筆記，可隨時載入為下次背景參考線（Ghost Curve）或匯出 **Artisan `.alog`**。
- **🧪 瀏覽器內建物理模擬器 (`app/frontend/simulator.js`)**：
  - 不需啟動 Raspberry Pi 或連上實機，直接在瀏覽器切換模擬模式（支援 **1x–10x 倍速**），練習預熱、入豆、轉黃、一爆與下豆時機。
- **📡 雙層連線狀態辨識**：
  - 清楚區分三種狀態：**`online`**（RPI 與 TC4 控制器皆就緒）、**`tc4_disconnected`**（RPI 在線但未偵測到 TC4 控制器）、**`rpi_offline`**（樹莓派離線或斷電，Durable Object Alarm 看門狗於 14 秒內即時回報），且在非控制台分頁自動隱藏硬體干擾提示。
- **🔔 手機鎖屏背景推播 (`ntfy`)**：
  - 由 Cloudflare 雲端透過開源 `ntfy.sh` 主動推播，看影片或鎖屏都能收到：① 預熱到達入豆溫 ② 接近一爆溫 ③ 接近下豆溫（緊急優先級）。
- **🛡️ 本地硬體安全閉環**：
  - 所有安全保護與閉環控制都在 Raspberry Pi 本機執行，不受雲端延遲或暫時斷網影響；若烘焙加熱中斷網超過設定秒數（預設 120 秒）自動執行 `ESTOP`，斷網時完成的烘焙亦會寫入 `pending_roasts.json` 並於重連後自動補傳雲端（具備 `client_request_id` 冪等去重）。

---

## 完整標準部署手冊

### ① 建立 Cloudflare D1 資料庫與執行 Migration

在開發機進入 `cf_worker/` 安裝依賴並建立 D1 資料庫 `roaster-db`：

```bash
cd cf_worker
npm install

# 1. 建立 D1 資料庫（記下輸出的 database_id）
npx wrangler d1 create roaster-db
```

將取得的 `database_id` 填入 `cf_worker/wrangler.jsonc` 的 `d1_databases[0].database_id`，接著套用資料庫結構 migration：

```bash
# 本地開發資料庫 migration（選用）
npm run db:migrate:local

# 遠端正式環境 D1 migration
npm run db:migrate:remote
```

### ② 設定 Cloudflare Worker Secrets

為 `meetate-roaster` 設定兩組必要密鑰（切勿寫入程式碼或 `wrangler.jsonc`）：

```bash
cd cf_worker

# 1. 與 meetate-gate 共用的邊緣驗證密鑰（必須與 meetate-gate 的 EDGE_GATE_SECRET 一致）
npx wrangler secret put EDGE_GATE_SECRET

# 2. Raspberry Pi Bridge 專用的高強度 Bearer Token（建議用 openssl rand -hex 32 產生）
npx wrangler secret put BRIDGE_TOKEN
```

### ③ 驗證型別與部署 Worker

```bash
cd cf_worker

# TypeScript 型別檢查
npm run typecheck

# 部署至 Cloudflare Workers（同步發布 app/frontend 靜態資源與 RoasterHub Durable Object）
npm run deploy
```

### ④ 設定 `meetate-gate` Service Binding 與註冊應用

`meetate-roaster` 預設關閉 `workers_dev` 與 `preview_urls`，所有流量統一由 `meetate-gate` 驗證後透過 Service Binding 轉發：

1. 在 `meetate-gate` 的 `wrangler.jsonc` 加入 Service Binding（範例如下）：
   ```jsonc
   "services": [
     {
       "binding": "ROASTER_APP",
       "service": "meetate-roaster"
     }
   ]
   ```
2. 確認 `meetate-gate` 已對 `roaster` 的 `/ws/bridge` 路徑放行 WebSocket 升級並附加 `X-Meetate-Edge-Secret` 與 `X-Meetate-App-Id: roaster`（由 `meetate-roaster` 接著驗證 `Authorization: Bearer <BRIDGE_TOKEN>`）。
3. 重新部署 `meetate-gate`，並於 Admin Console 註冊子網域（例如 `roast.<your-domain>`）、綁定 `app_id = roaster`、`backend_type = cloudflare`，以及設定允許存取的使用者白名單。

### ⑤ Raspberry Pi Bridge 安裝、更新與移除

#### 初次安裝（於 Raspberry Pi 本機執行）

```bash
git clone https://github.com/jonastsai/roasterctrl.git
cd roasterctrl
chmod +x scripts/*.sh

# 建議加上 --disable-wifi-powersave 避免陽台 Wi-Fi 休眠斷線
ROASTER_CLOUD_WS_URL="wss://roast.<your-domain>/ws/bridge" \
ROASTER_BRIDGE_TOKEN="<與步驟②相同的 BRIDGE_TOKEN>" \
./scripts/install_bridge_rpi.sh --disable-wifi-powersave
```

安裝腳本會自動完成：
1. 檢查並安裝 `python3` / `python3-venv`（若缺少且有 `apt-get`）。
2. 將執行使用者加入 `dialout` 群組，並於 systemd 設定 `SupplementaryGroups=dialout` 以存取 `/dev/ttyUSB0`。
3. （選用 `--disable-wifi-powersave`）透過 NetworkManager／`iw` 關閉 Wi-Fi 省電休眠。
4. 同步 `app/bridge/` 至 `~/roaster-bridge` 並建立極輕量虛擬環境（僅 `pyserial` + `websockets`）。
5. 建立權限 `640` 的 `/etc/roaster-bridge.env` 與開機自啟動服務 `roaster-bridge.service`。
6. 自動停用並徹底清理舊版 port 8600 的 `roaster-console.service`（system/user）與 `/etc/avahi/services/roaster-console.service`。

#### 遠端安全更新（於開發機執行，無密碼、使用 SSH Key + `rsync`）

更新 `app/bridge/` 程式碼時，可從開發機透過本機 SSH Key 執行公版遠端更新腳本（若遠端已存在 `/etc/roaster-bridge.env`，預設**保留不覆寫**）：

```bash
RPI_HOST="roaster.local" \
RPI_USER="pi" \
./scripts/deploy_bridge_remote.sh

# 若遠端尚未建立 /etc/roaster-bridge.env，可於首次部署時一併帶入 Token（透過 stdin 安全寫入）
RPI_HOST="192.168.1.50" \
RPI_USER="pi" \
ROASTER_CLOUD_WS_URL="wss://roast.<your-domain>/ws/bridge" \
ROASTER_BRIDGE_TOKEN="<your-bridge-token>" \
./scripts/deploy_bridge_remote.sh
```

#### 日常服務管理與移除

```bash
# 查看 Bridge 服務狀態與即時日誌（於 Raspberry Pi）
sudo systemctl status roaster-bridge.service
journalctl -u roaster-bridge.service -f

# 重新啟動 / 停止服務
sudo systemctl restart roaster-bridge.service
sudo systemctl stop roaster-bridge.service

# 同時移除新版 roaster-bridge 與舊版 roaster-console 服務（保留憑證與暫存資料）
./scripts/uninstall_rpi.sh

# 深度清理（額外移除 /etc/roaster-bridge.env 與 .venv，仍保留 pending_roasts.json）
./scripts/uninstall_rpi.sh --purge
```

---

## 軟體使用教學與畫面說明

### 標準烘豆操作流程

![標準烘豆操作流程與自動化通知節點](docs/images/roast-workflow.png)

### 1. 即時烘豆控制台（桌面／平板畫面）

![即時烘豆控制台截圖](docs/images/ui-console.png)

- **雙層連線與模式列**：顯示雲端連線狀態（`online` / `tc4_disconnected` / `rpi_offline`），並可隨時於控制台右上角切換 **瀏覽器模擬器**（1x–10x 離線練習）。
- **核心儀表**：即時繪製 **豆溫 BT（橘黃線）**、**15 秒線性回歸升溫率 RoR（綠線，°C/min）**、**發展率 DTR（%）** 與背景參考線溫差（ΔBT）。
- **智慧控溫與手動接管**：支援抗飽和 PID 平滑預熱、一鍵入豆（自動開滾筒、關冷卻、啟動火力排風）、自動跟隨曲線排程（手動拖動滑桿立即切換手動防互搶）、全程降溫（≤ 60°C 自動關機）、經回讀確認重試的 **`ESTOP` 急停**，以及即時 **`TC4 控制器指令紀錄`**。

### 2. 內建 13 組精品烘豆曲線庫

![內建建議烘豆曲線庫截圖](docs/images/ui-profiles.png)

| 曲線名稱 | 烘焙度 | 處理法 | 建議入豆 → 下豆 | 目標 DTR | 總時間 |
| --- | --- | --- | --- | --- | --- |
| ⭐ 肯亞 AA / SL28 高山極硬豆 — 經典中焙 | 中焙 | 水洗 | 200°C → 215°C | 18% – 21% | 10:00 |
| 肯亞 AA 高山極硬豆 — 慢烘厚實中焙 | 中焙 | 水洗 | 195°C → 216°C | 20% – 22% | 11:30 |
| 肯亞 AA/AB 高山極硬豆 — 中淺焙 | 中淺焙 | 水洗 | 202°C → 208°C | 14% – 16% | 08:55 |
| ⭐ 衣索比亞 耶加雪菲 水洗 — 北歐淺焙 | 淺焙 | 水洗 | 198°C → 205°C | 12% – 14.5% | 08:15 |
| 衣索比亞 耶加雪菲 / 古吉 日曬 — 中淺焙 | 中淺焙 | 日曬 | 185°C → 207°C | 15% – 17% | 09:15 |
| 衣索比亞 耶加雪菲 蜜處理 — 花蜜中淺焙 | 中淺焙 | 蜜處理 | 190°C → 207°C | 15% – 16.5% | 09:00 |
| ⭐ 哥斯大黎加 塔拉珠 紅蜜／黑蜜 — 焦糖蜜甜中焙 | 中焙 | 蜜處理 | 188°C → 212°C | 18% – 20% | 09:50 |
| ⭐ 巴拿馬 波奎特 藝伎 水洗 — 精品花香淺焙 | 淺焙 | 水洗 | 198°C → 207°C | 15% – 17% | 08:45 |
| 巴拿馬 波奎特 藝伎／卡杜艾 日曬 — 熱帶水果中淺焙 | 中淺焙 | 日曬 | 188°C → 208°C | 16.5% – 18.5% | 09:15 |
| 瓜地馬拉 安提瓜 / 薇薇特南果 — 均衡中焙 | 中焙 | 水洗 | 196°C → 214°C | 18% – 20% | 10:05 |
| 哥倫比亞 薇拉 水洗 — 香甜中焙 | 中焙 | 水洗 | 192°C → 212°C | 17% – 19% | 09:45 |
| 巴西 喜拉朵 日曬 — 醇厚中深焙 | 中深焙 | 日曬 | 182°C → 219°C | 21% – 23% | 10:35 |
| 印尼 蘇門答臘 黃金曼特寧 — 經典深焙 | 深焙 | 濕刨法 | 180°C → 225°C | 23% – 25% | 11:20 |

### 3. 手機通知與背景鎖屏推播設定

![準備下豆提醒與手機獨立 App 設定視窗](docs/images/ui-notify.png)

1. 在手機（Google Play / App Store）安裝免費開源 **`ntfy`** App（免註冊帳號，允許系統通知權限）。
2. 在 `ntfy` 點擊 **`+`** 訂閱一個專屬的隨機頻道名稱，例如 **`roaster-your-topic`**（建議加上隨機英數後綴避免撞名）。
3. 在控制台的 **`🔔 提醒`** 視窗填入同一個頻道名稱並儲存，點選 **`⏱ 5 秒後推播測試`** 並切離畫面或鎖屏，即可實測原生橫幅通知。

### 4. 手機版畫面與 PWA 安裝

<p align="center">
  <img src="docs/images/ui-mobile.png" alt="手機版響應式介面與底部導覽列" width="340" />
</p>

由於雲端控制台預設透過 **HTTPS** 加密提供服務，無論是 **iPhone / iPad (Safari)** 的「加入主畫面」或 **Android (Chrome)** 的「安裝應用程式」，皆可直接一鍵安裝為無網址列的獨立全螢幕 PWA App，不再需要修改任何瀏覽器 Flag。

---

## 本機開發

```bash
cd cf_worker
npm install
npm run db:migrate:local
npm run dev   # 啟動本機 Wrangler 開發伺服器 (http://127.0.0.1:8790)
```

> 本地執行 `wrangler dev` 時，請在 `cf_worker/.dev.vars`（已列入 `.gitignore`）設定測試用的 `EDGE_GATE_SECRET` 與 `BRIDGE_TOKEN`。

---

## 專案目錄結構

```text
roasterctrl/
├── README.md                            # 專案說明文件與標準部署手冊
├── docs/images/                         # 流程圖與介面截圖
├── scripts/
│   ├── install_bridge_rpi.sh            # RPI Bridge 初次安裝（venv、dialout、可選 Wi-Fi 防休眠、清理舊版）
│   ├── deploy_bridge_remote.sh          # 公版遠端更新（SSH Key + rsync，保留既有 /etc/roaster-bridge.env）
│   └── uninstall_rpi.sh                 # 同時支援移除新版 roaster-bridge 與舊版 roaster-console / Avahi
├── cf_worker/
│   ├── package.json                     # Wrangler / TypeScript 腳本（dev, deploy, typecheck, db:migrate:*）
│   ├── wrangler.jsonc                   # Cloudflare Worker、ASSETS、D1 (roaster-db) 與 RoasterHub DO 設定
│   ├── migrations/
│   │   └── 0001_init.sql                # D1 資料表（roasts, green_beans, roast_batches, bean_tags, app_prefs）
│   └── src/
│       ├── index.ts                     # Worker 入口、靜態資產與 Cloud REST API 路由
│       ├── auth.ts                      # EDGE_GATE_SECRET / SSO 使用者與 BRIDGE_TOKEN 常數時間驗證
│       ├── hub.ts                       # RoasterHub SQLite Durable Object（休眠、按需拉取、14s Alarm 看門狗）
│       ├── db.ts                        # D1 CRUD、生豆庫存扣減與 Artisan .alog 匯出
│       ├── profiles.ts                  # 內建 13 組精品烘豆曲線庫
│       └── types.ts                     # 共用 TypeScript 型別定義
└── app/
    ├── bridge/
    │   ├── requirements.txt             # 極輕量依賴（pyserial + websockets）
    │   ├── bridge.py                    # Headless RPI Bridge（Outbound WSS、閉環安全控溫、離線暫存補傳）
    │   └── drivers/
    │       ├── base.py                  # 驅動程式抽象介面與 Telemetry 資料結構
    │       └── skycommand.py            # TC4 控制器實機驅動（480ms 節流、回讀重試、255°C 保護）
    └── frontend/
        ├── index.html                   # 響應式網頁介面與 PWA 設定
        ├── styles.css                   # 桌面／平板／手機自適應樣式與底部導覽列
        ├── app.js                       # Canvas 曲線圖、雙層連線狀態、庫存／批次／紀錄互動
        ├── simulator.js                 # 瀏覽器內建 1000W 紅外線熱力物理模擬器（1x–10x）
        ├── manifest.json                # PWA 獨立應用程式描述檔
        ├── sw.js                        # Service Worker
        └── icon-192.png / 512.png       # PWA 應用程式圖示
```

> 舊版 port 8600 本機架構已完整封存於 Git Tag **`v1-legacy-local-console`**，隨時可檢閱歷史程式碼。

---

## API 與 TC4 控制器協定參考

### 雲端主要端點（由 `meetate-gate` 保護）
- **WebSocket**：
  - `WSS /ws`：瀏覽器即時狀態與遙測推播（`RoasterHub` Durable Object 休眠＋按需拉取）。
  - `WSS /ws/bridge`：Raspberry Pi Bridge 專用通道（需通過 `EDGE_GATE_SECRET` + `Authorization: Bearer <BRIDGE_TOKEN>`）。
- **系統與狀態**：`GET /api/health`、`GET /api/device`、`GET /api/state`、`POST /api/settings`、`POST /api/notify/test`
- **硬體控制（轉發至 RPI Bridge）**：`POST /api/control`、`POST /api/preheat`、`POST /api/event`、`POST /api/cooldown`、`POST /api/estop`、`POST /api/power_off`、`POST /api/reset`、`POST /api/reconnect`
- **曲線、生豆庫存、待烘批次與紀錄**：
  - `GET /api/profiles`、`GET /api/profiles/{id}`、`POST /api/ghost`
  - `GET/POST /api/green_beans`、`PATCH/DELETE /api/green_beans/{id}`、`POST /api/green_beans/{id}/select`、`POST /api/green_beans/{id}/adjust`
  - `GET/POST /api/batches`、`PATCH/DELETE /api/batches/{id}`、`POST /api/batches/{id}/start|duplicate|move`、`POST /api/batches/clear_done`
  - `GET /api/roasts`、`GET/PATCH/DELETE /api/roasts/{id}`、`POST /api/roasts/save`、`GET /api/roasts/{id}/export.alog`

### TC4 控制器 (SkyCommand) 實測協定
| 指令 | 說明 |
| --- | --- |
| `UNITS;C` / `CHAN;1200` | 初始化為攝氏單位並設定回報通道 |
| `READ` | 讀取即時數值（`0.00,ET,BT,heat,vent,0`），同時重置 TC4 控制器 10 秒看門狗 |
| `OT1;<0-100>` / `OT2;<0-100>` | 設定火力／排風百分比（本驅動採 480ms 節流＋回讀重試確保生效） |
| `DRUM;<0\|100>` | 滾筒馬達開關（轉速由機頂實體旋鈕調整） |
| `FILTER;<0-100>` / `COOL;<0-100>` | 過濾排煙扇／冷卻盤風扇百分比 |
| `OFF` | 全機關閉（不含分號）；註：急停由驅動明確送出經回讀確認的 `OT1;0`＋`OT2;100`＋`COOL;100` |

---

## 安全注意事項

> [!WARNING]
> 烘焙咖啡屬於高溫電器操作，雲端無線控制與手機推播僅作為輔助工具。實際烘豆過程中請務必保持人員在場監看、維持良好通風（建議陽台使用）並備妥防火措施，切勿無人看管運行。
