/* 黑武士烘豆控制台 Frontend App (Zero-dependency Artisan Canvas + WebSocket) */

const state = {
  cloud_mode: true,
  bridge_online: false,
  bridge_device_id: "",
  localSimActive: false,
  activeView: "console",
  phase: "IDLE",
  preheat_target: 200,
  preheat_ready: false,
  cooldown_target: 60,
  auto_schedule: true,
  active_batch_id: null,
  pending_batch_count: 0,
  next_pending_batch: null,
  in_stock_beans: [],
  in_stock_bean_count: 0,
  greenBeans: [],
  greenBeanFilter: "in_stock",
  last_saved_roast_id: null,
  ntfy_topic: "",
  sound_enabled: true,
  comm_log: [],
  batches: [],
  telemetry: {
    connected: false,
    mode: "hardware",
    port: "/dev/ttyUSB0",
    bt: 24.0,
    et: 24.0,
    heat: 0,
    vent: 0,
    drum: 0,
    filter_fan: 0,
    cool: 0,
    sim_speed: 1.0,
    last_error: "",
  },
  metrics: {
    ror: 0,
    elapsed_sec: 0,
    dev_time_sec: 0,
    dtr_pct: 0,
    drying_pct: 0,
    maillard_pct: 0,
    ghost_target_bt: null,
    ghost_delta_bt: null,
    active_stage: null,
    near_drop_alert: false,
  },
  events: {},
  batch_meta: {},
  ghost: null,
  samples: [],
  profiles: [],
  selectedProfileId: "kenya-aa-shb-medium",
  filterLevel: "all",
  filterTrait: "all",
  history: [],
  historySeqMap: {},
  selectedHistoryId: null,
  selectedHistoryRoast: null,
  historyHoverX: null,
  hoverX: null,
  beanSuggestions: {
    countries: [],
    processes: [],
    farms: [],
  },
  tagManageMode: false,
};

let ws = null;
let wsPingTimer = null;
let browserSim = null;
let lastCloudSnap = null;
let draggingSlider = null;
let lastNotifiedPreheat = false;
let lastNotifiedNearDrop = false;
let lastPhase = "IDLE";
let pendingManualControl = null;
let audioCtx = null;

function playBeepPattern(urgent = false) {
  if (!state.sound_enabled) return;
  try {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx && AudioCtor) audioCtx = new AudioCtor();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") audioCtx.resume();
    const freqs = urgent ? [880, 1175, 880, 1175] : [660, 880];
    freqs.forEach((f, idx) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = f;
      gain.gain.value = 0.16;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      const t0 = audioCtx.currentTime + idx * 0.22;
      osc.start(t0);
      osc.stop(t0 + 0.16);
    });
  } catch (_) {}
  if (navigator.vibrate) {
    navigator.vibrate(urgent ? [260, 120, 260, 120, 320] : [180, 100, 180]);
  }
}

function speakAlert(text, urgent = false) {
  playBeepPattern(urgent);
  if (state.sound_enabled && "speechSynthesis" in window) {
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "zh-TW";
      u.rate = 1.05;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    } catch (_) {}
  }
  if ("Notification" in window && Notification.permission === "granted") {
    try {
      new Notification("黑武士烘豆提醒", { body: text, icon: "/static/icon-192.png" });
    } catch (_) {}
  }
}

// ---- Helpers ----
const $ = (id) => document.getElementById(id);

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function fmtDate(ts) {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtDateKey(ts) {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fmtClock(ts) {
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtDateGroupLabel(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const wdays = ["日", "一", "二", "三", "四", "五", "六"];
  const todayKey = fmtDateKey(Date.now() / 1000);
  const tag = dateKey === todayKey ? " · 今日" : "";
  return `${dateKey}（週${wdays[dt.getDay()]}${tag}）`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderBoldText(text) {
  return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
}

let _pinModalOpen = false;
function showPinUnlockModal(errorMsg = "") {
  let modal = document.getElementById("roaster-pin-modal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "roaster-pin-modal";
    modal.style.cssText =
      "position:fixed;inset:0;z-index:9999;background:rgba(10,14,22,0.88);display:flex;align-items:center;justify-content:center;padding:20px;";
    modal.innerHTML = `
      <div style="width:100%;max-width:340px;background:#182132;border:1px solid #334155;border-radius:16px;padding:22px;color:#f1f5f9;font-family:system-ui,sans-serif;box-shadow:0 20px 50px rgba(0,0,0,0.5)">
        <h3 style="margin:0 0 8px;font-size:18px">🔒 黑武士烘豆機解鎖</h3>
        <p style="margin:0 0 14px;font-size:13px;color:#94a3b8;line-height:1.5">請輸入本機啟動時顯示的 6 碼 PIN（儲存在 <code>~/.config/meetate/roaster_pin</code>）。解鎖後本裝置 30 天內可一鍵控制與緊急停止。</p>
        <form id="roaster-pin-form" style="display:flex;flex-direction:column;gap:10px">
          <input id="roaster-pin-input" type="password" inputmode="numeric" autocomplete="one-time-code" placeholder="輸入 6 碼 PIN" required style="padding:11px 12px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#fff;font-size:16px;letter-spacing:4px;text-align:center" />
          <div id="roaster-pin-err" style="font-size:12px;color:#fca5a5;min-height:16px"></div>
          <button type="submit" style="padding:11px;border-radius:10px;border:0;background:#3b82f6;color:#fff;font-weight:700;font-size:14px;cursor:pointer">解鎖控制台</button>
        </form>
      </div>
    `;
    document.body.appendChild(modal);
    const form = modal.querySelector("#roaster-pin-form");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = modal.querySelector("#roaster-pin-input");
      const errEl = modal.querySelector("#roaster-pin-err");
      errEl.textContent = "";
      try {
        const resp = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: input.value.trim() }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          errEl.textContent = data.detail || "PIN 碼錯誤";
          input.select();
          return;
        }
        modal.remove();
        _pinModalOpen = false;
        location.reload();
      } catch (err) {
        errEl.textContent = err.message || "網路錯誤";
      }
    });
  }
  const errEl = modal.querySelector("#roaster-pin-err");
  if (errEl && errorMsg) errEl.textContent = errorMsg;
  _pinModalOpen = true;
  const input = modal.querySelector("#roaster-pin-input");
  if (input) setTimeout(() => input.focus(), 50);
}

async function api(url, method = "GET", body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showPinUnlockModal(data.detail || "請輸入 PIN 碼解鎖");
    throw new Error(data.detail || "需要 PIN 碼解鎖");
  }
  if (!res.ok) {
    throw new Error(data.detail || `請求失敗 (${res.status})`);
  }
  return data;
}

// ---- WebSocket Connection ----
function connectWS() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => {
    $("conn-dot").classList.add("online");
    clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send('{"type":"ping"}'); } catch (_) {}
      }
    }, 25000);
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "pong") return;
      if (msg.type === "roast_saved") {
        const ded = msg.inventory_deducted;
        if (ded) {
          const remTxt = ded.depleted
            ? "已用完（0g，已自動移出可選豆種）"
            : `剩餘 ${Math.round(ded.remaining_g)}g`;
          showToast(`❄️ 已下豆存檔 #${msg.roast_id}！自動扣庫存 ${Math.round(ded.deducted_g)}g（${remTxt}）`);
        } else {
          showToast(`❄️ 已下豆並自動儲存烘焙紀錄 #${msg.roast_id}！`);
        }
        loadBeanSuggestions();
        loadGreenBeans();
        if (document.getElementById("view-history")?.classList.contains("active")) {
          loadHistory();
        }
        return;
      }
      applyServerState(msg);
    } catch (e) {
      console.error(e);
    }
  };
  ws.onclose = (ev) => {
    clearInterval(wsPingTimer);
    $("conn-dot").classList.remove("online");
    if (ev && ev.code === 4401) {
      if (!_pinModalOpen) showPinUnlockModal("請輸入 PIN 碼解鎖");
      return;
    }
    setTimeout(connectWS, 2000);
  };
}

function applyServerState(msg, fromLocalSim = false) {
  if (!msg) return;
  if (!fromLocalSim) {
    lastCloudSnap = msg;
    if ("cloud_mode" in msg) state.cloud_mode = !!msg.cloud_mode;
    if ("bridge_online" in msg) state.bridge_online = !!msg.bridge_online;
    if ("bridge_device_id" in msg) state.bridge_device_id = msg.bridge_device_id || "";
    if ("pending_batch_count" in msg) state.pending_batch_count = msg.pending_batch_count || 0;
    if ("next_pending_batch" in msg) state.next_pending_batch = msg.next_pending_batch;
    if (Array.isArray(msg.in_stock_beans)) state.in_stock_beans = msg.in_stock_beans;
    if ("in_stock_bean_count" in msg) state.in_stock_bean_count = msg.in_stock_bean_count || 0;
    if ("ntfy_topic" in msg) state.ntfy_topic = msg.ntfy_topic || "";
    if ("active_batch_id" in msg) state.active_batch_id = msg.active_batch_id;
    if ("last_saved_roast_id" in msg) state.last_saved_roast_id = msg.last_saved_roast_id;
    // If browser offline simulator is running, keep cloud inventory/badges synced but don't overwrite live sim chart
    if (state.localSimActive) {
      if (msg.batch_meta && browserSim) browserSim.batchMeta = { ...msg.batch_meta };
      if ("ghost" in msg && browserSim && browserSim.phase === "IDLE") browserSim.ghost = msg.ghost;
      renderLiveUI();
      return;
    }
  }
  state.phase = msg.phase ?? state.phase;
  if ("preheat_target" in msg) state.preheat_target = msg.preheat_target;
  if ("preheat_ready" in msg) state.preheat_ready = msg.preheat_ready;
  if ("cooldown_target" in msg) state.cooldown_target = msg.cooldown_target;
  if ("auto_schedule" in msg) state.auto_schedule = msg.auto_schedule;
  if ("active_batch_id" in msg) state.active_batch_id = msg.active_batch_id;
  if ("pending_batch_count" in msg) state.pending_batch_count = msg.pending_batch_count || 0;
  if ("next_pending_batch" in msg) state.next_pending_batch = msg.next_pending_batch;
  if (Array.isArray(msg.in_stock_beans)) state.in_stock_beans = msg.in_stock_beans;
  if ("in_stock_bean_count" in msg) state.in_stock_bean_count = msg.in_stock_bean_count || 0;
  if ("last_saved_roast_id" in msg) state.last_saved_roast_id = msg.last_saved_roast_id;
  if ("ntfy_topic" in msg) state.ntfy_topic = msg.ntfy_topic || "";
  if (Array.isArray(msg.comm_log)) state.comm_log = msg.comm_log;
  if (msg.telemetry) state.telemetry = msg.telemetry;
  if (msg.metrics) state.metrics = msg.metrics;
  if (msg.events) state.events = msg.events;
  if (msg.batch_meta) state.batch_meta = msg.batch_meta;
  if ("ghost" in msg) state.ghost = msg.ghost;

  if (Array.isArray(msg.samples)) {
    state.samples = msg.samples;
  } else if (msg.latest_sample) {
    const s = msg.latest_sample;
    const last = state.samples[state.samples.length - 1];
    if (!last || s.t > last.t) {
      state.samples.push(s);
    } else if (s.t === last.t) {
      state.samples[state.samples.length - 1] = s;
    }
  }

  renderLiveUI();
  drawRoastChart($("roast-canvas"), {
    samples: state.samples,
    ghost: state.ghost,
    events: state.events,
    hoverX: state.hoverX,
    interactive: true,
  });
}

