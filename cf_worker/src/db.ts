import type { RoastEvent, RoastSample } from "./types";

export const DEFAULT_COUNTRIES = [
  "肯亞",
  "衣索比亞",
  "哥斯大黎加",
  "巴拿馬",
  "瓜地馬拉",
  "薩爾瓦多",
];

export const DEFAULT_PROCESSES = ["水洗", "日曬", "蜜處理"];

export const DEFAULT_FARM_TAGS = [
  "AA",
  "AB",
  "PB",
  "SHB",
  "耶加雪菲",
  "古吉",
  "藝伎",
  "安提瓜",
  "塔拉珠",
];

export function splitFarmTokens(raw: string | null | undefined): string[] {
  return String(raw || "")
    .split(/[\s,，、·]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function composeBeanName(
  country: string | null | undefined,
  process: string | null | undefined,
  farm: string | null | undefined,
  fallback = ""
): string {
  const parts = [country, process, farm]
    .map((p) => String(p || "").trim())
    .filter(Boolean);
  if (parts.length) return parts.join(" · ");
  return String(fallback || "").trim();
}

export async function ensureSeedTags(db: D1Database): Promise<void> {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM bean_tags").first<{ c: number }>();
  if (row && Number(row.c) > 0) return;
  const now = Date.now() / 1000;
  const stmts: D1PreparedStatement[] = [];
  DEFAULT_COUNTRIES.forEach((v, idx) => {
    stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)")
        .bind("countries", v, now - idx)
    );
  });
  DEFAULT_PROCESSES.forEach((v, idx) => {
    stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)")
        .bind("processes", v, now - idx)
    );
  });
  DEFAULT_FARM_TAGS.forEach((v, idx) => {
    stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)")
        .bind("farms", v, now - 1000 - idx)
    );
  });
  if (stmts.length) await db.batch(stmts);
}

export async function addBeanTags(
  db: D1Database,
  country = "",
  process = "",
  farm = ""
): Promise<void> {
  const now = Date.now() / 1000;
  const stmts: D1PreparedStatement[] = [];
  const c = country.trim();
  const p = process.trim();
  if (c) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(kind, value) DO UPDATE SET updated_at = excluded.updated_at"
        )
        .bind("countries", c, now)
    );
  }
  if (p) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(kind, value) DO UPDATE SET updated_at = excluded.updated_at"
        )
        .bind("processes", p, now)
    );
  }
  splitFarmTokens(farm).forEach((tok, idx) => {
    stmts.push(
      db
        .prepare(
          "INSERT INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(kind, value) DO UPDATE SET updated_at = excluded.updated_at"
        )
        .bind("farms", tok, now + idx * 0.001)
    );
  });
  if (stmts.length) await db.batch(stmts);
}

export async function deleteBeanTag(
  db: D1Database,
  kind: string,
  value: string
): Promise<boolean> {
  if (!["countries", "processes", "farms"].includes(kind)) return false;
  const res = await db
    .prepare("DELETE FROM bean_tags WHERE kind = ? AND value = ?")
    .bind(kind, value.trim())
    .run();
  return (res.meta?.changes || 0) > 0;
}

export async function getBeanSuggestions(
  db: D1Database
): Promise<{ countries: string[]; processes: string[]; farms: string[] }> {
  await ensureSeedTags(db);
  const { results } = await db
    .prepare("SELECT kind, value FROM bean_tags ORDER BY updated_at DESC")
    .all<{ kind: string; value: string }>();
  const out = { countries: [] as string[], processes: [] as string[], farms: [] as string[] };
  for (const r of results || []) {
    if (r.kind === "countries") out.countries.push(r.value);
    else if (r.kind === "processes") out.processes.push(r.value);
    else if (r.kind === "farms") out.farms.push(r.value);
  }
  return out;
}

