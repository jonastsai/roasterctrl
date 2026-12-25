import { DurableObject } from "cloudflare:workers";
import {
  completeRoastAtomic,
  composeBeanName,
  getBatch,
  getGreenBean,
  getPref,
  getRoast,
  listBatches,
  listGreenBeans,
  setBatchStatus,
  type GreenBeanRow,
} from "./db";
import { getProfileById } from "./profiles";
import type { BatchMeta, Env, GhostCurve, RoastEvent, RoastSample } from "./types";

interface CloudSessionDraft {
  preheat_target: number;
  cooldown_target: number;
  auto_schedule: boolean;
  active_batch_id: number | null;
  last_saved_roast_id: number | null;
  batch_meta: BatchMeta;
  ghost: GhostCurve | null;
}

interface LiveBridgeState {
  phase: string;
  preheat_target: number;
  preheat_ready: boolean;
  cooldown_target: number;
  auto_schedule: boolean;
  telemetry: Record<string, any>;
  metrics: Record<string, any>;
  events: Record<string, RoastEvent>;
  samples: RoastSample[];
  comm_log: Array<{ ts: string; dir: string; text: string }>;
  device_id?: string;
  hostname?: string;
  port?: string;
  last_seen_at: number;
}

const SLOW_BRIDGE_ACTIONS = new Set([
  "reconnect",
  "power_off",
  "cooldown",
  "event",
  "preheat",
]);

const NTFY_PRIORITY_MAP: Record<string, number> = {
  min: 1,
  "1": 1,
  low: 2,
  "2": 2,
  default: 3,
  "3": 3,
  high: 4,
  "4": 4,
  urgent: 5,
  max: 5,
  "5": 5,
};

