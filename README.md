# 黑武士烘豆機無線控制台 (Skywalker Roaster Console)

專為 **黑武士（Skywalker V1）1000W 碳纖維紅外線烘豆機** 與 **模組 B（SkyCommand / TC4 USB 控制器）** 設計的 Raspberry Pi 無線網頁控制、自動預熱／排程、精品曲線庫與手機鎖屏推播系統。

只要將 Raspberry Pi 接上模組 B，搬到陽台插電連上家用 Wi-Fi，即可在任何電腦、平板或手機瀏覽器開啟固定網址 **`http://roaster.local:8600`** 進行即時烘焙控制與曲線記錄，並支援在背景看影片或鎖屏時收到手機推播提醒！

---

## 整體系統架構

![黑武士烘豆控制台整體系統架構圖](docs/images/architecture.png)

### 硬體接線與重要安全須知

> [!CAUTION]
> **千萬不要將黑武士烘豆機原本的 USB-A 線直接插入 Raspberry Pi 的 USB 孔！**
> 黑武士機身上的 USB-A 僅借用實體接頭（4 條 5V 線腳），底層跑的是自訂微秒級脈衝寬度編碼而非標準 USB 協定；直接插入 RPI 無法辨識且有燒毀 USB 埠風險。

系統設計採「**烘豆機 ↔ 模組 B ↔ Raspberry Pi ↔ 多裝置瀏覽器**」四層架構：
- **模組 B（硬體即時介面＆安全看門狗）**：處理 5V 電氣隔離與微秒級脈衝通訊，並提供獨立的 **10 秒斷訊自動斷電**與 **300°C 硬體超溫保護**——即使 RPI 當機或網路斷線仍能保底停機。
- **Raspberry Pi（無線控制主機）**：開機自動啟動 `roaster-console.service`，獨佔序列埠 `/dev/ttyUSB0`（`115200 8N1`），內建 **480ms 指令節流與回讀確認重試**、**255°C 軟體超溫自動急停**，以及 `roaster.local`（Avahi mDNS）區網自動探索與雙網卡同裝置辨識。

### 硬體需求
- **主機**：Raspberry Pi（建議 Pi 3B+ / 4 / 5 / Zero 2 W，Raspberry Pi OS / Debian 11+，Python 3.9+）
- **烘豆機**：黑武士 Skywalker V1（機頂獨立旋鈕控制滾筒轉速）
- **通訊模組**：模組 B（主啟科技／SkyCommand TC4 相容 CH340 USB 控制器）

---

## 快速安裝教學（Raspberry Pi）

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

安裝腳本會自動完成 6 項設定：
1. 安裝系統必要套件（`python3`、`python3-venv`、`python3-pip`、`curl`、`avahi-daemon`）。
2. 將目前使用者加入 `dialout` 群組，取得 `/dev/ttyUSB0` 存取權限。
3. 設定固定區網主機名 **`roaster.local`**（Avahi mDNS 僅綁定 `wlan0,eth0` 避免雙網卡衝突）並自動關閉 Wi-Fi 省電休眠，確保陽台無線連線穩定。
4. 建立獨立虛擬環境 `app/.venv` 並安裝 `app/requirements.txt`。
5. 註冊並啟動開機自啟動服務 `/etc/systemd/system/roaster-console.service`（預設起始埠號 **`8600`**，若埠號被佔用會自動 **`+100`** 遞增至 `8700 → 8800 ...` 直到無衝突）。
6. 自動執行健康檢查並顯示固定區網網址：**`http://roaster.local:8600`**。

### 安裝腳本常用選項

```bash
# 自訂起始埠號（衝突時一樣會自動 +100）或自訂 mDNS 主機名
./scripts/install_rpi.sh --port 8600 --hostname roaster --serial /dev/ttyUSB0

# 尚未接上烘豆機時，先以離線模擬模式為預設啟動
./scripts/install_rpi.sh --mode simulator

# 僅安裝環境、不更動主機名與 systemd 服務
./scripts/install_rpi.sh --no-service --skip-mdns
```

### 日常服務管理與更新

