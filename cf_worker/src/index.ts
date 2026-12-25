import { authenticateBridge, authenticateBrowserUser } from "./auth";
import {
  addBeanTags,
  adjustGreenBeanStock,
  clearDoneBatches,
  createBatch,
  createGreenBean,
  deleteBatch,
  deleteBeanTag,
  deleteGreenBean,
  deleteRoast,
  exportArtisanAlog,
  getBatch,
  getBeanSuggestions,
  getPref,
  getRoast,
  listBatches,
  listGreenBeans,
  listRoasts,
  moveBatch,
  saveRoast,
  setPref,
  updateBatch,
  updateGreenBean,
  updateRoastMeta,
} from "./db";
import { RoasterHub, sendNtfyPush } from "./hub";
import { getAllProfiles, getProfileById } from "./profiles";
import type { Env } from "./types";

export { RoasterHub };

const API_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...API_HEADERS,
    },
  });
}

class BadJsonError extends Error {
  constructor() {
    super("請求內容不是有效的 JSON 格式");
  }
}

async function readJson(request: Request): Promise<Record<string, any>> {
  const txt = await request.text();
  if (!txt.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(txt);
  } catch {
    throw new BadJsonError();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadJsonError();
  }
  return parsed as Record<string, any>;
}

function getHubStub(env: Env): DurableObjectStub {
  const id = env.ROASTER_HUB.idFromName("primary-roaster");
  return env.ROASTER_HUB.get(id);
}