function finiteNum(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function defaultTelemetry(port = "/dev/ttyUSB0", lastError = ""): Record<string, any> {
  return {
    connected: false,
    mode: "hardware",
    port,
    bt: 0.0,
    et: 0.0,
    heat: 0,
    vent: 0,
    drum: 0,
    filter_fan: 0,
    cool: 0,
    sim_speed: 1.0,
    last_error: lastError,
  };
}

function defaultMetrics(): Record<string, any> {
  return {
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
  };
}

function defaultDraft(): CloudSessionDraft {
  const prof = getProfileById("kenya-aa-shb-medium");
  const ghost: GhostCurve | null = prof
    ? {
        source: "preset",
        id: prof.id,
        name: prof.name,
        subtitle: prof.subtitle,
        roast_level_label: prof.roast_level_label,
        charge_temp: prof.charge_temp,
        fc_start_target: prof.fc_start_target,
        drop_temp: prof.drop_temp,
        dtr_target: prof.dtr_target,
        stages: prof.stages,
        curve: prof.curve,
      }
    : null;
  return {
    preheat_target: prof ? prof.charge_temp : 188,
    cooldown_target: 60,
    auto_schedule: true,
    active_batch_id: null,
    last_saved_roast_id: null,
    batch_meta: {
      title: "",
      green_bean_id: null,
      bean_country: "肯亞",
      bean_process: "水洗",
      bean_farm: "AA",
      bean_name: "肯亞 · 水洗 · AA",
      roast_level: "中焙",
      green_weight_g: 320,
      roasted_weight_g: 0,
      notes: "",
    },
    ghost,
  };
}

export async function sendNtfyPush(
  topic: string,
  title: string,
  message: string,
  priority = "high"
): Promise<boolean> {
  const clean = (topic || "").trim().replace(/^\/+|\/+$/g, "");
  if (!clean) return false;
  const priorityNum = NTFY_PRIORITY_MAP[String(priority || "high").trim().toLowerCase()] ?? 4;
  try {
    const resp = await fetch("https://ntfy.sh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        topic: clean,
        title: (title || "Roaster Alert").trim(),
        message: message || "",
        priority: priorityNum,
        tags: ["coffee", "fire"],
      }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export class RoasterHub extends DurableObject<Env> {
  private draft: CloudSessionDraft | null = null;
  private liveBridge: LiveBridgeState | null = null;
  private lastBridgeSqlSaveAt = 0;
  private bridgeUnresponsive = false;

  // In-memory D1 cache (eliminates per-tick D1 queries)
  private d1CacheLoaded = false;
  private cachedBatches: any[] = [];
  private cachedInStockBeans: GreenBeanRow[] = [];
  private cachedNtfyTopic = "";

  // Pending command ACKs and pull-on-demand state probes
  private pendingAcks = new Map<
    string,
    { resolve: (val: any) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private pendingStateRequests = new Map<
    string,
    { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private inflightStateProbe: Promise<boolean> | null = null;

  // Promise queue to strictly serialize roast_completed processing
  private roastCompletedQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
    );
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS hub_kv (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        )
      `);
      this.draft = this.loadDraftFromSql();
      this.liveBridge = this.loadBridgeMetaFromSql();
    });
  }

  private loadDraftFromSql(): CloudSessionDraft {
    const rows = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM hub_kv WHERE k = 'draft'")
      .toArray();
    if (rows.length > 0) {
      try {
        return { ...defaultDraft(), ...JSON.parse(rows[0].v) };
      } catch {
        // fallback
      }
    }
    const d = defaultDraft();
    this.saveDraftToSql(d);
    return d;
  }

  private saveDraftToSql(d: CloudSessionDraft): void {
    this.draft = d;
    this.ctx.storage.sql.exec(
      "INSERT INTO hub_kv (k, v) VALUES ('draft', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      JSON.stringify(d)
    );
  }

  private loadBridgeMetaFromSql(): LiveBridgeState | null {
    const rows = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM hub_kv WHERE k = 'live_bridge'")
      .toArray();
    if (rows.length > 0) {
      try {
        return JSON.parse(rows[0].v) as LiveBridgeState;
      } catch {
        return null;
      }
    }
    return null;
  }

  private saveBridgeMetaToSql(b: LiveBridgeState | null): void {
    this.liveBridge = b;
    if (!b) return;
    const compact: LiveBridgeState = {
      ...b,
      samples: b.phase === "IDLE" ? [] : b.samples.slice(-1800),
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO hub_kv (k, v) VALUES ('live_bridge', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      JSON.stringify(compact)
    );
    this.lastBridgeSqlSaveAt = Date.now();
  }

  private async refreshD1Cache(): Promise<void> {
    const [batches, inStockBeans, ntfyTopic] = await Promise.all([
      listBatches(this.env.DB),
      listGreenBeans(this.env.DB, true),
      getPref(this.env.DB, "ntfy_topic", ""),
    ]);
    this.cachedBatches = batches;
    this.cachedInStockBeans = inStockBeans;
    this.cachedNtfyTopic = ntfyTopic;
    this.d1CacheLoaded = true;
  }

  private async ensureD1Cache(): Promise<void> {
    if (!this.d1CacheLoaded) {
      await this.refreshD1Cache();
    }
  }

  private isActivePhase(phase?: string): boolean {
    return (
      phase === "PREHEAT" ||
      phase === "ROASTING" ||
      phase === "COOLING" ||
      phase === "COOLDOWN"
    );
  }

  private getActiveBridgeWs(exclude?: WebSocket): WebSocket | null {
    for (const ws of this.ctx.getWebSockets("bridge")) {
      if (ws === exclude) continue;
      if (ws.readyState === WebSocket.OPEN) return ws;
    }
    return null;
  }

  private getActiveClientCount(exclude?: WebSocket): number {
    let count = 0;
    for (const ws of this.ctx.getWebSockets("client")) {
      if (ws === exclude) continue;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        count++;
      }
    }
    return count;
  }

  private isBridgeOnline(): boolean {
    const ws = this.getActiveBridgeWs();
    if (!ws || !this.liveBridge || this.bridgeUnresponsive) return false;
    // During active roasting, Bridge pushes every 1s; if silent > 25s, treat as offline even before alarm closes it.
    // During IDLE/FINISHED, Bridge intentionally stops periodic pushes when idle or TC4 disconnected (auto-response ping keeps WS alive).
    if (this.isActivePhase(this.liveBridge.phase)) {
      const ageSec = Date.now() / 1000 - (this.liveBridge.last_seen_at || 0);
      if (ageSec > 25) return false;
    }
    return true;
  }

  private sendUiPresenceToBridge(clients: number, ws?: WebSocket | null): void {
    const target = ws || this.getActiveBridgeWs();
    if (!target || target.readyState !== WebSocket.OPEN) return;
    try {
      target.send(JSON.stringify({ type: "ui_presence", clients }));
    } catch {
      // ignore
    }
  }

  private sendSessionSyncToBridge(ws?: WebSocket | null): void {
    const target = ws || this.getActiveBridgeWs();
    if (!target || target.readyState !== WebSocket.OPEN) return;
    const d = this.draft || this.loadDraftFromSql();
    try {
      target.send(
        JSON.stringify({
          type: "sync_session",
          payload: {
            preheat_target: d.preheat_target,
            cooldown_target: d.cooldown_target,
            auto_schedule: d.auto_schedule,
            active_batch_id: d.active_batch_id,
            batch_meta: d.batch_meta,
            ghost: d.ghost,
            ui_clients: this.getActiveClientCount(),
          },
        })
      );
    } catch {
      // ignore
    }
  }

  private applyBridgeState(
    s: Record<string, any>,
    opts: { isHello?: boolean; forceSaveSql?: boolean } = {}
  ): { prevPhase: string; prevConnected: boolean; lb: LiveBridgeState } {
    const prev = this.liveBridge;
    const prevPhase = prev?.phase || "";
    const prevConnected = Boolean(prev?.telemetry?.connected);

    let samples: RoastSample[];
    if (opts.isHello) {
      samples = Array.isArray(s.samples) ? s.samples : [];
    } else {
      samples = prev?.samples || [];
      if (Array.isArray(s.samples)) {
        samples = s.samples;
      } else if (s.latest_sample) {
        const ls = s.latest_sample as RoastSample;
        const last = samples[samples.length - 1];
        if (!last || ls.t > last.t) {
          samples = [...samples, ls];
        } else if (ls.t === last.t) {
          samples = [...samples.slice(0, -1), ls];
        }
      } else if (s.phase === "IDLE" && prev?.phase !== "IDLE") {
        samples = [];
      }
    }

    const port = s.port || s.telemetry?.port || prev?.port || "/dev/ttyUSB0";
    const rawTelemetry = s.telemetry && typeof s.telemetry === "object" ? s.telemetry : {};
    const telemetry =
      Object.keys(rawTelemetry).length > 0
        ? { ...defaultTelemetry(port, ""), ...rawTelemetry }
        : defaultTelemetry(port, "TC4 控制器尚未連線");

    const rawMetrics = s.metrics && typeof s.metrics === "object" ? s.metrics : {};
    const metrics = { ...defaultMetrics(), ...rawMetrics };

    const lb: LiveBridgeState = {
      phase: s.phase || "IDLE",
      preheat_target: s.preheat_target ?? (this.draft?.preheat_target || 188),
      preheat_ready: !!s.preheat_ready,
      cooldown_target: s.cooldown_target ?? 60,
      auto_schedule: s.auto_schedule ?? (this.draft?.auto_schedule ?? true),
      telemetry,
      metrics,
      events: s.events && typeof s.events === "object" ? s.events : {},
      samples,
      comm_log: Array.isArray(s.comm_log) ? s.comm_log : opts.isHello ? [] : prev?.comm_log || [],
      device_id: s.device_id || prev?.device_id || "",
      hostname: s.hostname || prev?.hostname || "roaster",
      port,
      last_seen_at: Date.now() / 1000,
    };

    this.liveBridge = lb;
    this.bridgeUnresponsive = false;

    // Sync auto_schedule back to draft if RPI changed it (e.g. overtemp / manual override)
    if (this.draft && typeof s.auto_schedule === "boolean" && s.auto_schedule !== this.draft.auto_schedule) {
      this.draft.auto_schedule = s.auto_schedule;
      this.saveDraftToSql(this.draft);
    }

    const nowMs = Date.now();
    const curConnected = Boolean(lb.telemetry?.connected);
    const shouldPersistSql =
      Boolean(opts.forceSaveSql) ||
      prevPhase !== lb.phase ||
      prevConnected !== curConnected ||
      (this.isActivePhase(lb.phase) && nowMs - this.lastBridgeSqlSaveAt >= 60_000);

    if (shouldPersistSql) {
      this.saveBridgeMetaToSql(lb);
    }

    return { prevPhase, prevConnected, lb };
  }

  private resolvePendingStateRequests(reqId?: string): void {
    if (reqId) {
      const exact = this.pendingStateRequests.get(reqId);
      if (exact) {
        clearTimeout(exact.timer);
        this.pendingStateRequests.delete(reqId);
        exact.resolve(true);
      }
    }
    // Any fresh bridge_state satisfies all currently waiting state probes
    for (const [id, entry] of this.pendingStateRequests.entries()) {
      clearTimeout(entry.timer);
      this.pendingStateRequests.delete(id);
      entry.resolve(true);
    }
  }

  private rejectAllPendingAcks(errorMsg: string): void {
    for (const [id, p] of this.pendingAcks.entries()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: errorMsg });
      this.pendingAcks.delete(id);
    }
  }

  private rejectAllPendingStateRequests(): void {
    for (const [id, p] of this.pendingStateRequests.entries()) {
      clearTimeout(p.timer);
      p.resolve(false);
      this.pendingStateRequests.delete(id);
    }
  }

  private async handleZombieBridge(ws: WebSocket): Promise<void> {
    this.bridgeUnresponsive = true;
    try {
      ws.close(1001, "bridge_unresponsive");
    } catch {
      // ignore
    }
    this.rejectAllPendingAcks("樹莓派連線逾時已離線");
    await this.syncAlarmSchedule();
    if (this.getActiveClientCount() > 0) {
      const snap = await this.buildSnapshot(false);
      this.broadcastToClients(snap);
    }
  }

  private async probeBridgeState(ws: WebSocket, timeoutMs: number): Promise<boolean> {
    const reqId = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(async () => {
        this.pendingStateRequests.delete(reqId);
        if (this.getActiveBridgeWs() === ws) {
          await this.handleZombieBridge(ws);
        }
        resolve(false);
      }, timeoutMs);

      this.pendingStateRequests.set(reqId, { resolve, timer });
      try {
        ws.send(JSON.stringify({ type: "request_state", req_id: reqId }));
      } catch {
        clearTimeout(timer);
        this.pendingStateRequests.delete(reqId);
        void this.handleZombieBridge(ws).finally(() => resolve(false));
      }
    });
  }

  private async ensureFreshBridgeState(maxAgeSec = 5, timeoutMs = 3500): Promise<boolean> {
    const ws = this.getActiveBridgeWs();
    if (!ws) return false;
    const ageSec = this.liveBridge
      ? Date.now() / 1000 - (this.liveBridge.last_seen_at || 0)
      : Infinity;
    if (!this.bridgeUnresponsive && ageSec <= maxAgeSec) {
      return true;
    }
    if (this.inflightStateProbe) {
      return this.inflightStateProbe;
    }
    this.inflightStateProbe = this.probeBridgeState(ws, timeoutMs).finally(() => {
      this.inflightStateProbe = null;
    });
    return this.inflightStateProbe;
  }

  private async syncAlarmSchedule(): Promise<void> {
    const ws = this.getActiveBridgeWs();
    const hasClients = this.getActiveClientCount() > 0;
    const activePhase = this.isActivePhase(this.liveBridge?.phase);

    if (ws && !this.bridgeUnresponsive && (hasClients || activePhase)) {
      const intervalMs = activePhase ? 15_000 : 20_000;
      const target = Date.now() + intervalMs;
      const existing = await this.ctx.storage.getAlarm();
      if (existing === null || existing > target + 2_000 || existing <= Date.now()) {
        await this.ctx.storage.setAlarm(target);
      }
    } else {
      const existing = await this.ctx.storage.getAlarm();
      if (existing !== null) {
        await this.ctx.storage.deleteAlarm();
      }
    }
  }

  async alarm(): Promise<void> {
    const ws = this.getActiveBridgeWs();
    const hasClients = this.getActiveClientCount() > 0;
    const activePhase = this.isActivePhase(this.liveBridge?.phase);

    if (!ws || (!hasClients && !activePhase)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const ageSec = this.liveBridge
      ? Date.now() / 1000 - (this.liveBridge.last_seen_at || 0)
      : Infinity;

    if (ageSec > 15) {
      await this.ensureFreshBridgeState(15, 3500);
    }

    await this.syncAlarmSchedule();
  }

  private async buildSnapshot(includeSamples = true): Promise<Record<string, any>> {
    await this.ensureD1Cache();
    const d = this.draft || this.loadDraftFromSql();
    const bridgeOnline = this.isBridgeOnline();
    const lb = this.liveBridge;

    const pendingBatches = this.cachedBatches.filter((b) => b.status === "pending");
    const inStockBeans = this.cachedInStockBeans;
    const ntfyTopic = this.cachedNtfyTopic;

    const phase = bridgeOnline && lb ? lb.phase || "IDLE" : "IDLE";
    const hasTelemetry = Boolean(
      bridgeOnline && lb && lb.telemetry && Object.keys(lb.telemetry).length > 0
    );
    const telemetry = hasTelemetry
      ? { ...defaultTelemetry(lb?.port || "/dev/ttyUSB0", ""), ...lb!.telemetry }
      : defaultTelemetry(lb?.port || "/dev/ttyUSB0", bridgeOnline ? "TC4 控制器尚未連線" : "");

    const connectionStatus = !bridgeOnline
      ? "rpi_offline"
      : telemetry.connected
        ? "online"
        : "tc4_disconnected";

    const metrics =
      bridgeOnline && lb && lb.metrics
        ? { ...defaultMetrics(), ...lb.metrics }
        : defaultMetrics();

    const samples = bridgeOnline && lb ? lb.samples || [] : [];
    const snap: Record<string, any> = {
      type: "state",
      cloud_mode: true,
      bridge_online: bridgeOnline,
      connection_status: connectionStatus,
      bridge_device_id: lb?.device_id || "",
      bridge_last_seen: lb?.last_seen_at || 0,
      phase,
      preheat_target: bridgeOnline && lb ? lb.preheat_target ?? d.preheat_target : d.preheat_target,
      preheat_ready: bridgeOnline && lb ? !!lb.preheat_ready : false,
      cooldown_target: d.cooldown_target,
      auto_schedule: bridgeOnline && lb ? lb.auto_schedule ?? d.auto_schedule : d.auto_schedule,
      active_batch_id: d.active_batch_id,
      pending_batch_count: pendingBatches.length,
      next_pending_batch: pendingBatches[0] || null,
      in_stock_beans: inStockBeans,
      in_stock_bean_count: inStockBeans.length,
      last_saved_roast_id: d.last_saved_roast_id,
      ntfy_topic: ntfyTopic,
      telemetry,
      metrics,
      events: bridgeOnline && lb ? lb.events || {} : {},
      batch_meta: d.batch_meta,
      ghost: d.ghost,
      comm_log: bridgeOnline && lb ? (lb.comm_log || []).slice(-12) : [],
    };
    if (includeSamples) {
      snap.samples = samples;
    } else {
      snap.latest_sample = samples.length ? samples[samples.length - 1] : null;
    }
    return snap;
  }

  private broadcastToClients(payload: Record<string, any>): void {
    const clients = this.ctx.getWebSockets("client");
    if (clients.length === 0) return;
    const text = JSON.stringify(payload);
    for (const ws of clients) {
      try {
        ws.send(text);
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {
          // ignore
        }
      }
    }
  }

  private defaultCommandTimeout(action: string): number {
    return SLOW_BRIDGE_ACTIONS.has(action) ? 15_000 : 8_000;
  }

  private async sendBridgeCommand(
    action: string,
    payload: Record<string, any> = {},
    timeoutMs?: number
  ): Promise<{ ok: boolean; error?: string; data?: any }> {
    const ws = this.isBridgeOnline() ? this.getActiveBridgeWs() : null;
    if (!ws) {
      return {
        ok: false,
        error: "🔌 樹莓派目前離線，請先開啟樹莓派電源（或開啟「模擬模式」練習曲線）",
      };
    }
    const effectiveTimeout = timeoutMs ?? this.defaultCommandTimeout(action);
    const cmdId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(cmdId);
        resolve({ ok: false, error: "樹莓派回應逾時，請確認網路與 TC4 控制器連線狀態" });
      }, effectiveTimeout);
      this.pendingAcks.set(cmdId, { resolve, timer });
      try {
        ws.send(JSON.stringify({ type: "cmd", cmd_id: cmdId, action, payload }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingAcks.delete(cmdId);
        resolve({ ok: false, error: `送出指令失敗: ${String(err)}` });
      }
    });
  }

  private async handleRoastCompleted(ws: WebSocket, msg: any): Promise<void> {
    const p = msg.payload;
    const reqId = msg.request_id || p.client_request_id || null;
    const d = this.draft || this.loadDraftFromSql();

    // Only fall back to current draft when key is omitted; explicit null must NEVER fall back to draft!
    const rawGbid = "green_bean_id" in p ? p.green_bean_id : d.batch_meta.green_bean_id;
    const gbidNum = rawGbid !== null && rawGbid !== undefined ? Number(rawGbid) : NaN;
    const gbid = Number.isFinite(gbidNum) && gbidNum > 0 ? Math.trunc(gbidNum) : null;

    const rawAbid = "active_batch_id" in p ? p.active_batch_id : d.active_batch_id;
    const abidNum = rawAbid !== null && rawAbid !== undefined ? Number(rawAbid) : NaN;
    const abid = Number.isFinite(abidNum) && abidNum > 0 ? Math.trunc(abidNum) : null;

    const rawUsedG = "green_weight_g" in p ? p.green_weight_g : d.batch_meta.green_weight_g;
    const usedG = Math.max(0, finiteNum(rawUsedG, 0));

    const { id: roastId, created, updatedBean } = await completeRoastAtomic(
      this.env.DB,
      {
        ...p,
        green_bean_id: gbid,
        client_request_id: reqId,
      },
      {
        deductBeanId: gbid,
        deductWeightG: usedG,
        activeBatchId: abid,
      }
    );

    let invDeducted: any = null;
    d.last_saved_roast_id = roastId;

    if (created) {
      if (updatedBean && gbid) {
        invDeducted = {
          bean_id: gbid,
          bean_name: updatedBean.bean_name,
          deducted_g: usedG,
          remaining_g: updatedBean.remaining_weight_g,
          depleted: !updatedBean.in_stock,
        };
        if (!updatedBean.in_stock && d.batch_meta.green_bean_id === gbid) {
          d.batch_meta.green_bean_id = null;
        }
      }
      if (abid && d.active_batch_id === abid) {
        d.active_batch_id = null;
      }
      await this.refreshD1Cache();
    }
    this.saveDraftToSql(d);

    try {
      ws.send(
        JSON.stringify({
          type: "roast_saved_ack",
          request_id: reqId,
          roast_id: roastId,
          inventory_deducted: invDeducted,
        })
      );
    } catch {
      // ignore
    }

    if (this.getActiveClientCount() > 0) {
      const snap = await this.buildSnapshot(true);
      this.broadcastToClients({
        type: "roast_saved",
        roast_id: roastId,
        inventory_deducted: invDeducted,
      });
      this.broadcastToClients(snap);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // ---- WebSocket Upgrade: RPI Bridge ----
    if (path === "/ws/bridge") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      for (const old of this.ctx.getWebSockets("bridge")) {
        try {
          old.close(1000, "replaced by new bridge connection");
        } catch {
          // ignore
        }
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["bridge"]);
      this.bridgeUnresponsive = false;
      return new Response(null, { status: 101, webSocket: client });
    }

    // ---- WebSocket Upgrade: Browser Client ----
    if (path === "/ws") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const prevClients = this.getActiveClientCount();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["client"]);
      const newClients = prevClients + 1;

      if (prevClients === 0) {
        this.sendUiPresenceToBridge(newClients);
      }

      // Pull-on-demand: wake Bridge state if stale > 5s (e.g. DO just resumed from hibernation)
      await this.ensureFreshBridgeState(5, 3500);
      await this.syncAlarmSchedule();

      const snap = await this.buildSnapshot(true);
      try {
        server.send(JSON.stringify(snap));
      } catch {
        // ignore
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // ---- Internal HTTP APIs called by Worker ----
    const d = this.draft || this.loadDraftFromSql();

    if (path === "/internal/state" && method === "GET") {
      const inc = url.searchParams.get("samples") !== "0";
      const shouldProbe = url.searchParams.get("probe") !== "0";
      if (shouldProbe) {
        await this.ensureFreshBridgeState(5, 3500);
      }
      return Response.json(await this.buildSnapshot(inc));
    }

    if (path === "/internal/broadcast" && method === "POST") {
      await this.refreshD1Cache();
      const snap = await this.buildSnapshot(false);
      this.broadcastToClients(snap);
      return Response.json({ ok: true, state: snap });
    }

    if (path === "/internal/settings" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      if (body.preheat_target !== undefined) {
        d.preheat_target = Math.max(0, finiteNum(body.preheat_target, d.preheat_target));
      }
      if (body.auto_schedule !== undefined) d.auto_schedule = Boolean(body.auto_schedule);
      if (body.green_weight_g !== undefined) {
        d.batch_meta.green_weight_g = Math.max(
          0,
          finiteNum(body.green_weight_g, d.batch_meta.green_weight_g)
        );
      }
      if (body.clear_green_bean_id) {
        d.batch_meta.green_bean_id = null;
      } else if (body.green_bean_id !== undefined) {
        const gbid = Number(body.green_bean_id);
        d.batch_meta.green_bean_id =
          body.green_bean_id && Number.isFinite(gbid) && gbid > 0 ? Math.trunc(gbid) : null;
      }
      if (body.bean_country !== undefined) d.batch_meta.bean_country = String(body.bean_country).trim();
      if (body.bean_process !== undefined) d.batch_meta.bean_process = String(body.bean_process).trim();
      if (body.bean_farm !== undefined) d.batch_meta.bean_farm = String(body.bean_farm).trim();
      if (body.roast_level !== undefined) d.batch_meta.roast_level = String(body.roast_level).trim();
      if (["bean_country", "bean_process", "bean_farm"].some((k) => body[k] !== undefined)) {
        d.batch_meta.bean_name = composeBeanName(
          d.batch_meta.bean_country,
          d.batch_meta.bean_process,
          d.batch_meta.bean_farm
        );
      }
      if (body.ntfy_topic !== undefined) {
        this.cachedNtfyTopic = String(body.ntfy_topic || "").trim().replace(/^\/+|\/+$/g, "");
      }
      this.saveDraftToSql(d);
      this.sendSessionSyncToBridge();
      const snap = await this.buildSnapshot(false);
      this.broadcastToClients(snap);
      return Response.json(snap);
    }

    if (path === "/internal/ghost" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      if (body.source === "clear") {
        d.ghost = null;
      } else if (body.source === "preset" && body.id) {
        const prof = getProfileById(String(body.id));
        if (!prof) return Response.json({ detail: "找不到預設曲線" }, { status: 404 });
        d.ghost = {
          source: "preset",
          id: prof.id,
          name: prof.name,
          subtitle: prof.subtitle,
          roast_level_label: prof.roast_level_label,
          charge_temp: prof.charge_temp,
          fc_start_target: prof.fc_start_target,
          drop_temp: prof.drop_temp,
          dtr_target: prof.dtr_target,
          stages: prof.stages,
          curve: prof.curve,
        };
        d.preheat_target = prof.charge_temp;
        d.batch_meta.roast_level = prof.roast_level_label;
        if (!d.batch_meta.green_bean_id) {
          const country = prof.origin.split("(")[0].trim();
          const rawP = prof.process.split("(")[0].trim();
          const proc = rawP.includes("蜜")
            ? "蜜處理"
            : rawP.includes("日曬")
              ? "日曬"
              : rawP.includes("水洗")
                ? "水洗"
                : rawP;
          let farm = prof.bean_type.trim();
          if (country && farm.startsWith(country)) farm = farm.slice(country.length).trim();
          d.batch_meta.bean_country = country;
          d.batch_meta.bean_process = proc;
          d.batch_meta.bean_farm = farm;
          d.batch_meta.bean_name = composeBeanName(country, proc, farm, prof.bean_type);
          d.batch_meta.green_weight_g = prof.batch_size_g;
        }
      } else if (body.source === "history" && body.id) {
        const hid = Number(body.id);
        if (!Number.isFinite(hid)) {
          return Response.json({ detail: "無效的歷史紀錄 ID" }, { status: 400 });
        }
        const roast = await getRoast(this.env.DB, hid);
        if (!roast) return Response.json({ detail: "找不到歷史紀錄" }, { status: 404 });
        d.ghost = {
          source: "history",
          id: `history-${roast.id}`,
          name: `[歷史紀錄] ${roast.title}`,
          subtitle: `${roast.bean_name} · ${roast.roast_level}`,
          roast_level_label: roast.roast_level || "自訂",
          charge_temp: roast.charge_temp,
          drop_temp: roast.drop_temp,
          dtr_target: `${finiteNum(roast.dtr_pct, 0).toFixed(1)}%`,
          stages: [],
          curve: (roast.samples || []).map((s: any) => ({
            t: s.t,
            bt: s.bt,
            ror: s.ror || 0,
            heat: s.heat || 0,
            vent: s.vent || 0,
          })),
        };
        const chargeT = finiteNum(roast.charge_temp, 0);
        if (chargeT >= 100) d.preheat_target = chargeT;
      } else {
        return Response.json({ detail: "無效的背景曲線參數" }, { status: 400 });
      }
      this.saveDraftToSql(d);
      this.sendSessionSyncToBridge();
      const snap = await this.buildSnapshot(false);
      this.broadcastToClients(snap);
      return Response.json(snap);
    }

    if (path === "/internal/select_green_bean" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      const beanId = Number(body.bean_id);
      if (!Number.isFinite(beanId)) {
        return Response.json({ detail: "無效的生豆 ID" }, { status: 400 });
      }
      const bean = await getGreenBean(this.env.DB, beanId);
      if (!bean) return Response.json({ detail: "找不到指定的生豆庫存" }, { status: 404 });
      const applyProfile = body.apply_profile !== false;
      const isRoasting = this.isBridgeOnline() && this.liveBridge?.phase === "ROASTING";
      if (applyProfile && bean.default_profile_id && !isRoasting) {
        const prof = getProfileById(bean.default_profile_id);
        if (prof) {
          d.ghost = {
            source: "preset",
            id: prof.id,
            name: prof.name,
            subtitle: prof.subtitle,
            roast_level_label: prof.roast_level_label,
            charge_temp: prof.charge_temp,
            fc_start_target: prof.fc_start_target,
            drop_temp: prof.drop_temp,
            dtr_target: prof.dtr_target,
            stages: prof.stages,
            curve: prof.curve,
          };
          d.preheat_target = prof.charge_temp;
          d.auto_schedule = true;
          d.batch_meta.roast_level = prof.roast_level_label;
        }
      }
      d.batch_meta.green_bean_id = bean.id;
      d.batch_meta.bean_country = bean.bean_country;
      d.batch_meta.bean_process = bean.bean_process;
      d.batch_meta.bean_farm = bean.bean_farm;
      d.batch_meta.bean_name = bean.bean_name;
      const curW = finiteNum(d.batch_meta.green_weight_g, 320);
      if (bean.remaining_weight_g >= 50 && bean.remaining_weight_g < curW) {
        d.batch_meta.green_weight_g = Math.round(bean.remaining_weight_g);
      }
      this.saveDraftToSql(d);
      this.sendSessionSyncToBridge();
      const snap = await this.buildSnapshot(false);
      this.broadcastToClients(snap);
      return Response.json({ ok: true, state: snap });
    }

    if (path === "/internal/load_batch" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      const batchId = Number(body.batch_id);
      if (!Number.isFinite(batchId)) {
        return Response.json({ detail: "無效的批次 ID" }, { status: 400 });
      }
      const batch = await getBatch(this.env.DB, batchId);
      if (!batch) return Response.json({ detail: "找不到指定的烘豆批次" }, { status: 404 });
      if (this.isBridgeOnline() && this.liveBridge?.phase === "ROASTING") {
        return Response.json(
          { detail: "目前正在烘焙中，請先完成下豆或重置再載入下一鍋批次" },
          { status: 409 }
        );
      }
      const profileId = String(batch.profile_id || "").trim();
      if (profileId) {
        const prof = getProfileById(profileId);
        if (prof) {
          d.ghost = {
            source: "preset",
            id: prof.id,
            name: prof.name,
            subtitle: prof.subtitle,
            roast_level_label: prof.roast_level_label,
            charge_temp: prof.charge_temp,
            fc_start_target: prof.fc_start_target,
            drop_temp: prof.drop_temp,
            dtr_target: prof.dtr_target,
            stages: prof.stages,
            curve: prof.curve,
          };
          d.auto_schedule = true;
        } else {
          d.ghost = null;
          d.auto_schedule = false;
        }
      } else {
        // Manual mode: clear stale ghost curve and disable auto schedule
        d.ghost = null;
        d.auto_schedule = false;
      }
      d.batch_meta.green_bean_id = batch.green_bean_id ?? null;
      d.batch_meta.bean_country = batch.bean_country || "";
      d.batch_meta.bean_process = batch.bean_process || "";
      d.batch_meta.bean_farm = batch.bean_farm || "";
      d.batch_meta.bean_name = composeBeanName(batch.bean_country, batch.bean_process, batch.bean_farm);
      d.batch_meta.green_weight_g = Math.max(0, finiteNum(batch.green_weight_g, 320));
      if (batch.roast_level) d.batch_meta.roast_level = batch.roast_level;
      d.batch_meta.notes = batch.notes || "";
      d.preheat_target = Math.max(0, finiteNum(batch.preheat_target, d.preheat_target || 188));
      d.active_batch_id = batch.id;
      d.last_saved_roast_id = null;

      // Atomically restore any previously active batch back to pending and mark this batch active
      await setBatchStatus(this.env.DB, batch.id, "active");
      await this.refreshD1Cache();
      this.saveDraftToSql(d);
      this.sendSessionSyncToBridge();

      let preheatWarn = "";
      if (body.start_preheat) {
        if (this.isBridgeOnline()) {
          await this.sendBridgeCommand("reset", {});
          const res = await this.sendBridgeCommand("preheat", { target_temp: d.preheat_target });
          if (!res.ok) preheatWarn = res.error || "";
        } else {
          preheatWarn = "已載入待烘批次至雲端（樹莓派目前離線，開機後可按預熱）";
        }
      } else if (this.isBridgeOnline()) {
        await this.sendBridgeCommand("reset", {});
      }
      await this.syncAlarmSchedule();
      const snap = await this.buildSnapshot(true);
      this.broadcastToClients(snap);
      return Response.json({ ok: true, warning: preheatWarn, state: snap });
    }

    if (path === "/internal/bridge_cmd" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        action: string;
        payload?: Record<string, any>;
      };
      if (body.action === "preheat" && body.payload?.target_temp !== undefined) {
        d.preheat_target = Math.max(0, finiteNum(body.payload.target_temp, d.preheat_target));
        this.saveDraftToSql(d);
        this.sendSessionSyncToBridge();
      } else if (body.action === "reset") {
        d.last_saved_roast_id = null;
        this.saveDraftToSql(d);
      } else if (body.action === "control" && body.payload?.manual_override !== false) {
        if (body.payload?.heat !== undefined || body.payload?.vent !== undefined) {
          if (this.liveBridge?.phase === "ROASTING" && d.auto_schedule) {
            d.auto_schedule = false;
            this.saveDraftToSql(d);
          }
        }
      }
      const res = await this.sendBridgeCommand(body.action, body.payload || {});
      if (!res.ok) {
        return Response.json({ detail: res.error || "指令失敗" }, { status: 503 });
      }
      await this.syncAlarmSchedule();
      const snap = await this.buildSnapshot(body.action === "reset" || body.action === "event");
      this.broadcastToClients(snap);
      return Response.json({ ok: true, event: res.data?.event, state: snap });
    }

    if (path === "/internal/clear_active_refs" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      if (body.batch_id && d.active_batch_id === Number(body.batch_id)) {
        d.active_batch_id = null;
      }
      if (body.green_bean_id && d.batch_meta.green_bean_id === Number(body.green_bean_id)) {
        d.batch_meta.green_bean_id = null;
      }
      await this.refreshD1Cache();
      this.saveDraftToSql(d);
      this.sendSessionSyncToBridge();
      const snap = await this.buildSnapshot(false);
      this.broadcastToClients(snap);
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let msg: any;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const tags = this.ctx.getTags(ws);
    if (!tags.includes("bridge")) {
      // Client messages (optional ping handled by WebSocket auto-response)
      return;
    }

    if (msg.type === "bridge_hello") {
      const { lb } = this.applyBridgeState(msg, { isHello: true, forceSaveSql: true });
      this.resolvePendingStateRequests(msg.req_id);
      const clientCount = this.getActiveClientCount();

      // Only push cloud draft down to RPI if RPI is IDLE/FINISHED (never clobber an active in-progress roast!)
      if (lb.phase === "IDLE" || lb.phase === "FINISHED") {
        this.sendSessionSyncToBridge(ws);
      } else {
        this.sendUiPresenceToBridge(clientCount, ws);
      }
      await this.syncAlarmSchedule();

      if (clientCount > 0) {
        const snap = await this.buildSnapshot(true);
        this.broadcastToClients(snap);
      }
      return;
    }

    if (msg.type === "bridge_state" && msg.state) {
      this.applyBridgeState(msg.state);
      this.resolvePendingStateRequests(msg.req_id);
      await this.syncAlarmSchedule();

      // Zero-client fast path: skip buildSnapshot (and D1!) and broadcast completely
      if (this.getActiveClientCount() === 0) {
        return;
      }

      const snap = await this.buildSnapshot(Array.isArray(msg.state.samples));
      this.broadcastToClients(snap);
      return;
    }

    if (msg.type === "cmd_ack" && msg.cmd_id) {
      // If cmd_ack embeds fresh state, apply it synchronously into memory BEFORE resolving the waiting HTTP request
      if (msg.state && typeof msg.state === "object") {
        this.applyBridgeState(msg.state);
        this.resolvePendingStateRequests();
      }
      const pending = this.pendingAcks.get(msg.cmd_id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAcks.delete(msg.cmd_id);
        pending.resolve({ ok: !!msg.ok, error: msg.error, data: msg.data });
      }
      return;
    }

    if (msg.type === "roast_completed" && msg.payload) {
      const task = this.roastCompletedQueue.then(() => this.handleRoastCompleted(ws, msg));
      this.roastCompletedQueue = task.catch((err) => {
        console.error(JSON.stringify({ level: "error", msg: "roast_completed_error", err: String(err) }));
      });
      await task;
      return;
    }

    if (msg.type === "push_alert") {
      const topic = this.d1CacheLoaded
        ? this.cachedNtfyTopic
        : await getPref(this.env.DB, "ntfy_topic", "");
      if (topic) {
        await sendNtfyPush(
          topic,
          String(msg.title || "Roaster Alert"),
          String(msg.message || ""),
          String(msg.priority || "high")
        );
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("client")) {
      const remaining = this.getActiveClientCount(ws);
      if (remaining === 0) {
        this.sendUiPresenceToBridge(0);
      }
      await this.syncAlarmSchedule();
      return;
    }

    if (tags.includes("bridge")) {
      // Ignore close of an old replaced socket if a newer active bridge socket is already connected
      if (this.getActiveBridgeWs(ws)) {
        return;
      }
      this.rejectAllPendingAcks("樹莓派連線已中斷");
      this.rejectAllPendingStateRequests();
      await this.syncAlarmSchedule();
      if (!this.bridgeUnresponsive && this.getActiveClientCount() > 0) {
        const snap = await this.buildSnapshot(false);
        this.broadcastToClients(snap);
      }
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}