```bash
# 查看服務運作狀態與實際綁定埠號
sudo systemctl status roaster-console
cat ~/roasterctrl/app/data/active_port

# 即時查看系統日誌
journalctl -u roaster-console -f

# 重新啟動 / 停止服務
sudo systemctl restart roaster-console
sudo systemctl stop roaster-console

# 更新到最新版本
cd ~/roasterctrl && git pull
./scripts/install_rpi.sh --skip-apt --skip-mdns

# 移除服務（預設保留 app/data 烘焙歷史資料庫）
./scripts/uninstall_rpi.sh
```

---

## 軟體使用教學與畫面說明

### 標準烘豆操作流程

![標準烘豆操作流程與自動化通知節點](docs/images/roast-workflow.png)

---

### 1. 即時烘豆控制台（桌面／平板畫面）

![即時烘豆控制台截圖](docs/images/ui-console.png)

#### 頂部狀態與關鍵儀表
- **連線與模式列**：顯示固定網址（`roaster.local:8600`）、連線介面（`Wi-Fi` / `有線`）與硬體裝置 ID（同時插有線與 Wi-Fi 時可辨識為同一台裝置）。預設啟動為**實機模式**，右上角 **`模擬模式：關 / 開`** 隨時可切進 1x–10x 離線熱力模擬器練習。
- **豆溫 BT（橘黃線）**：即時顯示爐內豆溫與背景參考曲線的即時溫差（ΔBT）。
- **升溫率 RoR（綠線，°C/min）**：以 15 秒線性回歸計算「目前每分鐘上升幾度」。入豆後通過最低點（回溫點 TP）會先衝上高峰，之後理想走勢為**平緩一路遞減**（調大火力可拉高 RoR、調大排風可加速下降）。
- **發展率 DTR（%）**：公式為 `一爆後經過時間 ÷ 總烘焙時間 × 100%`。前段脫水與梅納期尚未一爆前維持 `0.0%`，待聽到清脆爆裂聲按下 **`💥 一爆開始 FCs`** 後便開始即時起算（淺焙約 `13–15%`、中焙約 `18–21%`、深焙約 `23–25%`）。

#### 智慧控溫與手動接管
- **🔥 平滑自動預熱**：在曲線列設定 **`預熱目標 (°C)`**（套用曲線時會自動帶入該曲線入豆溫）並按下 **`預熱`**。系統採 PD 預測平滑演算法，接近目標溫度時自動遞減火力滑入目標溫，**到達目標立刻降為 `0%` 停火穩溫**，絕不持續暴衝。
- **⬇️ 一鍵入豆（Charge）**：即使略過預熱直接按 `入豆 Charge`，系統也會自動啟動滾筒馬達、關閉冷卻扇並開啟火力與排風。
- **🤖 自動跟隨曲線排程**：開啟時會依套用曲線的各階段時間自動調整火力與排風；若烘豆師手動拉動火力或排風滑桿，系統會自動切換為 **`✋ 手動控制`** 避免互搶，隨時可再點回自動排程。
- **⚙️ 完整開關與安全急停**：右側獨立控制 **火力（`OT1`）**、**排風（`OT2`）**、**滾筒開關（`DRUM`）**、**過濾排煙扇（`FILTER`）**、**冷卻風扇（`COOL`）**，底部提供經回讀驗證重試的 **🚨 緊急停止 `ESTOP`**（強制 `OT1;0`＋`OT2;100`＋`COOL;100`）、**⏻ 全機關閉 `OFF`** 以及即時 **`📡 模組 B 指令紀錄`**。
- **💾 存檔與 Artisan 互通**：烘完按「儲存這次烘焙紀錄」可記錄生熟豆重（自動算失重率）與風味筆記，並於「🗂️ 烘焙紀錄」頁隨時載入為下次背景曲線或匯出 **Artisan `.alog`** 檔案。

---

### 2. 內建 13 組精品烘豆曲線庫

![內建建議烘豆曲線庫截圖](docs/images/ui-profiles.png)

點選上方 **`📚 烘豆曲線庫`**，可透過 **焙度分頁 Tabs**（淺焙／中淺焙／中焙／中深焙／深焙）與 **產區／豆性／處理法標籤**（肯亞、耶加雪菲、哥斯大黎加、巴拿馬、極硬豆 SHB、水洗、日曬、蜜處理）快速篩選。點選任一曲線即可檢視預覽圖、完整烘豆邏輯、分段火力排風表與黑武士實戰叮嚀，並一鍵套用為即時參考曲線：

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