async function hubCall(
  env: Env,
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown
): Promise<Response> {
  const stub = getHubStub(env);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return stub.fetch(`https://roaster-hub.internal${path}`, init);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // ---- 1. RPI Bridge WebSocket (authenticated via EDGE_GATE_SECRET + BRIDGE_TOKEN) ----
    if (path === "/ws/bridge") {
      const ok = await authenticateBridge(request, env);
      if (!ok) {
        return jsonResp({ error: "not_found" }, 404);
      }
      return getHubStub(env).fetch(request);
    }

    // ---- 2. All Human Browser / PWA Requests (authenticated via meetate-gate SSO) ----
    const user = await authenticateBrowserUser(request, env);
    if (!user) {
      return jsonResp({ error: "not_found" }, 404);
    }

    // ---- 3. Live Browser WebSocket ----
    if (path === "/ws") {
      const origin = request.headers.get("Origin");
      if (!origin || origin !== url.origin) {
        return jsonResp({ detail: "Forbidden WebSocket origin" }, 403);
      }
      return getHubStub(env).fetch(request);
    }

    // ---- 4. Static Assets ----
    if (!path.startsWith("/api/")) {
      let assetReq = request;
      if (path.startsWith("/static/")) {
        const u = new URL(request.url);
        u.pathname = path.slice("/static".length);
        assetReq = new Request(u.toString(), request);
      }
      const resp = await env.ASSETS.fetch(assetReq);
      if (resp.status === 200) {
        const headers = new Headers(resp.headers);
        headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
        return new Response(resp.body, { status: resp.status, headers });
      }
      return resp;
    }

    // ---- 5. Cloud REST API ----
    try {
      // Health & Device info
      if (path === "/api/health" && method === "GET") {
        const stateResp = await hubCall(env, "/internal/state?samples=0", "GET");
        const st = (await stateResp.json()) as any;
        return jsonResp({
          ok: true,
          cloud: true,
          bridge_online: !!st.bridge_online,
          phase: st.phase,
          user: user.email,
        });
      }

      if (path === "/api/device" && method === "GET") {
        const stateResp = await hubCall(env, "/internal/state?samples=0", "GET");
        const st = (await stateResp.json()) as any;
        return jsonResp({
          cloud_mode: true,
          device_id: st.bridge_device_id || "rpi-bridge",
          hostname: "roast.meetate.cc",
          mdns_host: "roast.meetate.cc",
          port: 443,
          url: "https://roast.meetate.cc",
          bridge_online: !!st.bridge_online,
          bridge_last_seen: st.bridge_last_seen || 0,
          interfaces: [],
          dual_link: false,
        });
      }

      // Live State
      if (path === "/api/state" && method === "GET") {
        return hubCall(env, "/internal/state?samples=1", "GET");
      }

      // Settings (Cloud Draft + D1 prefs + push to Bridge)
      if (path === "/api/settings" && method === "POST") {
        const body = await readJson(request);
        if (body.ntfy_topic !== undefined) {
          await setPref(
            env.DB,
            "ntfy_topic",
            String(body.ntfy_topic || "").trim().replace(/^\/+|\/+$/g, "")
          );
        }
        if (
          body.bean_country !== undefined ||
          body.bean_process !== undefined ||
          body.bean_farm !== undefined
        ) {
          await addBeanTags(
            env.DB,
            String(body.bean_country || ""),
            String(body.bean_process || ""),
            String(body.bean_farm || "")
          );
        }
        return hubCall(env, "/internal/settings", "POST", body);
      }

      // Push notification test
      if (path === "/api/notify/test" && method === "POST") {
        const body = await readJson(request);
        const topic = await getPref(env.DB, "ntfy_topic", "");
        if (!topic) return jsonResp({ detail: "請先輸入 ntfy 推播頻道名稱" }, 400);
        const rawDelay = Number(body.delay_sec ?? 0);
        const delay = Number.isFinite(rawDelay) ? Math.max(0, Math.min(30, rawDelay)) : 0;
        if (delay > 0) {
          ctx.waitUntil(
            new Promise<void>((res) => setTimeout(res, delay * 1000)).then(() =>
              sendNtfyPush(
                topic,
                "Drop Beans Test!",
                "黑武士雲端背景推播實測成功！即使你在看 YouTube 或鎖屏，準備下豆時都會這樣通知你。",
                "urgent"
              )
            )
          );
          return jsonResp({ ok: true, scheduled_sec: delay });
        }
        const ok = await sendNtfyPush(
          topic,
          "Roaster Cloud Test",
          "黑武士雲端控制台測試通知：收到這則訊息代表手機鎖屏推播已設定成功！",
          "high"
        );
        if (!ok) return jsonResp({ detail: "推播發送失敗，請確認 ntfy 頻道名稱" }, 500);
        return jsonResp({ ok: true });
      }

      // Bridge hardware commands
      if (path === "/api/control" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", {
          action: "control",
          payload: await readJson(request),
        });
      }
      if (path === "/api/preheat" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", {
          action: "preheat",
          payload: await readJson(request),
        });
      }
      if (path === "/api/event" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", {
          action: "event",
          payload: await readJson(request),
        });
      }
      if (path === "/api/cooldown" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", {
          action: "cooldown",
          payload: await readJson(request),
        });
      }
      if (path === "/api/estop" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", { action: "estop", payload: {} });
      }
      if (path === "/api/power_off" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", { action: "power_off", payload: {} });
      }
      if (path === "/api/reset" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", { action: "reset", payload: {} });
      }
      if (path === "/api/reconnect" && method === "POST") {
        return hubCall(env, "/internal/bridge_cmd", "POST", { action: "reconnect", payload: {} });
      }

      // Preset Profiles
      if (path === "/api/profiles" && method === "GET") {
        return jsonResp({ profiles: getAllProfiles() });
      }
      const profMatch = path.match(/^\/api\/profiles\/([^/]+)$/);
      if (profMatch && method === "GET") {
        const p = getProfileById(decodeURIComponent(profMatch[1]));
        if (!p) return jsonResp({ detail: "找不到指定的曲線" }, 404);
        return jsonResp(p);
      }

      // Ghost Reference Curve
      if (path === "/api/ghost" && method === "POST") {
        return hubCall(env, "/internal/ghost", "POST", await readJson(request));
      }

      // Bean Tags & Suggestions
      if (path === "/api/beans/suggestions" && method === "GET") {
        return jsonResp(await getBeanSuggestions(env.DB));
      }
      if (path === "/api/beans/tags" && method === "DELETE") {
        const body = await readJson(request);
        await deleteBeanTag(env.DB, String(body.kind || ""), String(body.value || ""));
        return jsonResp({ ok: true, suggestions: await getBeanSuggestions(env.DB) });
      }

      // Green Bean Inventory
      if (path === "/api/green_beans" && method === "GET") {
        const inStockOnly = url.searchParams.get("in_stock_only") === "true";
        const all = await listGreenBeans(env.DB, false);
        const beans = inStockOnly ? all.filter((b) => b.in_stock) : all;
        const inStockCnt = all.filter((b) => b.in_stock).length;
        const totalRem = all
          .filter((b) => b.in_stock)
          .reduce((acc, b) => acc + Number(b.remaining_weight_g || 0), 0);
        return jsonResp({
          beans,
          in_stock_count: inStockCnt,
          total_count: all.length,
          total_remaining_g: Math.round(totalRem * 10) / 10,
        });
      }
      if (path === "/api/green_beans" && method === "POST") {
        const bean = await createGreenBean(env.DB, await readJson(request));
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, bean });
      }
      const gbSelectMatch = path.match(/^\/api\/green_beans\/(\d+)\/select$/);
      if (gbSelectMatch && method === "POST") {
        const body = await readJson(request);
        return hubCall(env, "/internal/select_green_bean", "POST", {
          bean_id: Number(gbSelectMatch[1]),
          apply_profile: body.apply_profile !== false,
        });
      }
      const gbAdjMatch = path.match(/^\/api\/green_beans\/(\d+)\/adjust$/);
      if (gbAdjMatch && method === "POST") {
        const body = await readJson(request);
        const bean = await adjustGreenBeanStock(
          env.DB,
          Number(gbAdjMatch[1]),
          body.delta_g ?? null,
          body.set_remaining_g ?? null
        );
        if (!bean) return jsonResp({ detail: "找不到指定的生豆庫存" }, 404);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, bean });
      }
      const gbIdMatch = path.match(/^\/api\/green_beans\/(\d+)$/);
      if (gbIdMatch && method === "PATCH") {
        const bean = await updateGreenBean(env.DB, Number(gbIdMatch[1]), await readJson(request));
        if (!bean) return jsonResp({ detail: "找不到指定的生豆庫存" }, 404);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, bean });
      }
      if (gbIdMatch && method === "DELETE") {
        const id = Number(gbIdMatch[1]);
        const ok = await deleteGreenBean(env.DB, id);
        if (!ok) return jsonResp({ detail: "找不到指定的生豆庫存" }, 404);
        await hubCall(env, "/internal/clear_active_refs", "POST", { green_bean_id: id });
        return jsonResp({ ok: true });
      }

      // Roast Batches
      if (path === "/api/batches" && method === "GET") {
        const st = (await (await hubCall(env, "/internal/state?samples=0&probe=0", "GET")).json()) as any;
        return jsonResp({
          batches: await listBatches(env.DB),
          active_batch_id: st.active_batch_id ?? null,
        });
      }
      if (path === "/api/batches" && method === "POST") {
        const data = await readJson(request);
        if (data.profile_id && !data.profile_name) {
          const prof = getProfileById(String(data.profile_id));
          if (prof) {
            data.profile_name = prof.name;
            if (!data.roast_level) data.roast_level = prof.roast_level_label;
          }
        }
        const batch = await createBatch(env.DB, data);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, batch });
      }
      if (path === "/api/batches/clear_done" && method === "POST") {
        const removed = await clearDoneBatches(env.DB);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, removed });
      }
      const bStartMatch = path.match(/^\/api\/batches\/(\d+)\/start$/);
      if (bStartMatch && method === "POST") {
        const body = await readJson(request);
        return hubCall(env, "/internal/load_batch", "POST", {
          batch_id: Number(bStartMatch[1]),
          start_preheat: body.start_preheat !== false,
        });
      }
      const bDupMatch = path.match(/^\/api\/batches\/(\d+)\/duplicate$/);
      if (bDupMatch && method === "POST") {
        const src = await getBatch(env.DB, Number(bDupMatch[1]));
        if (!src) return jsonResp({ detail: "找不到指定的烘豆批次" }, 404);
        const batch = await createBatch(env.DB, src);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, batch });
      }
      const bMoveMatch = path.match(/^\/api\/batches\/(\d+)\/move$/);
      if (bMoveMatch && method === "POST") {
        const body = await readJson(request);
        const dir = body.direction === "up" ? "up" : body.direction === "down" ? "down" : null;
        if (!dir) return jsonResp({ detail: "方向必須為 up 或 down" }, 400);
        await moveBatch(env.DB, Number(bMoveMatch[1]), dir);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, batches: await listBatches(env.DB) });
      }
      const bIdMatch = path.match(/^\/api\/batches\/(\d+)$/);
      if (bIdMatch && method === "PATCH") {
        const data = await readJson(request);
        if (data.profile_id) {
          const prof = getProfileById(String(data.profile_id));
          if (prof) {
            data.profile_name = prof.name;
            if (!data.roast_level) data.roast_level = prof.roast_level_label;
          }
        }
        const batch = await updateBatch(env.DB, Number(bIdMatch[1]), data);
        if (!batch) return jsonResp({ detail: "找不到指定的烘豆批次" }, 404);
        await hubCall(env, "/internal/broadcast", "POST");
        return jsonResp({ ok: true, batch });
      }
      if (bIdMatch && method === "DELETE") {
        const id = Number(bIdMatch[1]);
        const ok = await deleteBatch(env.DB, id);
        if (!ok) return jsonResp({ detail: "找不到指定的烘豆批次" }, 404);
        await hubCall(env, "/internal/clear_active_refs", "POST", { batch_id: id });
        return jsonResp({ ok: true });
      }

      // Roast History
      if (path === "/api/roasts" && method === "GET") {
        return jsonResp({ roasts: await listRoasts(env.DB) });
      }
      if (path === "/api/roasts/save" && method === "POST") {
        const body = await readJson(request);
        if (!Array.isArray(body.samples) || body.samples.length === 0) {
          return jsonResp({ detail: "目前沒有可儲存的烘焙曲線資料" }, 400);
        }
        const { id } = await saveRoast(env.DB, body);
        return jsonResp({ ok: true, id });
      }
      const rExportMatch = path.match(/^\/api\/roasts\/(\d+)\/export\.alog$/);
      if (rExportMatch && method === "GET") {
        const alog = await exportArtisanAlog(env.DB, Number(rExportMatch[1]));
        if (!alog) return jsonResp({ detail: "找不到該筆烘焙紀錄" }, 404);
        return new Response(alog, {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition": `attachment; filename="roast_${rExportMatch[1]}.alog"`,
            ...API_HEADERS,
          },
        });
      }
      const rIdMatch = path.match(/^\/api\/roasts\/(\d+)$/);
      if (rIdMatch && method === "GET") {
        const roast = await getRoast(env.DB, Number(rIdMatch[1]));
        if (!roast) return jsonResp({ detail: "找不到該筆烘焙紀錄" }, 404);
        return jsonResp(roast);
      }
      if (rIdMatch && method === "PATCH") {
        const ok = await updateRoastMeta(env.DB, Number(rIdMatch[1]), await readJson(request));
        if (!ok) return jsonResp({ detail: "找不到該筆烘焙紀錄" }, 404);
        return jsonResp({ ok: true });
      }
      if (rIdMatch && method === "DELETE") {
        const ok = await deleteRoast(env.DB, Number(rIdMatch[1]));
        if (!ok) return jsonResp({ detail: "找不到該筆烘焙紀錄" }, 404);
        return jsonResp({ ok: true });
      }

      return jsonResp({ detail: "Not Found" }, 404);
    } catch (err) {
      if (err instanceof BadJsonError) {
        return jsonResp({ detail: err.message }, 400);
      }
      console.error(JSON.stringify({ level: "error", path, err: String(err) }));
      return jsonResp({ detail: "伺服器內部錯誤，請稍後再試" }, 500);
    }
  },
};