// ---- Render Live Console ----
function renderLiveUI() {
  const t = state.telemetry;
  const m = state.metrics;

  // Header indicators & Simulator Toggle (Default OFF = Real Hardware)
  // Two distinct error layers on Console page only:
  //   1. rpi_offline      : Cloud <-> Raspberry Pi disconnected (RPI unplugged / no Wi-Fi)
  //   2. tc4_disconnected : Raspberry Pi is online, but RPI <-> Black Knight TC4 USB controller failed
  //   3. online           : Full chain Cloud <-> RPI <-> TC4 Black Knight connected
  const isSim = state.localSimActive || t.mode === "simulator";
  const bridgeOnline = !state.cloud_mode || state.bridge_online;
  const hwConnected = bridgeOnline && !!t.connected;
  const dot = $("conn-dot");
  dot.classList.toggle("online", isSim || bridgeOnline);
  dot.classList.toggle("hw", !isSim && hwConnected);

  const hwBadge = $("hw-status-badge");
  if (isSim) {
    hwBadge.className = "hw-badge sim";
    hwBadge.textContent = "🧪 離線模擬中";
  } else if (!bridgeOnline) {
    hwBadge.className = "hw-badge rpi-off";
    hwBadge.textContent = "🔌 樹莓派離線";
  } else if (t.connected) {
    hwBadge.className = "hw-badge";
    hwBadge.textContent = `🟢 黑武士已連線 (${t.port})`;
  } else {
    hwBadge.className = "hw-badge offline";
    hwBadge.textContent = `⚠️ 樹莓派在線 · 黑武士未連線`;
  }

  const simToggle = $("btn-sim-toggle");
  simToggle.dataset.sim = isSim ? "true" : "false";
  $("sim-toggle-label").textContent = isSim ? "模擬模式：開" : "模擬模式：關";

  $("sim-bar").classList.toggle("hidden", !isSim);
  $("comm-card").classList.toggle("hidden", isSim || !bridgeOnline);
  $("comm-port-tag").textContent = t.port || "/dev/ttyUSB0";

  // Speed buttons
  document.querySelectorAll(".speed-btn").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.speed) === Math.round(t.sim_speed || 1));
  });

  // Layer 2 Error Banner (ONLY when Raspberry Pi IS online, but cannot reach Black Knight TC4 USB)
  const banner = $("alert-banner");
  if (!isSim && bridgeOnline && !t.connected) {
    const detail = t.last_error ? `（${t.last_error}）` : "";
    $("alert-text").textContent = `⚠️ 樹莓派已連上雲端，但無法連線至黑武士 TC4 控制器 (${t.port}) — 請檢查 USB 連線${detail}`;
    $("btn-reconnect-hw").classList.remove("hidden");
    banner.classList.remove("hidden");
  } else if (!isSim && bridgeOnline && t.last_error) {
    $("alert-text").textContent = `⚠️ ${t.last_error}`;
    $("btn-reconnect-hw").classList.remove("hidden");
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  // Preheat Ready / Near Drop Banner + Local Audio/Voice/Vibration Alerts
  const stBanner = $("status-banner");
  const isPreheatReady = state.phase === "PREHEAT" && state.preheat_ready;
  const isNearDrop = !!m.near_drop_alert;

  if (isPreheatReady && !lastNotifiedPreheat) {
    speakAlert(`預熱已達目標 ${Math.round(state.preheat_target)} 度，可以準備入豆！`, false);
  }
  lastNotifiedPreheat = isPreheatReady;

  if (isNearDrop && !lastNotifiedNearDrop) {
    speakAlert(`豆溫已達 ${t.bt.toFixed(0)} 度，即將到達目標下豆溫，請準備下豆冷卻！`, true);
  }
  lastNotifiedNearDrop = isNearDrop;

  // Notify when Full Cooldown completes (COOLDOWN -> IDLE)
  if (lastPhase === "COOLDOWN" && state.phase === "IDLE") {
    speakAlert(`全機冷卻完成，爐溫已降至 ${Math.round(state.cooldown_target)} 度以下，風扇與馬達已自動關閉！`, false);
    showToast("✅ 全機冷卻完成，所有風扇與馬達已自動關閉！");
  }
  lastPhase = state.phase;

  if (!isSim && !bridgeOnline) {
    stBanner.className = "status-banner rpi-offline";
    stBanner.textContent = "🔌 樹莓派目前離線（未開機或未連上網路）— 插電開機後將自動連線；離線時仍可管理生豆、排程、查紀錄或開啟模擬模式";
  } else if (state.phase === "COOLDOWN") {
    stBanner.className = "status-banner cool";
    stBanner.textContent = `❄️ 全機冷卻模式運行中：目前 ${t.bt.toFixed(1)}°C → 降至 ${Math.round(state.cooldown_target)}°C 後將自動關閉所有風扇與馬達`;
  } else if (isPreheatReady) {
    stBanner.className = "status-banner";
    stBanner.textContent = `✅ 預熱已達目標 ${state.preheat_target}°C（已自動停止升溫並恆溫保持中）— 請倒入生豆並按下「⬇️ 入豆 Charge」`;
  } else if (state.phase === "PREHEAT") {
    stBanner.className = "status-banner warn";
    stBanner.textContent = `🔥 智慧預測預熱中：目前 ${t.bt.toFixed(1)}°C → 目標 ${state.preheat_target}°C（依升溫慣性自動提前煞車防超溫）`;
  } else if (isNearDrop) {
    stBanner.className = "status-banner warn";
    stBanner.textContent = `🔔 接近曲線目標下豆溫（${state.ghost.drop_temp}°C）！請留意一爆聲與豆色，準備按「❄️ 下豆冷卻 Drop」`;
  } else {
    stBanner.className = "status-banner hidden";
  }

  // Cooldown button active highlight + Anti-misclick guard indicator
  $("btn-cooldown")?.classList.toggle("active", state.phase === "COOLDOWN");
  const isGuarded = state.phase === "ROASTING" && state.auto_schedule;
  $("guard-heat")?.classList.toggle("hidden", !isGuarded);
  $("guard-vent")?.classList.toggle("hidden", !isGuarded);

  // Mini live readout: on non-console tabs, only show when actively heating/roasting/cooling
  const miniEl = $("mini-live");
  if (miniEl) {
    const showMini = state.activeView === "console" || isSim || state.phase !== "IDLE";
    miniEl.classList.toggle("hidden", !showMini);
  }
  $("mini-bt").textContent = `${t.bt.toFixed(1)}°C`;
  $("mini-time").textContent = fmtTime(m.elapsed_sec);

  // KPI cards
  $("val-bt").innerHTML = `${t.bt.toFixed(1)}<span class="unit">°C</span>`;
  $("kpi-et").textContent = isSim ? `滾筒 ${t.et.toFixed(1)}°C` : `探針1 ${t.et.toFixed(1)}°C`;

  if (m.ghost_target_bt !== null && state.phase === "ROASTING") {
    const sign = m.ghost_delta_bt >= 0 ? "+" : "";
    $("val-ghost-delta").textContent = `參考 ${m.ghost_target_bt.toFixed(1)}°C (${sign}${m.ghost_delta_bt.toFixed(1)}°C)`;
  } else if (state.ghost) {
    $("val-ghost-delta").textContent = `目標入豆 ${state.ghost.charge_temp}°C → 下豆 ${state.ghost.drop_temp}°C`;
  } else {
    $("val-ghost-delta").textContent = "未載入參考曲線";
  }

  $("val-ror").innerHTML = `${m.ror.toFixed(1)}<span class="unit">°C/m</span>`;
  $("val-time").textContent = fmtTime(m.elapsed_sec);

  const phaseMap = {
    IDLE: ["待機 IDLE", ""],
    PREHEAT: ["預熱中 PREHEAT", "preheat"],
    ROASTING: ["烘焙中 ROASTING", "roasting"],
    COOLING: ["冷卻中 COOLING", "cooling"],
    COOLDOWN: ["全機冷卻 → 60°C", "cooling"],
    FINISHED: ["已完成 FINISHED", ""],
  };
  const [pLabel, pCls] = phaseMap[state.phase] || [state.phase, ""];
  const pEl = $("val-phase");
  pEl.textContent = pLabel;
  pEl.className = `phase-badge ${pCls}`;

  const tp = state.events.TP;
  $("val-tp").textContent = tp ? `回溫點 TP：${fmtTime(tp.t)} @ ${tp.bt}°C` : "回溫點 TP：自動偵測中";

  $("val-dtr").innerHTML = `${m.dtr_pct.toFixed(1)}<span class="unit">%</span>`;
  $("val-dt-time").textContent = state.events.FC_START
    ? `發展 ${fmtTime(m.dev_time_sec)}`
    : "待按「一爆 FCs」起算";
  $("pb-dry").style.width = `${m.drying_pct}%`;
  $("pb-mai").style.width = `${m.maillard_pct}%`;
  $("pb-dev").style.width = `${m.dtr_pct}%`;
  $("pct-dry").textContent = `${m.drying_pct.toFixed(0)}%`;
  $("pct-mai").textContent = `${m.maillard_pct.toFixed(0)}%`;
  $("pct-dev").textContent = `${m.dtr_pct.toFixed(0)}%`;

  // Sync weight, preheat & compact bean pills
  const wInp = $("inp-green-weight");
  if (document.activeElement !== wInp && state.batch_meta?.green_weight_g) {
    wInp.value = state.batch_meta.green_weight_g;
  }
  const pInp = $("inp-preheat-target");
  if (document.activeElement !== pInp && state.preheat_target) {
    pInp.value = Math.round(state.preheat_target);
  }
  renderLiveBeanSummary();

  // Nav pending batch badge, green bean count badge & Next Batch quick-launch strip
  const nbBadge = $("nav-batch-count");
  if (nbBadge) {
    nbBadge.textContent = String(state.pending_batch_count || 0);
    nbBadge.classList.toggle("hidden", !(state.pending_batch_count > 0));
  }
  const gbBadge = $("nav-beans-count");
  if (gbBadge) {
    gbBadge.textContent = String(state.in_stock_bean_count || 0);
    gbBadge.classList.toggle("hidden", !(state.in_stock_bean_count > 0));
  }
  const nextCard = $("next-batch-card");
  const nb = state.next_pending_batch;
  if (nextCard) {
    const canLaunchNext = nb && state.phase !== "ROASTING";
    nextCard.classList.toggle("hidden", !canLaunchNext);
    if (canLaunchNext) {
      const beanTxt = [nb.bean_country, nb.bean_process, nb.bean_farm].filter(Boolean).join(" · ") || "未命名豆種";
      const profTxt = nb.profile_name ? ` · ${nb.profile_name}` : "";
      $("next-batch-desc").textContent = `${beanTxt} (${nb.green_weight_g}g · 入豆 ${Math.round(nb.preheat_target)}°C${profTxt})`;
    }
  }

  // Auto-save status indicator
  const asEl = $("autosave-status");
  const editSavedBtn = $("btn-edit-saved");
  if (state.last_saved_roast_id) {
    asEl.textContent = `✅ 已於下豆時自動儲存紀錄 #${state.last_saved_roast_id}`;
    asEl.classList.add("saved");
    editSavedBtn.classList.remove("hidden");
  } else {
    asEl.textContent = "💡 按下「下豆冷卻 Drop」將自動儲存本次烘焙紀錄";
    asEl.classList.remove("saved");
    editSavedBtn.classList.add("hidden");
  }

  // Auto-schedule toggle pill
  const autoBtn = $("btn-auto-schedule");
  autoBtn.dataset.on = state.auto_schedule ? "true" : "false";
  autoBtn.classList.toggle("on", !!state.auto_schedule);
  autoBtn.textContent = state.auto_schedule ? "🤖 自動跟隨排程：開" : "✋ 手動控制（排程已暫停）";

  // Ghost bar & live stage info
  if (state.ghost) {
    $("ghost-name").textContent = state.ghost.name;
    $("ghost-meta").textContent = `入豆 ${state.ghost.charge_temp}°C · 下豆 ${state.ghost.drop_temp}°C · DTR ${state.ghost.dtr_target}`;
    $("btn-clear-ghost").classList.remove("hidden");
    const st = m.active_stage;
    if (st && state.phase === "ROASTING") {
      $("ghost-advisor").classList.remove("hidden");
      $("advisor-stage").textContent = `${state.auto_schedule ? "🤖 自動執行" : "📋 曲線參考"} · ${st.name} (${fmtTime(st.start_sec)}–${fmtTime(st.end_sec)})`;
      $("advisor-text").textContent = `火力 ${st.heat}% / 排風 ${st.vent}% — ${st.note}`;
    } else {
      $("ghost-advisor").classList.add("hidden");
    }
  } else {
    $("ghost-name").textContent = "未載入背景曲線";
    $("ghost-meta").textContent = "可至「烘豆曲線庫」選擇建議曲線作為背景參考";
    $("ghost-advisor").classList.add("hidden");
    $("btn-clear-ghost").classList.add("hidden");
  }

  // Hardware TX/RX log
  if (!isSim) {
    const logEl = $("comm-log");
    if (state.comm_log.length) {
      logEl.innerHTML = state.comm_log
        .slice()
        .reverse()
        .map((item) => {
          const cls = item.dir === "TX" ? "comm-tx" : item.dir === "ERR" ? "comm-err" : "comm-rx";
          return `<div class="comm-line"><span>${escapeHtml(item.ts)}</span><span class="${cls}">[${escapeHtml(item.dir)}]</span><span>${escapeHtml(item.text)}</span></div>`;
        })
        .join("");
    }
  }

  // Controls sync (avoid jumping while user drags slider)
  if (draggingSlider !== "heat") {
    $("rng-heat").value = t.heat;
    $("lbl-heat").textContent = t.heat;
  }
  if (draggingSlider !== "vent") {
    $("rng-vent").value = t.vent;
    $("lbl-vent").textContent = t.vent;
  }

  setToggleBtn($("btn-drum"), t.drum > 0);
  setToggleBtn($("btn-filter-toggle"), t.filter_fan > 0);
  setToggleBtn($("btn-cool-toggle"), t.cool > 0);

  // Event buttons & chips
  document.querySelectorAll(".ev-btn[data-ev]").forEach((btn) => {
    btn.classList.toggle("marked", Boolean(state.events[btn.dataset.ev]));
  });

  const order = ["CHARGE", "TP", "DRY_END", "FC_START", "FC_ROLLING", "FC_END", "SC_START", "DROP"];
  const chipsHtml = order
    .filter((k) => state.events[k])
    .map((k) => {
      const e = state.events[k];
      return `<span class="ev-chip">${escapeHtml(e.label)} <b>${fmtTime(e.t)}</b> (${e.bt}°C)</span>`;
    })
    .join("");
  $("event-chips").innerHTML = chipsHtml || '<span class="muted" style="font-size:12px;">尚未標記烘焙事件（按下「入豆 Charge」即開始計時記錄）</span>';
}

function setToggleBtn(btn, isOn) {
  btn.dataset.on = isOn ? "true" : "false";
  btn.textContent = isOn ? "ON" : "OFF";
}