---

### 3. 手機通知與背景鎖屏推播設定（看 YouTube 也能收到！）

![準備下豆提醒與手機獨立 App 設定視窗](docs/images/ui-notify.png)

點選上方或手機底部的 **`🔔 提醒`** 開啟通知設定視窗，系統提供雙重提醒機制：

1. **網頁內即時語音＋蜂鳴＋震動**：開啟控制台時，到達預熱溫或接近下豆溫會直接播放中文語音與震動提醒。
2. **背景／鎖屏手機推播（透過免費開源 `ntfy` App，免寫 APK、Android / iOS 通用）**：
   - **步驟 1**：在手機（Google Play / App Store）安裝免費 **`ntfy`** App（免註冊帳號，請允許系統通知權限）。
   - **步驟 2**：打開 `ntfy` → 點右下角 **`+`** 訂閱一個專屬頻道名稱（建議加上只有你知道的英數後綴避免撞名，例如 `roaster-jonas-8600`）。
   - **步驟 3**：在控制台的 **`🔔 提醒`** 視窗填入同一個頻道名稱並按 **「儲存頻道」**。
   - **立即實測背景推播**：按下黃色按鈕 **`⏱ 5 秒後推播（切去 YouTube 測）`**，點完立刻把手機切去開 YouTube 或按下電源鍵鎖屏——5 秒後手機頂端就會直接跳出原生橫幅通知與響鈴！

> **自動推播時機**：① 預熱到達目標入豆溫 ② 接近曲線一爆溫（差 4°C）③ 接近曲線目標下豆溫（差 3°C，緊急優先級）。

---

### 4. 手機版畫面與加入主畫面（獨立全螢幕 App）

<p align="center">
  <img src="docs/images/ui-mobile.png" alt="手機版響應式介面與底部導覽列" width="340" />
</p>

手機瀏覽器打開 `http://roaster.local:8600` 會自動切換為單手友善介面與底部 App 導覽列（控制／曲線庫／紀錄／提醒）。

- **iPhone / iPad (Safari)**：開啟 `http://roaster.local:8600` → 點底部「分享」圖示 → 選擇 **「加入主畫面」** 即可變獨立全螢幕 App。
- **Android (Chrome / Pixel)**：
  - *快速建立捷徑*：右上角 **`⋮`** → **`加到主畫面`** → **「建立捷徑」**。
  - *安裝成無網址列獨立全螢幕 App（因區網為 HTTP，需先開放 Chrome 安全來源白名單）*：
    1. Chrome 網址列前往 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`
    2. 改為 **`Enabled`**，下方輸入框填入 `http://roaster.local:8600` 後按 **`Relaunch`** 重啟。
    3. 重新打開 `http://roaster.local:8600` → 右上角 **`⋮`** 就會出現真正的 **「安裝應用程式」**！
  - *進階（免改 Flag）*：若手機與 RPI 皆有使用免費個人版 **Tailscale**，於 RPI 啟用 `tailscale serve` 取得信任憑證 `https://` 網址後，Android Chrome 可直接一鍵安裝獨立 App。

---

## 本機開發與離線模擬測試

若要在一般電腦或 Raspberry Pi 上前景啟動測試（不影響 systemd 服務）：

```bash
# 以離線模擬模式啟動（不需連接硬體，起始 port 8600，衝突自動 +100）
./scripts/run_dev.sh --simulator

# 以實機模式啟動並指定序列埠
./scripts/run_dev.sh --hardware --serial /dev/ttyUSB0 --port 8600
```

### 環境變數
| 環境變數 | 預設值 | 說明 |
| --- | --- | --- |
| `ROASTER_BASE_PORT` | `8600` | 服務起始埠號 |
| `ROASTER_PORT_STEP` | `100` | 埠號衝突時的自動遞增步進值 |
| `ROASTER_SERIAL_PORT` | `/dev/ttyUSB0` | 模組 B USB 序列埠裝置路徑 |
| `ROASTER_DEFAULT_MODE` | `hardware` | 啟動預設模式：`hardware`（實機）或 `simulator`（離線模擬） |