// ---- App Prefs ----
export async function getPref(db: D1Database, key: string, fallback = ""): Promise<string> {
  const row = await db
    .prepare("SELECT value FROM app_prefs WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row ? row.value : fallback;
}

export async function setPref(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO app_prefs (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
    .bind(key, value, Date.now() / 1000)
    .run();
}

// ---- Green Bean Inventory ----
export interface GreenBeanRow {
  id: number;
  created_at: number;
  updated_at: number;
  bean_country: string;
  bean_process: string;
  bean_farm: string;
  bean_name: string;
  initial_weight_g: number;
  remaining_weight_g: number;
  default_profile_id: string;
  purchase_date: string;
  notes: string;
  archived: number;
  in_stock: boolean;
}

function enrichGreenBean(r: any): GreenBeanRow {
  const rem = Number(r.remaining_weight_g || 0);
  const arch = Number(r.archived || 0);
  return {
    ...r,
    initial_weight_g: Number(r.initial_weight_g || 0),
    remaining_weight_g: rem,
    archived: arch,
    bean_name: composeBeanName(r.bean_country, r.bean_process, r.bean_farm),
    in_stock: rem > 0 && arch === 0,
  };
}

export async function listGreenBeans(
  db: D1Database,
  onlyInStock = false
): Promise<GreenBeanRow[]> {
  const where = onlyInStock ? "WHERE remaining_weight_g > 0 AND archived = 0" : "";
  const { results } = await db
    .prepare(
      `SELECT * FROM green_beans ${where}
       ORDER BY CASE WHEN remaining_weight_g > 0 AND archived = 0 THEN 0 ELSE 1 END,
                updated_at DESC, id DESC`
    )
    .all();
  return (results || []).map(enrichGreenBean);
}

export async function getGreenBean(
  db: D1Database,
  id: number
): Promise<GreenBeanRow | null> {
  const row = await db.prepare("SELECT * FROM green_beans WHERE id = ?").bind(id).first();
  return row ? enrichGreenBean(row) : null;
}

export async function createGreenBean(
  db: D1Database,
  data: Record<string, any>
): Promise<GreenBeanRow> {
  const now = Date.now() / 1000;
  const country = String(data.bean_country || "").trim();
  const process = String(data.bean_process || "").trim();
  const farm = splitFarmTokens(data.bean_farm).join(" ");
  const initG = Math.max(0, Number(data.initial_weight_g ?? 990));
  const remG = Math.max(0, Number(data.remaining_weight_g ?? initG));
  const res = await db
    .prepare(
      `INSERT INTO green_beans (
        created_at, updated_at, bean_country, bean_process, bean_farm,
        initial_weight_g, remaining_weight_g, default_profile_id, purchase_date, notes, archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      now,
      now,
      country,
      process,
      farm,
      initG,
      remG,
      String(data.default_profile_id || "").trim(),
      String(data.purchase_date || "").trim(),
      String(data.notes || "").trim(),
      data.archived ? 1 : 0
    )
    .run();
  await addBeanTags(db, country, process, farm);
  const id = Number(res.meta?.last_row_id);
  return (await getGreenBean(db, id))!;
}

export async function updateGreenBean(
  db: D1Database,
  id: number,
  data: Record<string, any>
): Promise<GreenBeanRow | null> {
  const existing = await getGreenBean(db, id);
  if (!existing) return null;
  const country =
    data.bean_country !== undefined ? String(data.bean_country || "").trim() : existing.bean_country;
  const process =
    data.bean_process !== undefined ? String(data.bean_process || "").trim() : existing.bean_process;
  const farm =
    data.bean_farm !== undefined ? splitFarmTokens(data.bean_farm).join(" ") : existing.bean_farm;
  const initG =
    data.initial_weight_g !== undefined
      ? Math.max(0, Number(data.initial_weight_g))
      : existing.initial_weight_g;
  const remG =
    data.remaining_weight_g !== undefined
      ? Math.max(0, Number(data.remaining_weight_g))
      : existing.remaining_weight_g;
  const archived =
    data.archived !== undefined ? (data.archived ? 1 : 0) : existing.archived;
  await db
    .prepare(
      `UPDATE green_beans
       SET updated_at = ?, bean_country = ?, bean_process = ?, bean_farm = ?,
           initial_weight_g = ?, remaining_weight_g = ?,
           default_profile_id = ?, purchase_date = ?, notes = ?, archived = ?
       WHERE id = ?`
    )
    .bind(
      Date.now() / 1000,
      country,
      process,
      farm,
      initG,
      remG,
      data.default_profile_id !== undefined
        ? String(data.default_profile_id || "").trim()
        : existing.default_profile_id,
      data.purchase_date !== undefined
        ? String(data.purchase_date || "").trim()
        : existing.purchase_date,
      data.notes !== undefined ? String(data.notes || "").trim() : existing.notes,
      archived,
      id
    )
    .run();
  await addBeanTags(db, country, process, farm);
  return getGreenBean(db, id);
}

export async function adjustGreenBeanStock(
  db: D1Database,
  id: number,
  deltaG?: number | null,
  setRemainingG?: number | null
): Promise<GreenBeanRow | null> {
  const existing = await getGreenBean(db, id);
  if (!existing) return null;
  let newRem = existing.remaining_weight_g;
  if (setRemainingG !== undefined && setRemainingG !== null) {
    newRem = Math.max(0, Number(setRemainingG));
  } else if (deltaG !== undefined && deltaG !== null) {
    newRem = Math.max(0, existing.remaining_weight_g + Number(deltaG));
  }
  const newInit = Math.max(existing.initial_weight_g, newRem);
  const archived = newRem > 0 ? 0 : existing.archived;
  await db
    .prepare(
      "UPDATE green_beans SET updated_at = ?, initial_weight_g = ?, remaining_weight_g = ?, archived = ? WHERE id = ?"
    )
    .bind(Date.now() / 1000, newInit, Math.round(newRem * 10) / 10, archived, id)
    .run();
  return getGreenBean(db, id);
}

export async function deleteGreenBean(db: D1Database, id: number): Promise<boolean> {
  const res = await db.prepare("DELETE FROM green_beans WHERE id = ?").bind(id).run();
  return (res.meta?.changes || 0) > 0;
}

// ---- Roast Batches ----
export async function listBatches(db: D1Database): Promise<any[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM roast_batches
       ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                sort_order ASC, id ASC`
    )
    .all();
  return results || [];
}

export async function getBatch(db: D1Database, id: number): Promise<any | null> {
  return (await db.prepare("SELECT * FROM roast_batches WHERE id = ?").bind(id).first()) || null;
}

export async function createBatch(db: D1Database, data: Record<string, any>): Promise<any> {
  const country = String(data.bean_country || "").trim();
  const process = String(data.bean_process || "").trim();
  const farm = splitFarmTokens(data.bean_farm).join(" ");
  const maxRow = await db
    .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM roast_batches")
    .first<{ m: number }>();
  const nextOrder = Number(maxRow?.m || 0) + 10;
  const res = await db
    .prepare(
      `INSERT INTO roast_batches (
        created_at, sort_order, status,
        bean_country, bean_process, bean_farm,
        green_weight_g, profile_id, profile_name, roast_level,
        preheat_target, notes, green_bean_id
      ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      Date.now() / 1000,
      nextOrder,
      country,
      process,
      farm,
      Number(data.green_weight_g || 320),
      String(data.profile_id || "").trim(),
      String(data.profile_name || "").trim(),
      String(data.roast_level || "").trim(),
      Number(data.preheat_target || 188),
      String(data.notes || "").trim(),
      data.green_bean_id ?? null
    )
    .run();
  await addBeanTags(db, country, process, farm);
  return getBatch(db, Number(res.meta?.last_row_id));
}

export async function updateBatch(
  db: D1Database,
  id: number,
  data: Record<string, any>
): Promise<any | null> {
  const existing = await getBatch(db, id);
  if (!existing) return null;
  const country =
    data.bean_country !== undefined ? String(data.bean_country || "").trim() : existing.bean_country;
  const process =
    data.bean_process !== undefined ? String(data.bean_process || "").trim() : existing.bean_process;
  const farm =
    data.bean_farm !== undefined ? splitFarmTokens(data.bean_farm).join(" ") : existing.bean_farm;
  await db
    .prepare(
      `UPDATE roast_batches
       SET bean_country = ?, bean_process = ?, bean_farm = ?,
           green_weight_g = ?, profile_id = ?, profile_name = ?,
           roast_level = ?, preheat_target = ?, notes = ?,
           status = ?, roast_id = ?, green_bean_id = ?
       WHERE id = ?`
    )
    .bind(
      country,
      process,
      farm,
      data.green_weight_g !== undefined ? Number(data.green_weight_g) : existing.green_weight_g,
      data.profile_id !== undefined ? String(data.profile_id || "").trim() : existing.profile_id,
      data.profile_name !== undefined ? String(data.profile_name || "").trim() : existing.profile_name,
      data.roast_level !== undefined ? String(data.roast_level || "").trim() : existing.roast_level,
      data.preheat_target !== undefined ? Number(data.preheat_target) : existing.preheat_target,
      data.notes !== undefined ? String(data.notes || "").trim() : existing.notes,
      data.status !== undefined ? String(data.status) : existing.status,
      data.roast_id !== undefined ? data.roast_id : existing.roast_id,
      "green_bean_id" in data ? data.green_bean_id : existing.green_bean_id,
      id
    )
    .run();
  await addBeanTags(db, country, process, farm);
  return getBatch(db, id);
}

export async function setBatchStatus(
  db: D1Database,
  id: number,
  status: string,
  roastId?: number | null
): Promise<any | null> {
  if (status === "active") {
    await db
      .prepare("UPDATE roast_batches SET status = 'pending' WHERE status = 'active' AND id != ?")
      .bind(id)
      .run();
  }
  await db
    .prepare(
      "UPDATE roast_batches SET status = ?, roast_id = COALESCE(?, roast_id) WHERE id = ?"
    )
    .bind(status, roastId ?? null, id)
    .run();
  return getBatch(db, id);
}

export async function moveBatch(
  db: D1Database,
  id: number,
  direction: "up" | "down"
): Promise<boolean> {
  const pending = (await listBatches(db)).filter((b) => b.status === "pending");
  const idx = pending.findIndex((b) => b.id === id);
  if (idx < 0) return false;
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= pending.length) return false;
  const a = pending[idx];
  const b = pending[swapIdx];
  await db.batch([
    db.prepare("UPDATE roast_batches SET sort_order = ? WHERE id = ?").bind(b.sort_order, a.id),
    db.prepare("UPDATE roast_batches SET sort_order = ? WHERE id = ?").bind(a.sort_order, b.id),
  ]);
  return true;
}

export async function deleteBatch(db: D1Database, id: number): Promise<boolean> {
  const res = await db.prepare("DELETE FROM roast_batches WHERE id = ?").bind(id).run();
  return (res.meta?.changes || 0) > 0;
}

export async function clearDoneBatches(db: D1Database): Promise<number> {
  const res = await db.prepare("DELETE FROM roast_batches WHERE status = 'done'").run();
  return Number(res.meta?.changes || 0);
}

// ---- Roasts History ----
export async function saveRoast(
  db: D1Database,
  data: Record<string, any>
): Promise<{ id: number; created: boolean }> {
  const clientReqId = data.client_request_id ? String(data.client_request_id).trim() : null;
  if (clientReqId) {
    const existing = await db
      .prepare("SELECT id FROM roasts WHERE client_request_id = ?")
      .bind(clientReqId)
      .first<{ id: number }>();
    if (existing) {
      return { id: Number(existing.id), created: false };
    }
  }

  const country = String(data.bean_country || "").trim();
  const process = String(data.bean_process || "").trim();
  const farm = splitFarmTokens(data.bean_farm).join(" ");
  const beanName = composeBeanName(country, process, farm, String(data.bean_name || ""));
  const title = String(data.title || "").trim() || beanName || "未命名烘焙紀錄";

  const res = await db
    .prepare(
      `INSERT INTO roasts (
        created_at, title, bean_name, bean_country, bean_process, bean_farm,
        roast_level, mode, profile_id,
        green_weight_g, roasted_weight_g, duration_sec,
        charge_temp, drop_temp, dtr_pct, notes,
        events_json, samples_json, green_bean_id, client_request_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      Number(data.created_at || Date.now() / 1000),
      title,
      beanName,
      country,
      process,
      farm,
      String(data.roast_level || ""),
      String(data.mode || "hardware"),
      String(data.profile_id || ""),
      Number(data.green_weight_g || 0),
      Number(data.roasted_weight_g || 0),
      Math.round(Number(data.duration_sec || 0)),
      Number(data.charge_temp || 0),
      Number(data.drop_temp || 0),
      Number(data.dtr_pct || 0),
      String(data.notes || ""),
      JSON.stringify(data.events || {}),
      JSON.stringify(data.samples || []),
      data.green_bean_id ?? null,
      clientReqId
    )
    .run();

  await addBeanTags(db, country, process, farm);
  return { id: Number(res.meta?.last_row_id), created: true };
}

export async function listRoasts(db: D1Database, limit = 120): Promise<any[]> {
  const { results } = await db
    .prepare(
      `SELECT id, created_at, title, bean_name, bean_country, bean_process, bean_farm,
              roast_level, mode, profile_id, green_weight_g, roasted_weight_g, duration_sec,
              charge_temp, drop_temp, dtr_pct, notes, events_json, green_bean_id
       FROM roasts
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .bind(limit)
    .all();
  return (results || []).map((r: any) => {
    const out = { ...r };
    try {
      out.events = JSON.parse(r.events_json || "{}");
    } catch {
      out.events = {};
    }
    delete out.events_json;
    return out;
  });
}

export async function getRoast(db: D1Database, id: number): Promise<any | null> {
  const row: any = await db.prepare("SELECT * FROM roasts WHERE id = ?").bind(id).first();
  if (!row) return null;
  const out = { ...row };
  try {
    out.events = JSON.parse(row.events_json || "{}");
  } catch {
    out.events = {};
  }
  try {
    out.samples = JSON.parse(row.samples_json || "[]");
  } catch {
    out.samples = [];
  }
  delete out.events_json;
  delete out.samples_json;
  return out;
}

export async function updateRoastMeta(
  db: D1Database,
  id: number,
  meta: Record<string, any>
): Promise<boolean> {
  const existing = await getRoast(db, id);
  if (!existing) return false;
  const country =
    meta.bean_country !== undefined ? String(meta.bean_country || "").trim() : existing.bean_country || "";
  const process =
    meta.bean_process !== undefined ? String(meta.bean_process || "").trim() : existing.bean_process || "";
  const farm =
    meta.bean_farm !== undefined ? splitFarmTokens(meta.bean_farm).join(" ") : existing.bean_farm || "";
  const hasBeanField = ["bean_country", "bean_process", "bean_farm"].some((k) => k in meta);
  const beanName = hasBeanField
    ? composeBeanName(country, process, farm, meta.bean_name || existing.bean_name || "")
    : meta.bean_name !== undefined
      ? String(meta.bean_name)
      : existing.bean_name || "";

  const res = await db
    .prepare(
      `UPDATE roasts
       SET title = ?, bean_name = ?, bean_country = ?, bean_process = ?, bean_farm = ?,
           roast_level = ?, green_weight_g = ?, roasted_weight_g = ?, notes = ?
       WHERE id = ?`
    )
    .bind(
      meta.title !== undefined ? String(meta.title) : existing.title,
      beanName,
      country,
      process,
      farm,
      meta.roast_level !== undefined ? String(meta.roast_level) : existing.roast_level,
      meta.green_weight_g !== undefined ? Number(meta.green_weight_g) : existing.green_weight_g,
      meta.roasted_weight_g !== undefined ? Number(meta.roasted_weight_g) : existing.roasted_weight_g,
      meta.notes !== undefined ? String(meta.notes) : existing.notes,
      id
    )
    .run();
  const ok = (res.meta?.changes || 0) > 0;
  if (ok) await addBeanTags(db, country, process, farm);
  return ok;
}

export async function deleteRoast(db: D1Database, id: number): Promise<boolean> {
  const res = await db.prepare("DELETE FROM roasts WHERE id = ?").bind(id).run();
  return (res.meta?.changes || 0) > 0;
}

export async function exportArtisanAlog(db: D1Database, id: number): Promise<string | null> {
  const roast = await getRoast(db, id);
  if (!roast) return null;
  const samples: RoastSample[] = roast.samples || [];
  const events: Record<string, RoastEvent> = roast.events || {};
  const timex = samples.map((s) => Number(s.t));
  const temp1 = samples.map((s) => Number(s.et ?? s.bt));
  const temp2 = samples.map((s) => Number(s.bt));

  const findIdx = (key: string): number => {
    const ev = events[key];
    if (!ev || !timex.length) return 0;
    let best = 0;
    let bestDiff = 1e9;
    for (let i = 0; i < timex.length; i++) {
      const d = Math.abs(timex[i] - ev.t);
      if (d < bestDiff) {
        bestDiff = d;
        best = i;
      }
    }
    return best;
  };

  const dt = new Date((roast.created_at || Date.now() / 1000) * 1000);
  const alog = {
    version: "2.10.0",
    mode: "C",
    roastertype: "Skywalker V1 (Black Knight · TC4 Controller Cloud)",
    title: roast.title,
    beans: roast.bean_name,
    weight: [roast.green_weight_g, roast.roasted_weight_g, "g"],
    roastingnotes: roast.notes,
    roastdate: dt.toDateString(),
    roastisodate: dt.toISOString().slice(0, 10),
    roasttime: dt.toTimeString().slice(0, 8),
    roastepoch: Math.round(roast.created_at || Date.now() / 1000),
    timex,
    temp1,
    temp2,
    timeindex: [
      findIdx("CHARGE"),
      findIdx("DRY_END"),
      findIdx("FC_START"),
      findIdx("FC_END"),
      findIdx("SC_START"),
      0,
      findIdx("DROP"),
      0,
    ],
    computed: {
      totaltime: roast.duration_sec,
      DROP_BT: roast.drop_temp,
      CHARGE_BT: roast.charge_temp,
      finishphasetime: Math.round(((roast.dtr_pct || 0) / 100) * (roast.duration_sec || 0)),
    },
  };
  return JSON.stringify(alog);
}