// ---- Artisan-Style High-DPI Canvas Chart ----
function drawRoastChart(canvas, opts) {
  if (!canvas) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;

  const dpr = window.devicePixelRatio || 1;
  const w = Math.floor(rect.width);
  const h = Math.floor(rect.height);
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Clear background
  ctx.fillStyle = "#0c0e12";
  ctx.fillRect(0, 0, w, h);

  const pad = { left: 46, right: 42, top: 18, bottom: 28 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  const samples = opts.samples || [];
  const ghostCurve = opts.ghost?.curve || [];
  const events = opts.events || {};

  // X range: at least 12 min (720s), expands if longer
  const maxSampleT = samples.length ? samples[samples.length - 1].t : 0;
  const maxGhostT = ghostCurve.length ? ghostCurve[ghostCurve.length - 1].t : 0;
  const maxT = Math.max(720, Math.ceil(Math.max(maxSampleT, maxGhostT) / 60) * 60 + 60);

  const minBT = 40;
  const maxBT = 250;
  const maxRoR = 25;

  const xOf = (t) => pad.left + (t / maxT) * plotW;
  const yBT = (bt) => pad.top + plotH - ((bt - minBT) / (maxBT - minBT)) * plotH;
  const yRoR = (ror) => pad.top + plotH - (Math.max(0, Math.min(maxRoR, ror)) / maxRoR) * plotH;
  const yPct = (pct) => pad.top + plotH - (Math.max(0, Math.min(100, pct)) / 100) * (plotH * 0.28);

  // Grid lines (Horizontal BT every 25°C)
  ctx.strokeStyle = "#1c212c";
  ctx.lineWidth = 1;
  ctx.font = "11px JetBrains Mono, monospace";

  for (let bt = 50; bt <= 250; bt += 25) {
    const y = Math.round(yBT(bt)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();

    ctx.fillStyle = "#8892a6";
    ctx.textAlign = "right";
    ctx.fillText(`${bt}°`, pad.left - 6, y + 3);
  }

  // Right Y-axis labels (RoR 0..25)
  for (let r = 0; r <= 25; r += 5) {
    const y = yRoR(r);
    ctx.fillStyle = "#34d399";
    ctx.textAlign = "left";
    ctx.fillText(`${r}`, pad.left + plotW + 6, y + 3);
  }

  // Vertical time grid every 60s
  const stepSec = maxT > 900 ? 120 : 60;
  for (let t = 0; t <= maxT; t += stepSec) {
    const x = Math.round(xOf(t)) + 0.5;
    ctx.strokeStyle = "#181c25";
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, pad.top + plotH);
    ctx.stroke();

    ctx.fillStyle = "#8892a6";
    ctx.textAlign = "center";
    ctx.fillText(`${Math.floor(t / 60)}:00`, x, pad.top + plotH + 17);
  }

  // 150°C Yellowing & 196°C First Crack subtle guide bands
  ctx.save();
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = "rgba(234, 179, 8, 0.25)";
  ctx.beginPath();
  ctx.moveTo(pad.left, yBT(150));
  ctx.lineTo(pad.left + plotW, yBT(150));
  ctx.stroke();
  ctx.strokeStyle = "rgba(244, 63, 94, 0.28)";
  ctx.beginPath();
  ctx.moveTo(pad.left, yBT(197));
  ctx.lineTo(pad.left + plotW, yBT(197));
  ctx.stroke();
  ctx.restore();

  // ---- Ghost Reference Curve ----
  if (ghostCurve.length > 1) {
    // Ghost heat/vent subtle step in preview mode
    if (opts.showGhostHV) {
      ctx.save();
      ctx.fillStyle = "rgba(249, 115, 22, 0.14)";
      ctx.beginPath();
      ctx.moveTo(xOf(ghostCurve[0].t), pad.top + plotH);
      ghostCurve.forEach((p) => ctx.lineTo(xOf(p.t), yPct(p.heat || 0)));
      ctx.lineTo(xOf(ghostCurve[ghostCurve.length - 1].t), pad.top + plotH);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = "rgba(56, 189, 248, 0.7)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ghostCurve.forEach((p, i) => {
        const x = xOf(p.t), y = yPct(p.vent || 0);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }

    // Ghost BT dashed line
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = opts.showGhostHV ? "#f59e0b" : "rgba(148, 163, 184, 0.65)";
    ctx.lineWidth = opts.showGhostHV ? 2.4 : 1.8;
    ctx.beginPath();
    ghostCurve.forEach((p, i) => {
      const x = xOf(p.t), y = yBT(p.bt);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Ghost RoR dotted line
    ctx.setLineDash([2, 4]);
    ctx.strokeStyle = opts.showGhostHV ? "rgba(52, 211, 153, 0.75)" : "rgba(52, 211, 153, 0.32)";
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    let started = false;
    ghostCurve.forEach((p) => {
      if (p.t < 75) return;
      const x = xOf(p.t), y = yRoR(p.ror || 0);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  }

  // ---- Live Samples ----
  if (samples.length > 0) {
    // Heat area band
    ctx.save();
    ctx.fillStyle = "rgba(249, 115, 22, 0.16)";
    ctx.beginPath();
    ctx.moveTo(xOf(samples[0].t), pad.top + plotH);
    samples.forEach((p) => ctx.lineTo(xOf(p.t), yPct(p.heat)));
    ctx.lineTo(xOf(samples[samples.length - 1].t), pad.top + plotH);
    ctx.closePath();
    ctx.fill();

    // Heat top line
    ctx.strokeStyle = "rgba(249, 115, 22, 0.75)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    samples.forEach((p, i) => {
      const x = xOf(p.t), y = yPct(p.heat);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Vent line
    ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    samples.forEach((p, i) => {
      const x = xOf(p.t), y = yPct(p.vent);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // RoR line (start showing cleanly after TP / 45s)
    ctx.strokeStyle = "#34d399";
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    let rorStarted = false;
    samples.forEach((p) => {
      if (p.t < 45 || p.ror <= 0) return;
      const x = xOf(p.t), y = yRoR(p.ror);
      if (!rorStarted) { ctx.moveTo(x, y); rorStarted = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // BT main curve
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    samples.forEach((p, i) => {
      const x = xOf(p.t), y = yBT(p.bt);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Live head dot
    const last = samples[samples.length - 1];
    ctx.fillStyle = "#fbbf24";
    ctx.beginPath();
    ctx.arc(xOf(last.t), yBT(last.bt), 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // ---- Event Markers ----
  const evColors = {
    CHARGE: "#f59e0b",
    TP: "#38bdf8",
    DRY_END: "#eab308",
    FC_START: "#f43f5e",
    FC_ROLLING: "#fb923c",
    FC_END: "#fb7185",
    SC_START: "#ef4444",
    DROP: "#34d399",
  };
  Object.entries(events).forEach(([key, ev]) => {
    const x = xOf(ev.t);
    const y = yBT(ev.bt);
    const col = evColors[key] || "#e2e8f0";
    ctx.save();
    ctx.strokeStyle = col;
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, pad.top + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();

    const shortLabel = key === "CHARGE" ? "入豆" :
      key === "TP" ? "TP" :
      key === "DRY_END" ? "轉黃" :
      key === "FC_START" ? "一爆" :
      key === "FC_ROLLING" ? "一爆密" :
      key === "FC_END" ? "一爆畢" :
      key === "SC_START" ? "二爆" : "下豆";
    ctx.font = "bold 10px Noto Sans TC, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(`${shortLabel} ${ev.bt}°`, x, Math.max(pad.top + 11, y - 9));
    ctx.restore();
  });

  // ---- Hover Crosshair ----
  if (opts.interactive && opts.hoverX !== null && opts.hoverX >= pad.left && opts.hoverX <= pad.left + plotW) {
    const tHover = ((opts.hoverX - pad.left) / plotW) * maxT;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.28)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(opts.hoverX, pad.top);
    ctx.lineTo(opts.hoverX, pad.top + plotH);
    ctx.stroke();
    ctx.restore();

    const nearest = (arr) => {
      if (!arr.length) return null;
      let best = arr[0], bd = Infinity;
      for (const p of arr) {
        const d = Math.abs(p.t - tHover);
        if (d < bd) { bd = d; best = p; }
      }
      return bd <= 20 ? best : null;
    };
    const sp = nearest(samples);
    const gp = nearest(ghostCurve);
    const parts = [`時間 ${fmtTime(tHover)}`];
    if (sp) parts.push(`BT ${sp.bt}°C`, `RoR ${sp.ror}`, `火力 ${sp.heat}%`, `排風 ${sp.vent}%`);
    if (gp) parts.push(`參考 ${gp.bt}°C`);
    const readoutEl = $(opts.hoverReadoutId || "chart-hover");
    if (readoutEl) readoutEl.textContent = parts.join(" · ");
  }
}

function renderChartLegendBar(readoutId = "", includeGhost = false) {
  return `
    <div class="chart-legend-box">
      <div class="chart-legend">
        <span class="leg"><i class="dot dot-bt"></i>豆溫 BT (°C・左軸)</span>
        <span class="leg"><i class="dot dot-ror"></i>升溫率 RoR (°C/m・右軸)</span>
        ${includeGhost ? '<span class="leg"><i class="dot dot-ghost"></i>參考曲線</span>' : ""}
        <span class="leg"><i class="dot dot-heat"></i>火力 Heat (%)</span>
        <span class="leg"><i class="dot dot-vent"></i>排風 Vent (%)</span>
        <span class="leg"><i class="dot dot-de"></i>150°C / 轉黃 DE</span>
        <span class="leg"><i class="dot dot-fc"></i>197°C / 一爆 FCs</span>
        <span class="leg"><i class="dot dot-fcr"></i>一爆密集 FCr</span>
        <span class="leg"><i class="dot dot-tp"></i>回溫點 TP</span>
        <span class="leg"><i class="dot dot-drop"></i>下豆 Drop</span>
      </div>
      ${readoutId ? `<div class="chart-hover-readout" id="${readoutId}">滑鼠移至曲線可查看各時間點數值</div>` : ""}
    </div>
  `;
}

// ---- Profiles Library UI ----
async function loadProfiles() {
  const data = await api("/api/profiles");
  state.profiles = data.profiles || [];
  renderProfileList();
  renderProfileDetail();
}

function getFilteredProfiles() {
  return state.profiles.filter((p) => {
    const levelOk = state.filterLevel === "all" || p.roast_level === state.filterLevel;
    const traitOk =
      state.filterTrait === "all" ||
      (p.tags || []).includes(state.filterTrait) ||
      p.origin.includes(state.filterTrait) ||
      p.region_group === state.filterTrait;
    return levelOk && traitOk;
  });
}

function renderProfileList() {
  const list = getFilteredProfiles();
  const container = $("profile-list");
  if (!list.length) {
    container.innerHTML = '<div class="card empty-state">此篩選條件下沒有符合的曲線，請切換其他分頁或特性。</div>';
    return;
  }
  if (!list.some((p) => p.id === state.selectedProfileId)) {
    state.selectedProfileId = list[0].id;
  }

  container.innerHTML = list
    .map((p) => {
      const sel = p.id === state.selectedProfileId ? "selected" : "";
      const feat = p.featured ? '<span class="badge badge-featured">⭐ 推薦</span>' : "";
      return `
        <div class="profile-item ${sel}" data-id="${p.id}">
          <div class="pi-top">
            <div class="pi-name">${escapeHtml(p.name)}</div>
            ${feat}
          </div>
          <div class="pi-sub">${escapeHtml(p.subtitle)}</div>
          <div class="pi-tags">
            <span class="tag tag-roast tag-${p.roast_level}">${escapeHtml(p.roast_level_label)}</span>
            <span class="tag">${escapeHtml(p.origin)}</span>
            <span class="tag">${escapeHtml(p.process)}</span>
          </div>
          <div class="pi-stats">
            <span>入豆 ${p.charge_temp}°C</span>
            <span>一爆 ${p.fc_start_target.bt}°C</span>
            <span>下豆 ${p.drop_temp}°C</span>
            <span>總時 ${fmtTime(p.total_time_sec)}</span>
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".profile-item").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedProfileId = el.dataset.id;
      renderProfileList();
      renderProfileDetail();
    });
  });
}

function renderProfileDetail() {
  const p = state.profiles.find((x) => x.id === state.selectedProfileId);
  const box = $("profile-detail");
  if (!p) {
    box.innerHTML = '<div class="empty-state">請選擇一條曲線</div>';
    return;
  }

  const isLoaded = state.ghost && state.ghost.id === p.id;
  box.innerHTML = `
    <div class="pd-header">
      <div>
        <h3>${escapeHtml(p.name)}</h3>
        <div class="muted">${escapeHtml(p.bean_type)} · ${escapeHtml(p.density)} · ${escapeHtml(p.process)}</div>
      </div>
      <button class="btn btn-amber" id="btn-load-profile-ghost">
        ${isLoaded ? "✓ 已載入為背景曲線（前往控制台）" : "📌 套用為背景參考曲線"}
      </button>
    </div>

    ${renderChartLegendBar("", false)}
    <div class="pd-preview-wrap">
      <canvas id="profile-preview-canvas"></canvas>
    </div>

    <div class="spec-grid">
      <div class="spec-box"><div class="spec-k">建議豆量 (黑武士)</div><div class="spec-v">${p.batch_size_g} g</div></div>
      <div class="spec-box"><div class="spec-k">入豆溫 Charge</div><div class="spec-v">${p.charge_temp} °C</div></div>
      <div class="spec-box"><div class="spec-k">預估轉黃 DE</div><div class="spec-v">${fmtTime(p.dry_end_target.t)} @ ${p.dry_end_target.bt}°C</div></div>
      <div class="spec-box"><div class="spec-k">預估一爆 FCs</div><div class="spec-v">${fmtTime(p.fc_start_target.t)} @ ${p.fc_start_target.bt}°C</div></div>
      <div class="spec-box"><div class="spec-k">目標發展率 DTR</div><div class="spec-v">${escapeHtml(p.dtr_target)}</div></div>
      <div class="spec-box"><div class="spec-k">目標下豆溫 / 總時</div><div class="spec-v">${p.drop_temp}°C / ${fmtTime(p.total_time_sec)}</div></div>
    </div>

    <div class="detail-section">
      <h4>🧠 烘豆邏輯與手法解析</h4>
      <div class="logic-text">${renderBoldText(p.roasting_logic)}</div>
    </div>

    <div class="detail-section">
      <h4>🎛️ 分段火力與排風參考表</h4>
      <table class="stage-table">
        <thead>
          <tr><th>階段</th><th>時間區間</th><th>火力 OT1</th><th>排風 OT2</th><th>操作重點</th></tr>
        </thead>
        <tbody>
          ${p.stages
            .map(
              (st) => `
              <tr>
                <td><strong>${escapeHtml(st.name)}</strong></td>
                <td class="mono">${fmtTime(st.start_sec)} – ${fmtTime(st.end_sec)}</td>
                <td class="mono heat-text">${st.heat}%</td>
                <td class="mono vent-text">${st.vent}%</td>
                <td>${escapeHtml(st.note)}</td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>
    </div>

    <div class="form-row-2">
      <div class="detail-section">
        <h4>☕ 預期風味表現</h4>
        <ul class="flavor-list">
          ${p.flavor_notes.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}
        </ul>
      </div>
      <div class="detail-section">
        <h4>💡 黑武士實戰小叮嚀</h4>
        <ul class="tips-list">
          ${p.skywalker_tips.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}
        </ul>
      </div>
    </div>
  `;

  // Draw mini preview chart
  requestAnimationFrame(() => {
    const mockEvents = {
      CHARGE: { t: 0, bt: p.charge_temp },
      TP: p.tp_target,
      DRY_END: p.dry_end_target,
      FC_START: p.fc_start_target,
      DROP: { t: p.total_time_sec, bt: p.drop_temp },
    };
    drawRoastChart($("profile-preview-canvas"), {
      samples: [],
      ghost: { curve: p.curve },
      events: mockEvents,
      showGhostHV: true,
      interactive: false,
    });
  });

  $("btn-load-profile-ghost").addEventListener("click", async () => {
    try {
      await api("/api/ghost", "POST", { source: "preset", id: p.id });
      showToast(`已載入背景曲線：${p.name}`);
      switchView("console");
    } catch (e) {
      showToast(e.message);
    }
  });
}

// ---- Tag-Based 3-Part Bean Picker (Modal + Compact Summary) ----
async function loadBeanSuggestions() {
  try {
    const data = await api("/api/beans/suggestions");
    state.beanSuggestions = {
      countries: data.countries || [],
      processes: data.processes || [],
      farms: data.farms || [],
    };
  } catch (_) {}
}

function setTagManageMode(on) {
  state.tagManageMode = !!on;
  ["btn-manage-tags-bean", "btn-manage-tags-save", "btn-manage-tags-batch", "btn-manage-tags-gb"].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.classList.toggle("managing", state.tagManageMode);
    btn.textContent = state.tagManageMode ? "✓ 完成刪除" : "🗑️ 刪除舊標籤";
  });
  ["manage-hint-bean", "manage-hint-save", "manage-hint-batch", "manage-hint-gb"].forEach((id) => {
    const h = $(id);
    if (h) h.classList.toggle("hidden", !state.tagManageMode);
  });
  renderBeanModalTags();
  renderModalBeanTags();
  renderBatchModalTags();
  renderGreenBeanModalTags();
}

async function deleteBeanTag(kind, value) {
  try {
    const res = await api("/api/beans/tags", "DELETE", { kind, value });
    if (res.suggestions) {
      state.beanSuggestions = res.suggestions;
    } else {
      await loadBeanSuggestions();
    }
    renderBeanModalTags();
    renderModalBeanTags();
    renderBatchModalTags();
    renderGreenBeanModalTags();
    showToast(`已刪除標籤：${value}`);
  } catch (err) {
    showToast(err.message);
  }
}

function parseMultiTokens(str) {
  return String(str || "")
    .split(/[\s,，、·]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function toggleMultiToken(currentStr, tag) {
  const tokens = parseMultiTokens(currentStr);
  const idx = tokens.indexOf(tag);
  if (idx >= 0) {
    tokens.splice(idx, 1);
  } else {
    tokens.push(tag);
  }
  return tokens.join(" ");
}

function renderTagGroup(containerId, kind, items, currentValue, onSelect, multi = false) {
  const box = $(containerId);
  if (!box) return;
  const cur = (currentValue || "").trim();
  const activeSet = multi ? new Set(parseMultiTokens(cur)) : new Set(cur ? [cur] : []);
  const list = [...items];

  if (!list.length) {
    box.innerHTML = '<span class="tp-empty">尚無已儲存標籤，直接於下方輸入並儲存後即會加入</span>';
    return;
  }

  box.innerHTML = list
    .map((item) => {
      if (state.tagManageMode) {
        return `<button type="button" class="bean-tag-btn deletable" data-val="${escapeHtml(item)}" title="點擊刪除此標籤">${escapeHtml(item)} ×</button>`;
      }
      return `<button type="button" class="bean-tag-btn ${activeSet.has(item) ? "active" : ""}" data-val="${escapeHtml(item)}">${escapeHtml(item)}</button>`;
    })
    .join("");

  box.querySelectorAll(".bean-tag-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.tagManageMode) {
        deleteBeanTag(kind, btn.dataset.val);
      } else {
        onSelect(btn.dataset.val);
      }
    });
  });
}

function renderLiveBeanSummary() {
  const box = $("live-bean-pills");
  if (!box) return;
  const m = state.batch_meta || {};
  const pills = [];
  if (m.bean_country) pills.push(`<span class="tag">🌍 ${escapeHtml(m.bean_country)}</span>`);
  if (m.bean_process) pills.push(`<span class="tag">🧪 ${escapeHtml(m.bean_process)}</span>`);
  parseMultiTokens(m.bean_farm).forEach((tok) => {
    pills.push(`<span class="tag">🏡 ${escapeHtml(tok)}</span>`);
  });
  if (m.green_bean_id) {
    const linked = state.in_stock_beans.find((b) => b.id === m.green_bean_id);
    if (linked) {
      pills.push(`<span class="tag tag-stock" title="下豆後將自動扣除本鍋生豆重量">📦 庫存 ${Math.round(linked.remaining_weight_g)}g</span>`);
    }
  }
  box.innerHTML = pills.length
    ? pills.join("")
    : '<span class="muted" style="font-size:12px;">尚未設定豆種，請點右側「🌱 選豆／編輯」</span>';
}

function renderInventoryQuickPicker(containerId, clearBtnId, selectedId, onPick) {
  const box = $(containerId);
  const clrBtn = $(clearBtnId);
  if (!box) return;
  const avail = state.in_stock_beans || [];
  if (clrBtn) clrBtn.classList.toggle("hidden", !selectedId);
  if (!avail.length) {
    box.innerHTML = '<div class="muted" style="font-size:12px;">目前沒有庫存中的生豆，可至「🌱 生豆管理」新增或於下方手動輸入。</div>';
    return;
  }
  box.innerHTML = avail
    .map((b) => {
      const active = Number(selectedId) === b.id ? "active" : "";
      const rem = Math.round(b.remaining_weight_g || 0);
      const pots = Math.max(1, Math.floor(rem / 300));
      return `
        <button type="button" class="inv-pick-btn ${active}" data-id="${b.id}">
          <span class="inv-pick-name">${escapeHtml(b.bean_name || "未命名生豆")}</span>
          <span class="inv-pick-sub">剩 ${rem}g（約 ${pots} 鍋）</span>
        </button>
      `;
    })
    .join("");
  box.querySelectorAll(".inv-pick-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bean = avail.find((x) => x.id === Number(btn.dataset.id));
      if (bean) onPick(bean);
    });
  });
}

function renderBeanModalTags() {
  const c = $("bean-country-input").value.trim();
  const p = $("bean-process-input").value.trim();
  const f = $("bean-farm-input").value.trim();
  const selInvId = Number($("bean-green-bean-id")?.value || 0) || null;

  renderInventoryQuickPicker("live-inv-picker", "btn-live-clear-inv", selInvId, (bean) => {
    $("bean-green-bean-id").value = String(bean.id);
    $("bean-country-input").value = bean.bean_country || "";
    $("bean-process-input").value = bean.bean_process || "";
    $("bean-farm-input").value = bean.bean_farm || "";
    renderBeanModalTags();
  });

  renderTagGroup("bean-country-tags", "countries", state.beanSuggestions.countries, c, (val) => {
    $("bean-country-input").value = val;
    renderBeanModalTags();
  });
  renderTagGroup("bean-process-tags", "processes", state.beanSuggestions.processes, p, (val) => {
    $("bean-process-input").value = val;
    renderBeanModalTags();
  });
  renderTagGroup(
    "bean-farm-tags",
    "farms",
    state.beanSuggestions.farms,
    f,
    (val) => {
      $("bean-farm-input").value = toggleMultiToken($("bean-farm-input").value, val);
      renderBeanModalTags();
    },
    true
  );
}

function renderModalBeanTags() {
  const c = $("save-country").value.trim();
  const p = $("save-process").value.trim();
  const f = $("save-farm").value.trim();

  renderTagGroup("modal-country-tags", "countries", state.beanSuggestions.countries, c, (val) => {
    $("save-country").value = val;
    renderModalBeanTags();
  });
  renderTagGroup("modal-process-tags", "processes", state.beanSuggestions.processes, p, (val) => {
    $("save-process").value = val;
    renderModalBeanTags();
  });
  renderTagGroup(
    "modal-farm-tags",
    "farms",
    state.beanSuggestions.farms,
    f,
    (val) => {
      $("save-farm").value = toggleMultiToken($("save-farm").value, val);
      renderModalBeanTags();
    },
    true
  );
}

function composeBeanTitle(country, process, farm, level) {
  const main = [country, process, farm].map((s) => (s || "").trim()).filter(Boolean).join(" · ");
  if (!main) return level ? `烘焙紀錄 (${level})` : "未命名烘焙紀錄";
  return level ? `${main} (${level})` : main;
}

function renderBatchModalTags() {
  const cEl = $("batch-country-input");
  if (!cEl) return;
  const c = cEl.value.trim();
  const p = $("batch-process-input").value.trim();
  const f = $("batch-farm-input").value.trim();
  const selInvId = Number($("batch-green-bean-id")?.value || 0) || null;

  renderInventoryQuickPicker("batch-inv-picker", "btn-batch-clear-inv", selInvId, (bean) => {
    $("batch-green-bean-id").value = String(bean.id);
    $("batch-country-input").value = bean.bean_country || "";
    $("batch-process-input").value = bean.bean_process || "";
    $("batch-farm-input").value = bean.bean_farm || "";
    if (bean.default_profile_id) {
      $("batch-profile-select").value = bean.default_profile_id;
      const prof = state.profiles.find((x) => x.id === bean.default_profile_id);
      if (prof) $("batch-preheat-input").value = prof.charge_temp;
    }
    const rem = Math.round(bean.remaining_weight_g || 0);
    const curW = Number($("batch-weight-input").value) || 320;
    if (rem >= 50 && rem < curW) {
      $("batch-weight-input").value = rem;
      syncWeightPresetActive(rem);
    }
    renderBatchModalTags();
  });

  renderTagGroup("batch-country-tags", "countries", state.beanSuggestions.countries, c, (val) => {
    $("batch-country-input").value = val;
    renderBatchModalTags();
  });
  renderTagGroup("batch-process-tags", "processes", state.beanSuggestions.processes, p, (val) => {
    $("batch-process-input").value = val;
    renderBatchModalTags();
  });
  renderTagGroup(
    "batch-farm-tags",
    "farms",
    state.beanSuggestions.farms,
    f,
    (val) => {
      $("batch-farm-input").value = toggleMultiToken($("batch-farm-input").value, val);
      renderBatchModalTags();
    },
    true
  );
}

function populateBatchProfileSelect(selectedId = "") {
  const sel = $("batch-profile-select");
  if (!sel) return;
  const opts = ['<option value="">（不套用預設曲線，純手動）</option>'].concat(
    state.profiles.map(
      (p) => `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.roast_level_label)}] ${escapeHtml(p.name)} (入豆 ${p.charge_temp}°C)</option>`
    )
  );
  sel.innerHTML = opts.join("");
  sel.value = selectedId || (state.profiles[0]?.id || "");
}

function syncWeightPresetActive(val) {
  document.querySelectorAll(".weight-preset").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.w) === Number(val));
  });
}

function openBatchModal(existing = null) {
  populateBatchProfileSelect(existing ? existing.profile_id : state.ghost?.id || state.profiles[0]?.id || "");
  $("modal-batch-title").textContent = existing ? "✏️ 編輯烘豆批次" : "📋 新增待烘批次";
  $("btn-batch-submit").textContent = existing ? "✓ 儲存變更" : "✓ 加入排程";
  $("batch-edit-id").value = existing ? String(existing.id) : "";
  $("batch-green-bean-id").value = existing && existing.green_bean_id ? String(existing.green_bean_id) : "";
  $("batch-country-input").value = existing ? (existing.bean_country || "") : "";
  $("batch-process-input").value = existing ? (existing.bean_process || "") : "";
  $("batch-farm-input").value = existing ? (existing.bean_farm || "") : "";
  const w = existing ? (existing.green_weight_g || 350) : 350;
  $("batch-weight-input").value = w;
  syncWeightPresetActive(w);
  const selProf = state.profiles.find((p) => p.id === $("batch-profile-select").value);
  $("batch-preheat-input").value = existing
    ? Math.round(existing.preheat_target || 200)
    : (selProf ? selProf.charge_temp : 200);
  $("batch-notes-input").value = existing ? (existing.notes || "") : "";
  setTagManageMode(false);
  $("modal-batch").classList.remove("hidden");
}

async function loadBatches() {
  const data = await api("/api/batches");
  state.batches = data.batches || [];
  renderBatchList();
}

async function launchBatch(batchId, startPreheat) {
  try {
    const res = await api(`/api/batches/${batchId}/start`, "POST", { start_preheat: startPreheat });
    if (res?.warning) {
      showToast(res.warning);
    } else {
      showToast(startPreheat ? "🔥 已載入批次並開始自動預熱！" : "📌 已載入批次參數至控制台！");
    }
    switchView("console");
  } catch (err) {
    showToast(err.message);
  }
}

function renderBatchList() {
  const box = $("batch-list");
  if (!box) return;
  if (!state.batches.length) {
    box.innerHTML =
      '<div class="card empty-state">目前還沒有排定的烘豆批次。<br/>點右上角「<b>＋ 新增待烘批次</b>」，預先選好今天要烘的豆種、重量與曲線，烘完一鍋就能一鍵開啟下一鍋！</div>';
    return;
  }

  let pendingSeq = 0;
  box.innerHTML = state.batches
    .map((b) => {
      const isPending = b.status === "pending";
      const isActive = b.status === "active";
      const isDone = b.status === "done";
      if (isPending) pendingSeq += 1;

      const statusBadge = isActive
        ? '<span class="batch-status bs-active">🔥 本鍋進行中</span>'
        : isDone
        ? '<span class="batch-status bs-done">✅ 已完成</span>'
        : `<span class="batch-status bs-pending">⏳ 待烘 #${pendingSeq}</span>`;

      const pills = [];
      if (b.bean_country) pills.push(`<span class="tag">🌍 ${escapeHtml(b.bean_country)}</span>`);
      if (b.bean_process) pills.push(`<span class="tag">🧪 ${escapeHtml(b.bean_process)}</span>`);
      parseMultiTokens(b.bean_farm).forEach((tok) => {
        pills.push(`<span class="tag">🏡 ${escapeHtml(tok)}</span>`);
      });
      if (!pills.length) pills.push('<span class="tag">未命名豆種</span>');

      return `
        <div class="batch-card status-${b.status}" data-id="${b.id}">
          <div class="batch-left">
            <div class="batch-top">
              ${statusBadge}
              <div class="bean-pills" style="margin:0;">${pills.join("")}</div>
            </div>
            <div class="batch-meta-line">
              <span>⚖️ <b>${b.green_weight_g}g</b></span>
              <span>📈 ${escapeHtml(b.profile_name || "純手動模式")}</span>
              <span>🔥 入豆 <b>${Math.round(b.preheat_target || 200)}°C</b></span>
              ${b.notes ? `<span class="muted">📝 ${escapeHtml(b.notes)}</span>` : ""}
            </div>
          </div>
          <div class="batch-actions">
            ${
              !isDone
                ? `<button class="btn btn-amber btn-sm b-start-preheat">🔥 載入並預熱</button>
                   <button class="btn btn-outline btn-sm b-start-load">📌 僅載入</button>`
                : ""
            }
            ${
              isPending
                ? `<button class="btn btn-outline btn-xs b-up" title="往上移">↑</button>
                   <button class="btn btn-outline btn-xs b-down" title="往下移">↓</button>`
                : ""
            }
            <button class="btn btn-outline btn-xs b-dup" title="複製一鍋相同設定">📋 複製</button>
            <button class="btn btn-outline btn-xs b-edit">✏️ 編輯</button>
            <button class="btn btn-danger btn-xs b-del" title="刪除">🗑️</button>
          </div>
        </div>
      `;
    })
    .join("");

  box.querySelectorAll(".batch-card").forEach((card) => {
    const id = Number(card.dataset.id);
    const batch = state.batches.find((x) => x.id === id);
    card.querySelector(".b-start-preheat")?.addEventListener("click", () => launchBatch(id, true));
    card.querySelector(".b-start-load")?.addEventListener("click", () => launchBatch(id, false));
    card.querySelector(".b-up")?.addEventListener("click", async () => {
      await api(`/api/batches/${id}/move`, "POST", { direction: "up" });
      loadBatches();
    });
    card.querySelector(".b-down")?.addEventListener("click", async () => {
      await api(`/api/batches/${id}/move`, "POST", { direction: "down" });
      loadBatches();
    });
    card.querySelector(".b-dup")?.addEventListener("click", async () => {
      await api(`/api/batches/${id}/duplicate`, "POST");
      showToast("已複製一鍋待烘批次！");
      loadBatches();
    });
    card.querySelector(".b-edit")?.addEventListener("click", async () => {
      await loadBeanSuggestions();
      openBatchModal(batch);
    });
    card.querySelector(".b-del")?.addEventListener("click", async () => {
      await api(`/api/batches/${id}`, "DELETE");
      showToast("已刪除該批次");
      loadBatches();
    });
  });
}

// ---- Green Bean Inventory UI ----
async function loadGreenBeans() {
  const data = await api("/api/green_beans");
  state.greenBeans = data.beans || [];
  state.in_stock_beans = state.greenBeans.filter((b) => b.in_stock);
  state.in_stock_bean_count = state.in_stock_beans.length;
  renderGreenBeansView();
}

function populateGreenBeanProfileSelect(selectedId = "") {
  const sel = $("gb-profile-select");
  if (!sel) return;
  const opts = ['<option value="">（不指定預設曲線）</option>'].concat(
    state.profiles.map(
      (p) => `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.roast_level_label)}] ${escapeHtml(p.name)}</option>`
    )
  );
  sel.innerHTML = opts.join("");
  sel.value = selectedId || "";
}

function renderGreenBeanModalTags() {
  const cEl = $("gb-country-input");
  if (!cEl) return;
  const c = cEl.value.trim();
  const p = $("gb-process-input").value.trim();
  const f = $("gb-farm-input").value.trim();

  renderTagGroup("gb-country-tags", "countries", state.beanSuggestions.countries, c, (val) => {
    $("gb-country-input").value = val;
    renderGreenBeanModalTags();
  });
  renderTagGroup("gb-process-tags", "processes", state.beanSuggestions.processes, p, (val) => {
    $("gb-process-input").value = val;
    renderGreenBeanModalTags();
  });
  renderTagGroup(
    "gb-farm-tags",
    "farms",
    state.beanSuggestions.farms,
    f,
    (val) => {
      $("gb-farm-input").value = toggleMultiToken($("gb-farm-input").value, val);
      renderGreenBeanModalTags();
    },
    true
  );
}

function openGreenBeanModal(existing = null) {
  populateGreenBeanProfileSelect(existing ? existing.default_profile_id : "");
  $("modal-gb-title").textContent = existing ? "✏️ 編輯生豆庫存" : "🌱 新增生豆庫存";
  $("btn-gb-submit").textContent = existing ? "✓ 儲存變更" : "✓ 新增生豆";
  $("gb-edit-id").value = existing ? String(existing.id) : "";
  $("gb-country-input").value = existing ? (existing.bean_country || "") : "";
  $("gb-process-input").value = existing ? (existing.bean_process || "") : "";
  $("gb-farm-input").value = existing ? (existing.bean_farm || "") : "";
  $("gb-initial-g").value = existing ? Math.round(existing.initial_weight_g || 990) : 990;
  $("gb-remaining-g").value = existing ? Math.round(existing.remaining_weight_g || 0) : 990;
  $("gb-purchase-date").value = existing ? (existing.purchase_date || "") : fmtDateKey(Date.now() / 1000);
  $("gb-notes-input").value = existing ? (existing.notes || "") : "";
  setTagManageMode(false);
  $("modal-green-bean").classList.remove("hidden");
}

function renderGreenBeansView() {
  const listEl = $("green-bean-list");
  const statsEl = $("beans-summary-stats");
  if (!listEl) return;

  const all = state.greenBeans || [];
  const inStock = all.filter((b) => b.in_stock);
  const depleted = all.filter((b) => !b.in_stock);
  const totalRem = inStock.reduce((acc, b) => acc + Number(b.remaining_weight_g || 0), 0);

  if (statsEl) {
    statsEl.innerHTML = `
      <span class="beans-stat-pill">📦 庫存中 <b>${inStock.length}</b> 款</span>
      <span class="beans-stat-pill">⚖️ 總剩餘 <b>${Math.round(totalRem).toLocaleString()} g</b></span>
      <span class="beans-stat-pill">✅ 已烘完 <b>${depleted.length}</b> 款</span>
    `;
  }

  const shown = state.greenBeanFilter === "in_stock" ? inStock : all;
  if (!shown.length) {
    listEl.innerHTML =
      '<div class="card empty-state" style="grid-column:1/-1;">目前此分類下沒有生豆。<br/>點右上角「<b>＋ 新增生豆</b>」建檔，烘豆時就能直接點選並自動扣庫存！</div>';
    return;
  }

  listEl.innerHTML = shown
    .map((b) => {
      const initG = Math.max(1, Number(b.initial_weight_g || 990));
      const remG = Math.max(0, Number(b.remaining_weight_g || 0));
      const pct = Math.max(0, Math.min(100, (remG / initG) * 100));
      const isDepleted = !b.in_stock;
      const isLow = !isDepleted && remG <= 350;
      const cls = isDepleted ? "depleted" : isLow ? "low-stock" : "";
      const estPots = remG > 0 ? Math.max(1, Math.floor(remG / 320)) : 0;
      const prof = state.profiles.find((p) => p.id === b.default_profile_id);

      const pills = [];
      if (b.bean_country) pills.push(`<span class="tag">🌍 ${escapeHtml(b.bean_country)}</span>`);
      if (b.bean_process) pills.push(`<span class="tag">🧪 ${escapeHtml(b.bean_process)}</span>`);
      parseMultiTokens(b.bean_farm).forEach((tok) => {
        pills.push(`<span class="tag">🏡 ${escapeHtml(tok)}</span>`);
      });

      return `
        <div class="gb-card ${cls}" data-id="${b.id}">
          <div class="gb-head">
            <div class="bean-pills" style="margin:0;">${pills.join("") || '<span class="tag">未命名生豆</span>'}</div>
            <span class="gb-stock-badge">${isDepleted ? "已用完 0g" : `剩 ${Math.round(remG)}g`}</span>
          </div>
          <div class="gb-bar-wrap">
            <div class="gb-bar-track"><div class="gb-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
            <div class="gb-bar-meta">
              <span>${Math.round(remG)}g / ${Math.round(b.initial_weight_g || 0)}g (${pct.toFixed(0)}%)</span>
              <span>${isDepleted ? "已自動移出可選豆種" : `約可再烘 ${estPots} 鍋`}</span>
            </div>
          </div>
          <div class="gb-meta-line">
            ${prof ? `<span>📈 ${escapeHtml(prof.name)}</span>` : ""}
            ${b.purchase_date ? `<span>📅 ${escapeHtml(b.purchase_date)}</span>` : ""}
            ${b.notes ? `<span>📝 ${escapeHtml(b.notes)}</span>` : ""}
          </div>
          <div class="gb-actions">
            ${
              !isDepleted
                ? `<button class="btn btn-amber btn-xs gb-select-live">🔥 選為本鍋烘豆</button>
                   <button class="btn btn-outline btn-xs gb-add-batch">📋 加入待烘批次</button>`
                : ""
            }
            <button class="btn btn-outline btn-xs gb-restock" title="補貨 +990g">＋補 990g</button>
            <button class="btn btn-outline btn-xs gb-edit">✏️ 編輯</button>
            <button class="btn btn-danger btn-xs gb-del" title="刪除">🗑️</button>
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".gb-card").forEach((card) => {
    const id = Number(card.dataset.id);
    const bean = state.greenBeans.find((x) => x.id === id);
    card.querySelector(".gb-select-live")?.addEventListener("click", async () => {
      try {
        await api(`/api/green_beans/${id}/select`, "POST", { apply_profile: true });
        showToast(`🌱 已選取「${bean.bean_name}」為本鍋豆種（剩 ${Math.round(bean.remaining_weight_g)}g，下豆自動扣庫存）`);
        switchView("console");
      } catch (err) {
        showToast(err.message);
      }
    });
    card.querySelector(".gb-add-batch")?.addEventListener("click", async () => {
      await loadBeanSuggestions();
      openBatchModal({
        id: "",
        green_bean_id: bean.id,
        bean_country: bean.bean_country,
        bean_process: bean.bean_process,
        bean_farm: bean.bean_farm,
        green_weight_g: Math.min(320, Math.max(50, Math.round(bean.remaining_weight_g || 320))),
        profile_id: bean.default_profile_id || "",
        preheat_target: (state.profiles.find((p) => p.id === bean.default_profile_id)?.charge_temp) || 188,
        notes: "",
      });
      $("batch-edit-id").value = "";
      $("modal-batch-title").textContent = "📋 新增待烘批次";
      $("btn-batch-submit").textContent = "✓ 加入排程";
    });
    card.querySelector(".gb-restock")?.addEventListener("click", async () => {
      await api(`/api/green_beans/${id}/adjust`, "POST", { delta_g: 990 });
      showToast(`📦 已為「${bean.bean_name}」補貨 +990g！`);
      loadGreenBeans();
    });
    card.querySelector(".gb-edit")?.addEventListener("click", async () => {
      await loadBeanSuggestions();
      openGreenBeanModal(bean);
    });
    card.querySelector(".gb-del")?.addEventListener("click", async () => {
      if (!confirm(`確定要刪除生豆「${bean.bean_name}」嗎？`)) return;
      await api(`/api/green_beans/${id}`, "DELETE");
      showToast("已刪除該生豆庫存");
      loadGreenBeans();
    });
  });
}

// ---- History UI ----
async function loadHistory() {
  const [data] = await Promise.all([api("/api/roasts"), loadBeanSuggestions()]);
  state.history = data.roasts || [];
  renderHistoryList();
}

function renderBeanPills(r) {
  const pills = [];
  if (r.bean_country) pills.push(`<span class="tag">🌍 ${escapeHtml(r.bean_country)}</span>`);
  if (r.bean_process) pills.push(`<span class="tag">🧪 ${escapeHtml(r.bean_process)}</span>`);
  parseMultiTokens(r.bean_farm).forEach((tok) => {
    pills.push(`<span class="tag">🏡 ${escapeHtml(tok)}</span>`);
  });
  if (r.roast_level) pills.push(`<span class="tag tag-roast tag-medium">${escapeHtml(r.roast_level)}</span>`);
  if (!pills.length && r.bean_name) pills.push(`<span class="tag">${escapeHtml(r.bean_name)}</span>`);
  return `<div class="bean-pills">${pills.join("")}</div>`;
}

function renderHistoryList() {
  const listEl = $("history-list");
  if (!state.history.length) {
    listEl.innerHTML = '<div class="empty-state">尚未有儲存的烘焙紀錄。完成模擬或實機烘焙後，按下「❄️ 下豆冷卻 Drop」即會自動存檔。</div>';
    $("history-detail").innerHTML = '<div class="empty-state">暫無紀錄</div>';
    return;
  }

  // Group roasts by local date (newest date group first),
  // and within each day number & sort chronologically (#1, #2, #3...)
  const groups = new Map();
  for (const r of state.history) {
    const dk = fmtDateKey(r.created_at);
    if (!groups.has(dk)) groups.set(dk, []);
    groups.get(dk).push(r);
  }
  const sortedDates = Array.from(groups.keys()).sort((a, b) => b.localeCompare(a));
  state.historySeqMap = {};

  let defaultId = null;
  listEl.innerHTML = sortedDates
    .map((dateKey, gIdx) => {
      const dayItems = groups
        .get(dateKey)
        .slice()
        .sort((a, b) => (a.created_at - b.created_at) || (a.id - b.id));
      const dayTotal = dayItems.length;
      if (gIdx === 0 && dayItems.length) {
        defaultId = dayItems[dayItems.length - 1].id;
      }
      const cardsHtml = dayItems
        .map((r, idx) => {
          const daySeq = idx + 1;
          state.historySeqMap[r.id] = { dateKey, daySeq, dayTotal };
          const loss =
            r.green_weight_g > 0 && r.roasted_weight_g > 0
              ? `失重 ${(((r.green_weight_g - r.roasted_weight_g) / r.green_weight_g) * 100).toFixed(1)}%`
              : "";
          return `
            <div class="history-item ${r.id === state.selectedHistoryId ? "selected" : ""}" data-id="${r.id}">
              <div class="pi-top">
                <div class="hist-title-row">
                  <span class="hist-seq">#${daySeq}</span>
                  <strong>${escapeHtml(r.title)}</strong>
                </div>
                <span class="badge ${r.mode === "simulator" ? "badge-sim" : "badge-featured"}">${r.mode === "simulator" ? "SIM" : "實機"}</span>
              </div>
              <div class="muted" style="font-size:11px;margin:2px 0 4px;">🕒 ${fmtClock(r.created_at)}（當日第 ${daySeq} 鍋）</div>
              ${renderBeanPills(r)}
              <div class="pi-stats">
                <span>時長 ${fmtTime(r.duration_sec)}</span>
                <span>入 ${r.charge_temp}° → 下 ${r.drop_temp}°</span>
                <span>DTR ${Number(r.dtr_pct || 0).toFixed(1)}%</span>
                ${loss ? `<span>${loss}</span>` : ""}
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <div class="history-date-group">
          <div class="history-date-header">
            <span>📅 ${escapeHtml(fmtDateGroupLabel(dateKey))}</span>
            <span class="history-date-count">共 ${dayTotal} 鍋</span>
          </div>
          <div class="history-date-items">${cardsHtml}</div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".history-item").forEach((el) => {
    el.addEventListener("click", () => selectHistoryItem(Number(el.dataset.id)));
  });

  if (state.selectedHistoryId && state.history.some((r) => r.id === state.selectedHistoryId)) {
    selectHistoryItem(state.selectedHistoryId);
  } else if (defaultId !== null) {
    selectHistoryItem(defaultId);
  }
}

function openRoastModalForEdit(roast) {
  $("modal-save-title").textContent = "✏️ 編輯烘焙紀錄與豆種";
  $("btn-save-submit").textContent = "儲存變更";
  $("save-roast-id").value = String(roast.id);
  $("save-title").value = roast.title || "";
  $("save-country").value = roast.bean_country || "";
  $("save-process").value = roast.bean_process || "";
  $("save-farm").value = roast.bean_farm || (!roast.bean_country && !roast.bean_process ? (roast.bean_name || "") : "");
  $("save-level").value = roast.roast_level || "";
  $("save-green-g").value = roast.green_weight_g || 350;
  $("save-roasted-g").value = roast.roasted_weight_g || 0;
  $("save-notes").value = roast.notes || "";
  setTagManageMode(false);
  $("modal-save").classList.remove("hidden");
}

async function selectHistoryItem(id) {
  state.selectedHistoryId = id;
  state.historyHoverX = null;
  document.querySelectorAll(".history-item").forEach((el) => {
    el.classList.toggle("selected", Number(el.dataset.id) === id);
  });
  const roast = await api(`/api/roasts/${id}`);
  state.selectedHistoryRoast = roast;
  const seqInfo = state.historySeqMap[id];
  const seqPrefix = seqInfo ? `<span class="hist-seq hist-seq-lg">#${seqInfo.daySeq}</span>` : "";
  const seqMeta = seqInfo ? `${seqInfo.dateKey} 第 ${seqInfo.daySeq} 鍋 · ${fmtClock(roast.created_at)}` : fmtDate(roast.created_at);
  const loss =
    roast.green_weight_g > 0 && roast.roasted_weight_g > 0
      ? `${(((roast.green_weight_g - roast.roasted_weight_g) / roast.green_weight_g) * 100).toFixed(1)}%`
      : "未填熟豆重";

  $("history-detail").innerHTML = `
    <div class="pd-header">
      <div>
        <div class="hist-title-row">${seqPrefix}<h3>${escapeHtml(roast.title)}</h3></div>
        <div class="muted" style="margin-top:2px;">📅 ${escapeHtml(seqMeta)}</div>
        ${renderBeanPills(roast)}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-primary btn-sm" id="btn-hist-edit">✏️ 編輯豆種／筆記</button>
        <button class="btn btn-amber btn-sm" id="btn-hist-ghost">📌 載入為背景曲線</button>
        <a class="btn btn-outline btn-sm" href="/api/roasts/${roast.id}/export.alog" download>⬇ 匯出 .alog</a>
        <button class="btn btn-danger btn-sm" id="btn-hist-del">刪除</button>
      </div>
    </div>
    ${renderChartLegendBar("history-chart-hover", false)}
    <div class="pd-preview-wrap">
      <canvas id="history-preview-canvas"></canvas>
    </div>
    <div class="spec-grid">
      <div class="spec-box"><div class="spec-k">🌍 國家</div><div class="spec-v">${escapeHtml(roast.bean_country || "未填")}</div></div>
      <div class="spec-box"><div class="spec-k">🧪 處理法</div><div class="spec-v">${escapeHtml(roast.bean_process || "未填")}</div></div>
      <div class="spec-box"><div class="spec-k">🏡 莊園／名稱</div><div class="spec-v">${escapeHtml(roast.bean_farm || roast.bean_name || "未填")}</div></div>
      <div class="spec-box"><div class="spec-k">總時間 / DTR</div><div class="spec-v">${fmtTime(roast.duration_sec)} · ${Number(roast.dtr_pct || 0).toFixed(1)}%</div></div>
      <div class="spec-box"><div class="spec-k">入豆 / 下豆溫</div><div class="spec-v">${roast.charge_temp}° / ${roast.drop_temp}°C</div></div>
      <div class="spec-box"><div class="spec-k">豆重 / 失重率</div><div class="spec-v">${roast.green_weight_g}g → ${roast.roasted_weight_g}g (${loss})</div></div>
    </div>
    <div class="detail-section">
      <h4>📝 烘焙筆記</h4>
      <div class="logic-text">${escapeHtml(roast.notes || "無筆記")}</div>
    </div>
  `;

  const redrawHistChart = () => {
    drawRoastChart($("history-preview-canvas"), {
      samples: roast.samples || [],
      ghost: null,
      events: roast.events || {},
      hoverX: state.historyHoverX,
      hoverReadoutId: "history-chart-hover",
      interactive: true,
    });
  };
  requestAnimationFrame(redrawHistChart);

  const histCanvas = $("history-preview-canvas");
  if (histCanvas) {
    histCanvas.addEventListener("mousemove", (e) => {
      const r = histCanvas.getBoundingClientRect();
      state.historyHoverX = e.clientX - r.left;
      redrawHistChart();
    });
    histCanvas.addEventListener("mouseleave", () => {
      state.historyHoverX = null;
      const el = $("history-chart-hover");
      if (el) el.textContent = "滑鼠移至曲線可查看各時間點數值";
      redrawHistChart();
    });
  }

  $("btn-hist-edit").addEventListener("click", async () => {
    await loadBeanSuggestions();
    openRoastModalForEdit(roast);
  });
  $("btn-hist-ghost").addEventListener("click", async () => {
    await api("/api/ghost", "POST", { source: "history", id: String(roast.id) });
    showToast(`已載入歷史曲線：${roast.title}`);
    switchView("console");
  });
  $("btn-hist-del").addEventListener("click", async () => {
    if (!confirm(`確定要刪除「${roast.title}」嗎？`)) return;
    await api(`/api/roasts/${roast.id}`, "DELETE");
    state.selectedHistoryId = null;
    showToast("已刪除紀錄");
    loadHistory();
  });
}

// ---- Navigation & Event Bindings ----
function switchView(viewName) {
  state.activeView = viewName;
  const appEl = $("app");
  if (appEl) appEl.dataset.activeView = viewName;
  document.querySelectorAll(".nav-tab, .mb-tab[data-view]").forEach((t) => {
    t.classList.toggle("active", t.dataset.view === viewName);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${viewName}`);
  });
  renderLiveUI();
  if (viewName === "console") {
    requestAnimationFrame(() =>
      drawRoastChart($("roast-canvas"), {
        samples: state.samples,
        ghost: state.ghost,
        events: state.events,
        hoverX: state.hoverX,
        interactive: true,
      })
    );
  } else if (viewName === "batches") {
    loadBatches();
  } else if (viewName === "profiles") {
    renderProfileDetail();
  } else if (viewName === "history") {
    loadHistory();
  } else if (viewName === "beans") {
    loadGreenBeans();
  }
}

async function sendControl(payload) {
  if (state.localSimActive && browserSim) {
    browserSim.control(payload);
    return;
  }
  try {
    await api("/api/control", "POST", payload);
  } catch (e) {
    showToast(`控制失敗：${e.message}`);
  }
}

function revertSlidersToLive() {
  $("rng-heat").value = state.telemetry.heat;
  $("lbl-heat").textContent = state.telemetry.heat;
  $("rng-vent").value = state.telemetry.vent;
  $("lbl-vent").textContent = state.telemetry.vent;
}

async function requestHeatVentControl(payload, descText) {
  // Anti-misclick guard: while roasting in Auto-Schedule mode, always ask before switching to Manual!
  if (state.phase === "ROASTING" && state.auto_schedule) {
    revertSlidersToLive();
    pendingManualControl = payload;
    $("manual-confirm-desc").textContent =
      `目前正由曲線自動排程控制中。你剛剛點選了「${descText}」，確定要解除自動排程並切換為手動模式嗎？`;
    $("modal-manual-confirm").classList.remove("hidden");
    return;
  }
  await sendControl(payload);
}

function bindSlider(elId, lblId, key, suffix = "") {
  const el = $(elId);
  const lbl = $(lblId);
  el.addEventListener("pointerdown", () => { draggingSlider = key; });
  el.addEventListener("input", () => {
    draggingSlider = key;
    lbl.textContent = `${el.value}${suffix}`;
  });
  const commit = async () => {
    draggingSlider = null;
    const val = Number(el.value);
    const body = {};
    body[key] = val;
    const labelName = key === "heat" ? `火力改為 ${val}%` : `排風改為 ${val}%`;
    await requestHeatVentControl(body, labelName);
  };
  el.addEventListener("change", commit);
  el.addEventListener("pointerup", () => { draggingSlider = null; });
}

function setupBindings() {
  // Tabs (Desktop + Mobile Bottom Bar)
  document.querySelectorAll(".nav-tab, .mb-tab[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Notification & PWA Modal
  const openNotifyModal = async () => {
    $("inp-ntfy-topic").value = state.ntfy_topic || "";
    setToggleBtn($("btn-sound-toggle"), state.sound_enabled);
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    $("modal-notify").classList.remove("hidden");
    try {
      const dev = await api("/api/device");
      const lines = dev.cloud_mode
        ? [
            `雲端固定網址：${dev.url}`,
            `樹莓派 Bridge 狀態：${dev.bridge_online ? "🟢 在線連線中" : "🔌 目前離線"}`,
            `裝置識別 ID：${dev.device_id}`,
          ]
        : [
            `固定網址：${dev.url}`,
            `裝置識別 ID：${dev.device_id}${dev.dual_link ? "（有線＋Wi-Fi 同時連線，已辨識為同一台裝置）" : ""}`,
            ...(dev.interfaces || []).map(
              (i) => `• ${i.type === "wifi" ? "Wi-Fi 無線" : i.type === "ethernet" ? "有線區網" : i.name} (${i.name}): http://${i.ip}:${dev.port}`
            ),
          ];
      $("device-net-info").textContent = lines.join("\n");
    } catch (_) {}
  };
  $("btn-open-notify").addEventListener("click", openNotifyModal);
  $("mb-btn-notify").addEventListener("click", openNotifyModal);
  $("btn-sound-toggle").addEventListener("click", () => {
    state.sound_enabled = !state.sound_enabled;
    setToggleBtn($("btn-sound-toggle"), state.sound_enabled);
    showToast(state.sound_enabled ? "🔊 已開啟音效與語音提醒" : "🔇 已靜音");
  });
  $("btn-test-sound").addEventListener("click", () => {
    speakAlert("黑武士提醒測試：即將到達下豆溫度，請準備下豆冷卻！", true);
  });
  $("btn-save-ntfy").addEventListener("click", async () => {
    const topic = $("inp-ntfy-topic").value.trim();
    await api("/api/settings", "POST", { ntfy_topic: topic });
    showToast(topic ? `✓ 已儲存手機推播頻道：${topic}` : "已清除手機推播頻道");
  });
  $("btn-test-ntfy").addEventListener("click", async () => {
    const topic = $("inp-ntfy-topic").value.trim();
    if (!topic) { showToast("請先輸入 ntfy 頻道名稱"); return; }
    try {
      await api("/api/settings", "POST", { ntfy_topic: topic });
      await api("/api/notify/test", "POST", { delay_sec: 0 });
      showToast("📲 測試推播已發送至手機！");
    } catch (err) {
      showToast(err.message);
    }
  });
  $("btn-test-ntfy-delay").addEventListener("click", async () => {
    const topic = $("inp-ntfy-topic").value.trim();
    if (!topic) { showToast("請先輸入 ntfy 頻道名稱"); return; }
    try {
      await api("/api/settings", "POST", { ntfy_topic: topic });
      await api("/api/notify/test", "POST", { delay_sec: 5 });
      showToast("⏱ 已排程 5 秒後推播！現在可立刻切換到 YouTube 或鎖屏實測");
    } catch (err) {
      showToast(err.message);
    }
  });

  // Sliders
  bindSlider("rng-heat", "lbl-heat", "heat", "");
  bindSlider("rng-vent", "lbl-vent", "vent", "");

  // Step buttons (+/-5, +/-10)
  document.querySelectorAll(".step-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = btn.dataset.target;
      const delta = Number(btn.dataset.delta);
      const cur = state.telemetry[target] || 0;
      const next = Math.max(0, Math.min(100, cur + delta));
      const body = {};
      body[target] = next;
      const labelName = target === "heat" ? `火力調至 ${next}%` : `排風調至 ${next}%`;
      await requestHeatVentControl(body, labelName);
    });
  });

  // Quick preset value buttons
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = btn.dataset.target;
      const val = Number(btn.dataset.val);
      const body = {};
      body[target] = val;
      const labelName = target === "heat" ? `火力設為 ${val}%` : `排風設為 ${val}%`;
      await requestHeatVentControl(body, labelName);
    });
  });

  // Manual override confirmation modal buttons
  $("btn-manual-cancel").addEventListener("click", () => {
    pendingManualControl = null;
    revertSlidersToLive();
    $("modal-manual-confirm").classList.add("hidden");
  });
  $("btn-manual-apply").addEventListener("click", async () => {
    const payload = pendingManualControl;
    pendingManualControl = null;
    $("modal-manual-confirm").classList.add("hidden");
    if (payload) {
      await sendControl(payload);
      showToast("✋ 已切換為手動模式並套用設定");
    }
  });

  // Auxiliary toggle switches
  $("btn-drum").addEventListener("click", async () => {
    const next = !(state.telemetry.drum > 0);
    await sendControl({ drum: next });
    showToast(`滾筒馬達已${next ? "開啟" : "關閉"}`);
  });

  $("btn-filter-toggle").addEventListener("click", async () => {
    const next = state.telemetry.filter_fan > 0 ? 0 : 100;
    await sendControl({ filter_fan: next });
  });

  $("btn-cool-toggle").addEventListener("click", async () => {
    const next = state.telemetry.cool > 0 ? 0 : 100;
    await sendControl({ cool: next });
  });

  // Safety & Full Cooldown buttons
  $("btn-cooldown").addEventListener("click", async () => {
    if (state.localSimActive && browserSim) {
      browserSim.startCooldown(60);
      showToast("❄️ [模擬] 已啟動全機冷卻（降至 60°C 自動全關）");
      return;
    }
    try {
      const res = await api("/api/cooldown", "POST", { target_temp: 60 });
      const phaseNow = res?.state?.phase;
      if (phaseNow === "IDLE") {
        showToast("✅ 目前溫度已 ≤ 60°C，已直接全機關閉！");
      } else {
        showToast("❄️ 已啟動全機冷卻（關火＋全開風扇，降至 60°C 將自動關閉）");
      }
    } catch (err) {
      showToast(err.message);
    }
  });
  $("btn-estop").addEventListener("click", async () => {
    if (state.localSimActive && browserSim) {
      browserSim.estop();
      showToast("🚨 [模擬] 已執行緊急停止：火力 0% + 排風 100%");
      return;
    }
    try {
      await api("/api/estop", "POST");
      showToast("🚨 已執行緊急停止：火力 0% + 排風 100%");
    } catch (err) {
      showToast(err.message);
    }
  });
  $("btn-off").addEventListener("click", async () => {
    if (state.localSimActive && browserSim) {
      browserSim.powerOff();
      showToast("⏻ [模擬] 已關閉全部負載");
      return;
    }
    try {
      await api("/api/power_off", "POST");
      showToast("⏻ 已關閉全部負載");
    } catch (err) {
      showToast(err.message);
    }
  });

  // Workflow & Events
  $("btn-preheat").addEventListener("click", async () => {
    const target = Number($("inp-preheat-target").value) || state.ghost?.charge_temp || 188;
    if (state.localSimActive && browserSim) {
      browserSim.startPreheat(target);
      showToast(`🔥 [模擬] 開始預測 PID 預熱至 ${target}°C`);
      return;
    }
    try {
      await api("/api/preheat", "POST", { target_temp: target });
      showToast(`🔥 開始自動預熱，到達 ${target}°C 將自動煞車穩溫`);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Edit Live Batch Bean Modal
  $("btn-edit-live-bean").addEventListener("click", async () => {
    await Promise.all([loadBeanSuggestions(), loadGreenBeans()]);
    $("bean-green-bean-id").value = state.batch_meta?.green_bean_id ? String(state.batch_meta.green_bean_id) : "";
    $("bean-country-input").value = state.batch_meta?.bean_country || "";
    $("bean-process-input").value = state.batch_meta?.bean_process || "";
    $("bean-farm-input").value = state.batch_meta?.bean_farm || "";
    setTagManageMode(false);
    $("modal-bean").classList.remove("hidden");
  });

  $("btn-live-clear-inv")?.addEventListener("click", () => {
    $("bean-green-bean-id").value = "";
    renderBeanModalTags();
  });
  $("btn-batch-clear-inv")?.addEventListener("click", () => {
    $("batch-green-bean-id").value = "";
    renderBatchModalTags();
  });

  // Green Bean Management view bindings
  $("btn-new-green-bean")?.addEventListener("click", async () => {
    await loadBeanSuggestions();
    openGreenBeanModal(null);
  });
  $("beans-filter-tabs")?.querySelectorAll(".filter-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.greenBeanFilter = tab.dataset.filter;
      $("beans-filter-tabs").querySelectorAll(".filter-tab").forEach((t) => t.classList.toggle("active", t === tab));
      renderGreenBeansView();
    });
  });
  ["gb-country-input", "gb-process-input", "gb-farm-input"].forEach((id) => {
    $(id)?.addEventListener("input", renderGreenBeanModalTags);
  });
  $("gb-initial-g")?.addEventListener("input", (e) => {
    if (!$("gb-edit-id").value) {
      $("gb-remaining-g").value = e.target.value;
    }
  });
  $("form-green-bean")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = $("gb-edit-id").value.trim();
    const payload = {
      bean_country: $("gb-country-input").value.trim(),
      bean_process: $("gb-process-input").value.trim(),
      bean_farm: $("gb-farm-input").value.trim(),
      initial_weight_g: Number($("gb-initial-g").value) || 0,
      remaining_weight_g: Number($("gb-remaining-g").value) || 0,
      default_profile_id: $("gb-profile-select").value,
      purchase_date: $("gb-purchase-date").value,
      notes: $("gb-notes-input").value.trim(),
    };
    try {
      if (editId) {
        await api(`/api/green_beans/${editId}`, "PATCH", payload);
        showToast("✓ 已更新生豆庫存！");
      } else {
        await api("/api/green_beans", "POST", payload);
        showToast("✓ 已新增生豆至庫存！");
      }
      $("modal-green-bean").classList.add("hidden");
      await Promise.all([loadBeanSuggestions(), loadGreenBeans()]);
    } catch (err) {
      showToast(err.message);
    }
  });

  ["btn-manage-tags-bean", "btn-manage-tags-save", "btn-manage-tags-batch", "btn-manage-tags-gb"].forEach((id) => {
    $(id)?.addEventListener("click", () => setTagManageMode(!state.tagManageMode));
  });

  // Roast Batch Queue bindings
  $("btn-new-batch").addEventListener("click", async () => {
    await Promise.all([loadBeanSuggestions(), loadGreenBeans()]);
    openBatchModal(null);
  });
  $("btn-clear-done-batches").addEventListener("click", async () => {
    const res = await api("/api/batches/clear_done", "POST");
    showToast(res.removed ? `已清除 ${res.removed} 筆已完成批次` : "目前沒有已完成批次");
    loadBatches();
  });
  ["batch-country-input", "batch-process-input", "batch-farm-input"].forEach((id) => {
    $(id).addEventListener("input", renderBatchModalTags);
  });
  document.querySelectorAll(".weight-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("batch-weight-input").value = btn.dataset.w;
      syncWeightPresetActive(btn.dataset.w);
    });
  });
  $("batch-weight-input").addEventListener("input", (e) => syncWeightPresetActive(e.target.value));
  $("batch-profile-select").addEventListener("change", (e) => {
    const prof = state.profiles.find((p) => p.id === e.target.value);
    if (prof) {
      $("batch-preheat-input").value = prof.charge_temp;
    }
  });
  $("form-batch").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = $("batch-edit-id").value.trim();
    const gbidRaw = $("batch-green-bean-id")?.value.trim();
    const profileId = $("batch-profile-select").value;
    const prof = state.profiles.find((p) => p.id === profileId);
    const payload = {
      green_bean_id: gbidRaw ? Number(gbidRaw) : null,
      bean_country: $("batch-country-input").value.trim(),
      bean_process: $("batch-process-input").value.trim(),
      bean_farm: $("batch-farm-input").value.trim(),
      green_weight_g: Number($("batch-weight-input").value) || 350,
      profile_id: profileId,
      profile_name: prof ? prof.name : "",
      roast_level: prof ? prof.roast_level_label : "",
      preheat_target: Number($("batch-preheat-input").value) || 200,
      notes: $("batch-notes-input").value.trim(),
    };
    try {
      if (editId) {
        await api(`/api/batches/${editId}`, "PATCH", payload);
        showToast("✓ 已更新烘豆批次！");
      } else {
        await api("/api/batches", "POST", payload);
        showToast("✓ 已加入待烘批次排程！");
      }
      $("modal-batch").classList.add("hidden");
      await loadBeanSuggestions();
      await loadBatches();
    } catch (err) {
      showToast(err.message);
    }
  });
  $("btn-next-batch-preheat").addEventListener("click", () => {
    if (state.next_pending_batch) launchBatch(state.next_pending_batch.id, true);
  });
  $("btn-next-batch-load").addEventListener("click", () => {
    if (state.next_pending_batch) launchBatch(state.next_pending_batch.id, false);
  });

  ["bean-country-input", "bean-process-input", "bean-farm-input"].forEach((id) => {
    $(id).addEventListener("input", renderBeanModalTags);
  });

  $("form-live-bean").addEventListener("submit", async (e) => {
    e.preventDefault();
    const gbidRaw = $("bean-green-bean-id")?.value.trim();
    const green_bean_id = gbidRaw ? Number(gbidRaw) : null;
    const bean_country = $("bean-country-input").value.trim();
    const bean_process = $("bean-process-input").value.trim();
    const bean_farm = $("bean-farm-input").value.trim();
    try {
      const body = { bean_country, bean_process, bean_farm };
      if (green_bean_id) {
        body.green_bean_id = green_bean_id;
      } else {
        body.clear_green_bean_id = true;
      }
      await api("/api/settings", "POST", body);
      // If user chose an inventory bean that has a recommended default curve & we're not roasting, offer/auto-apply weight cap if needed
      state.batch_meta = { ...state.batch_meta, green_bean_id, bean_country, bean_process, bean_farm };
      renderLiveBeanSummary();
      await loadBeanSuggestions();
      $("modal-bean").classList.add("hidden");
      showToast(green_bean_id ? "✓ 已套用庫存生豆（下豆後將自動扣庫存）" : "✓ 已更新本鍋豆種設定！");
    } catch (err) {
      showToast(err.message);
    }
  });

  // History Edit Modal custom bean inputs update active tags live
  ["save-country", "save-process", "save-farm"].forEach((id) => {
    $(id).addEventListener("input", renderModalBeanTags);
  });

  // Weight, Preheat Target & Auto-Schedule controls
  $("inp-green-weight").addEventListener("change", async (e) => {
    const g = Number(e.target.value);
    if (g >= 50 && g <= 1000) {
      await api("/api/settings", "POST", { green_weight_g: g });
      showToast(`已設定本次生豆重量：${g}g`);
    }
  });
  $("inp-preheat-target").addEventListener("change", async (e) => {
    const t = Number(e.target.value);
    if (t >= 60 && t <= 230) {
      if (state.localSimActive && browserSim) browserSim.setPreheatTarget(t);
      await api("/api/settings", "POST", { preheat_target: t });
      showToast(`預熱目標溫度已設為 ${t}°C`);
    }
  });
  $("btn-auto-schedule").addEventListener("click", async () => {
    const next = !state.auto_schedule;
    if (state.localSimActive && browserSim) {
      browserSim.setAutoSchedule(next);
      showToast(next ? "🤖 [模擬] 已開啟自動跟隨曲線排程" : "✋ [模擬] 已切換為純手動");
      return;
    }
    await api("/api/settings", "POST", { auto_schedule: next });
    showToast(next ? "🤖 已開啟自動跟隨曲線排程" : "✋ 已切換為純手動調整火力/排風");
  });
  $("btn-reconnect-hw").addEventListener("click", async () => {
    try {
      await api("/api/reconnect", "POST");
      showToast("✓ 已重新連線至 TC4 控制器！");
    } catch (err) {
      showToast(err.message);
    }
  });

  document.querySelectorAll(".ev-btn[data-ev]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ev = btn.dataset.ev;
      const autoCool = $("chk-auto-cool").checked;
      if (state.localSimActive && browserSim) {
        browserSim.markEvent(ev, autoCool);
        if (ev === "DROP" && browserSim.samples.length > 0) {
          const snap = browserSim.getSnapshot(true);
          const m = snap.batch_meta || {};
          const title = composeBeanTitle(m.bean_country, m.bean_process, m.bean_farm, m.roast_level);
          try {
            const saved = await api("/api/roasts/save", "POST", {
              title: `[模擬] ${title}`,
              bean_country: m.bean_country || "",
              bean_process: m.bean_process || "",
              bean_farm: m.bean_farm || "",
              roast_level: m.roast_level || "",
              mode: "simulator",
              profile_id: snap.ghost?.id || "",
              green_weight_g: m.green_weight_g || 320,
              roasted_weight_g: 0,
              duration_sec: snap.events?.DROP?.t || snap.samples[snap.samples.length - 1].t,
              charge_temp: snap.events?.CHARGE?.bt || 0,
              drop_temp: snap.events?.DROP?.bt || snap.telemetry.bt,
              dtr_pct: snap.metrics?.dtr_pct || 0,
              notes: "瀏覽器離線模擬烘焙（不扣除真實生豆庫存）",
              events: snap.events,
              samples: snap.samples,
            });
            showToast(`🧪 模擬下豆完成！已存檔為模擬紀錄 #${saved.id}（不扣真實庫存）`);
          } catch (_) {
            showToast("🧪 模擬下豆完成！");
          }
        } else {
          showToast(`[模擬] 已標記事件：${btn.textContent.trim()}`);
        }
        return;
      }
      try {
        const res = await api("/api/event", "POST", { event: ev, auto_cool_on_drop: autoCool });
        if (ev === "DROP" && res?.event?.saved_roast_id) {
          const ded = res.event.inventory_deducted;
          if (ded) {
            const remTxt = ded.depleted
              ? "已用完（0g，已自動移出可選豆種）"
              : `剩餘 ${Math.round(ded.remaining_g)}g`;
            showToast(`❄️ 已下豆存檔 #${res.event.saved_roast_id}！自動扣庫存 ${Math.round(ded.deducted_g)}g（${remTxt}）`);
          } else {
            showToast(`❄️ 已下豆並自動儲存烘焙紀錄 #${res.event.saved_roast_id}！`);
          }
          await Promise.all([loadBeanSuggestions(), loadGreenBeans()]);
        } else if (ev === "DROP") {
          showToast("❄️ 已送出下豆冷卻指令，正在同步存檔至雲端...");
        } else {
          showToast(`已標記事件：${btn.textContent.trim()}`);
        }
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  $("btn-reset").addEventListener("click", async () => {
    if (state.samples.length > 5 && !confirm("確定要清空目前的烘焙曲線並重置嗎？")) return;
    if (state.localSimActive && browserSim) {
      browserSim.reset();
      showToast("[模擬] 已重置目前曲線");
      return;
    }
    try {
      await api("/api/reset", "POST");
      showToast("已重置目前曲線");
    } catch (err) {
      showToast(err.message);
    }
  });

  // Ghost bar buttons
  $("btn-choose-ghost").addEventListener("click", () => switchView("profiles"));
  $("btn-clear-ghost").addEventListener("click", async () => {
    if (state.localSimActive && browserSim) browserSim.setGhost(null);
    await api("/api/ghost", "POST", { source: "clear" });
    showToast("已清除背景參考曲線");
  });

  // Simulator bar buttons (Pure Browser Offline Simulator in Cloud Mode)
  document.querySelectorAll(".speed-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const spd = Number(btn.dataset.speed);
      if (state.localSimActive && browserSim) {
        browserSim.setSimSpeed(spd);
        showToast(`🧪 模擬倍速已設為 ${spd}x`);
        return;
      }
      await api("/api/sim", "POST", { sim_speed: spd });
      showToast(`模擬倍速已設為 ${spd}x`);
    });
  });
  $("btn-fast-preheat").addEventListener("click", async () => {
    const target = Number($("inp-preheat-target").value) || state.ghost?.charge_temp || 188;
    if (state.localSimActive && browserSim) {
      browserSim.fastPreheat(target);
      showToast(`⚡ [模擬] 已快速預熱至 ${target}°C，可立即按「入豆 Charge」`);
      return;
    }
    await api("/api/sim", "POST", { fast_preheat_temp: target });
    showToast(`⚡ 已快速預熱至 ${target}°C，準備好即可按「入豆 Charge」`);
  });

  // Chart mouse hover
  const canvas = $("roast-canvas");
  canvas.addEventListener("mousemove", (e) => {
    const r = canvas.getBoundingClientRect();
    state.hoverX = e.clientX - r.left;
    drawRoastChart(canvas, {
      samples: state.samples,
      ghost: state.ghost,
      events: state.events,
      hoverX: state.hoverX,
      interactive: true,
    });
  });
  canvas.addEventListener("mouseleave", () => {
    state.hoverX = null;
    $("chart-hover").textContent = "將滑鼠移至曲線查看數值";
    drawRoastChart(canvas, {
      samples: state.samples,
      ghost: state.ghost,
      events: state.events,
      hoverX: null,
      interactive: true,
    });
  });

  // Profile filters
  $("roast-level-tabs").querySelectorAll(".filter-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.filterLevel = tab.dataset.level;
      $("roast-level-tabs").querySelectorAll(".filter-tab").forEach((t) => t.classList.toggle("active", t === tab));
      renderProfileList();
      renderProfileDetail();
    });
  });
  $("trait-chips").querySelectorAll(".trait-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.filterTrait = chip.dataset.trait;
      $("trait-chips").querySelectorAll(".trait-chip").forEach((c) => c.classList.toggle("active", c === chip));
      renderProfileList();
      renderProfileDetail();
    });
  });

  // Quick Edit for the just auto-saved roast (e.g. fill roasted weight & notes)
  $("btn-edit-saved").addEventListener("click", async () => {
    if (!state.last_saved_roast_id) return;
    await loadBeanSuggestions();
    const roast = await api(`/api/roasts/${state.last_saved_roast_id}`);
    openRoastModalForEdit(roast);
  });

  $("form-save-roast").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = $("save-roast-id").value.trim();
    const country = $("save-country").value.trim();
    const process = $("save-process").value.trim();
    const farm = $("save-farm").value.trim();
    const level = $("save-level").value.trim();
    const title = $("save-title").value.trim() || composeBeanTitle(country, process, farm, level);
    const payload = {
      title,
      bean_country: country,
      bean_process: process,
      bean_farm: farm,
      roast_level: level,
      green_weight_g: Number($("save-green-g").value) || 350,
      roasted_weight_g: Number($("save-roasted-g").value) || 0,
      notes: $("save-notes").value.trim(),
    };
    try {
      if (editId) {
        await api(`/api/roasts/${editId}`, "PATCH", payload);
        $("modal-save").classList.add("hidden");
        showToast("✓ 已更新烘焙紀錄與豆種資訊！");
        await loadBeanSuggestions();
        if (document.getElementById("view-history").classList.contains("active")) {
          await loadHistory();
        }
      } else {
        await api("/api/roasts/save", "POST", payload);
        $("modal-save").classList.add("hidden");
        showToast("✓ 烘焙紀錄已成功儲存！");
        await loadBeanSuggestions();
      }
    } catch (err) {
      showToast(err.message);
    }
  });

  // Simulator Toggle Switch (Pure Browser Offline Simulator in Cloud Mode)
  $("btn-sim-toggle").addEventListener("click", async () => {
    if (state.cloud_mode) {
      if (!state.localSimActive) {
        if (!browserSim && window.BrowserRoasterSimulator) {
          browserSim = new window.BrowserRoasterSimulator((snap) => applyServerState(snap, true));
        }
        state.localSimActive = true;
        browserSim.start(state.ghost, state.batch_meta, state.preheat_target, state.auto_schedule);
        showToast("🧪 已開啟純瀏覽器離線模擬（不影響實體烘豆機與庫存）");
      } else {
        state.localSimActive = false;
        if (browserSim) browserSim.stop();
        if (lastCloudSnap) {
          applyServerState(lastCloudSnap, false);
        } else {
          const fresh = await api("/api/state").catch(() => null);
          if (fresh) applyServerState(fresh, false);
        }
        showToast("🔥 已切回實體烘豆機連線模式");
      }
      return;
    }
    const currentlySim = state.telemetry.mode === "simulator";
    if (!currentlySim) {
      try {
        await api("/api/mode", "POST", { mode: "simulator" });
        showToast("🧪 已開啟模擬模式（實體烘豆機已安全送出 OFF）");
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    $("modal-mode-title").textContent = "🔥 關閉模擬模式，切換至實體烘豆機";
    $("modal-mode-desc").textContent =
      "關閉模擬模式後將直接連線 RPI 序列埠控制真實黑武士烘豆機（連線初期所有火力／馬達會先歸零）。請確認機台周圍安全！";
    $("modal-port-wrap").classList.remove("hidden");
    $("input-serial-port").value = state.telemetry.port && state.telemetry.port !== "SIMULATOR" ? state.telemetry.port : "/dev/ttyUSB0";
    $("btn-confirm-mode").dataset.targetMode = "hardware";
    $("modal-mode").classList.remove("hidden");
  });

  $("btn-confirm-mode").addEventListener("click", async (e) => {
    const targetMode = e.currentTarget.dataset.targetMode;
    try {
      await api("/api/mode", "POST", {
        mode: targetMode,
        port: $("input-serial-port").value.trim() || "/dev/ttyUSB0",
      });
      $("modal-mode").classList.add("hidden");
      showToast(targetMode === "hardware" ? "🔥 已連線至實體烘豆機！" : "🧪 已切換回模擬模式");
    } catch (err) {
      showToast(err.message);
    }
  });

  // Close modals
  document.querySelectorAll("[data-close]").forEach((el) => {
    el.addEventListener("click", () => $(el.dataset.close).classList.add("hidden"));
  });

  $("btn-refresh-history").addEventListener("click", loadHistory);

  window.addEventListener("resize", () => {
    drawRoastChart($("roast-canvas"), {
      samples: state.samples,
      ghost: state.ghost,
      events: state.events,
      hoverX: state.hoverX,
      interactive: true,
    });
  });
}

// ---- Boot ----
(async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  setupBindings();
  await Promise.all([loadProfiles(), loadBeanSuggestions()]);
  try {
    const [initial, dev] = await Promise.all([api("/api/state"), api("/api/device").catch(() => null)]);
    applyServerState(initial);
    if (dev) {
      if (dev.cloud_mode) {
        $("brand-device-sub").textContent = `${dev.mdns_host} · Cloudflare 雲端控制台`;
      } else {
        const nics = (dev.interfaces || [])
          .map((i) => (i.type === "wifi" ? "Wi-Fi" : i.type === "ethernet" ? "有線" : i.name))
          .join("+");
        $("brand-device-sub").textContent = `${dev.mdns_host}:${dev.port} · ${nics || "LAN"} · ID:${dev.device_id.slice(0, 6)}`;
      }
    }
  } catch (e) {
    console.error(e);
  }
  connectWS();
})();