---

## 專案目錄結構

```text
roasterctrl/
├── README.md                        # 專案完整說明文件與使用教學
├── docs/images/                     # 系統架構圖、流程圖與實機介面截圖
├── scripts/
│   ├── install_rpi.sh               # RPI 一鍵安裝（mDNS roaster.local + Wi-Fi 防休眠 + systemd）
│   ├── uninstall_rpi.sh             # 移除 systemd 與 Avahi 服務（保留烘焙歷史資料）
│   └── run_dev.sh                   # 前景開發／離線模擬啟動腳本
└── app/
    ├── requirements.txt             # Python 套件相依清單
    ├── run_server.py                # 動態埠號探測啟動器（8600 起衝突自動 +100）與 mDNS 廣播更新
    ├── backend/
    │   ├── main.py                  # FastAPI REST API、WebSocket 與 /api/device 裝置識別端點
    │   ├── session.py               # 烘焙狀態機、PD 平滑預熱、自動排程、RoR/DTR 與 ntfy 推播
    │   ├── profiles.py              # 內建 13 組黑武士精品烘豆曲線庫
    │   ├── storage.py               # SQLite 烘焙紀錄存取與 Artisan .alog 匯出
    │   └── drivers/
    │       ├── base.py              # 驅動程式抽象介面與 Telemetry 資料結構
    │       ├── skycommand.py        # 模組 B 實機驅動（480ms 節流、回讀確認重試、255°C 保護）
    │       └── simulator.py         # 黑武士 1000W 紅外線熱力物理模擬器（支援 1x–10x 倍速）
    └── frontend/
        ├── index.html               # 響應式網頁介面與 PWA 設定
        ├── styles.css               # 桌面／平板／手機自適應樣式與底部導覽列
        ├── app.js                   # 高解析 Canvas 曲線圖、WebSocket 同步與語音提醒
        ├── manifest.json            # PWA 獨立應用程式描述檔
        ├── sw.js                    # Service Worker
        └── icon-192.png / 512.png   # PWA 應用程式圖示
```

---

## API 與模組 B 指令參考

### 主要端點
- `WebSocket /ws`：連線立即回傳完整狀態與歷史取樣點，後續即時推播遙測與指標。
- `GET /api/device`：回傳裝置固定識別 ID（`device_id`）、`roaster.local`、實際埠號與所有作用中網卡（`eth0`/`wlan0`）。
- `GET /api/state`、`POST /api/control`、`POST /api/preheat`、`POST /api/event`、`POST /api/estop`、`POST /api/power_off`
- `POST /api/settings`、`POST /api/notify/test`、`POST /api/mode`、`POST /api/reconnect`、`POST /api/sim`
- `GET /api/profiles`、`POST /api/ghost`、`GET /api/roasts`、`POST /api/roasts/save`、`GET /api/roasts/{id}/export.alog`

### 模組 B (SkyCommand TC4) 實測協定
| 指令 | 說明 |
| --- | --- |
| `UNITS;C` / `CHAN;1200` | 初始化為攝氏單位並設定回報通道 |
| `READ` | 讀取即時數值（`0.00,ET,BT,heat,vent,0`），同時重置模組 B 10 秒看門狗 |
| `OT1;<0-100>` / `OT2;<0-100>` | 設定火力／排風百分比（本驅動採 480ms 節流＋回讀重試確保生效） |
| `DRUM;<0\|100>` | 滾筒馬達開關（轉速由機頂實體旋鈕調整） |
| `FILTER;<0-100>` / `COOL;<0-100>` | 過濾排煙扇／冷卻盤風扇百分比 |
| `OFF` | 全機關閉（不含分號）；註：急停由驅動明確送出經回讀確認的 `OT1;0`＋`OT2;100`＋`COOL;100` |

---

## 安全注意事項

> [!WARNING]
> 烘焙咖啡屬於高溫電器操作，無線網頁控制與手機推播僅作為輔助工具。實際烘豆過程中請務必保持人員在場監看、維持良好通風（建議陽台使用）並備妥防火措施，切勿無人看管運行。
