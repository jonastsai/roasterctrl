from __future__ import annotations

import json
import re
import sqlite3
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

DEFAULT_COUNTRIES: List[str] = [
    "肯亞",
    "衣索比亞",
    "哥斯大黎加",
    "巴拿馬",
    "瓜地馬拉",
    "薩爾瓦多",
]

DEFAULT_PROCESSES: List[str] = [
    "水洗",
    "日曬",
    "蜜處理",
]

DEFAULT_FARM_TAGS: List[str] = [
    "AA",
    "AB",
    "PB",
    "SHB",
    "耶加雪菲",
    "古吉",
    "藝伎",
    "安提瓜",
    "塔拉珠",
]


def split_farm_tokens(raw: str) -> List[str]:
    return [tok.strip() for tok in re.split(r"[\s,，、·]+", raw or "") if tok.strip()]


def compose_bean_name(country: str, process: str, farm: str, fallback: str = "") -> str:
    parts = [p.strip() for p in (country, process, farm) if p and p.strip()]
    if parts:
        return " · ".join(parts)
    return (fallback or "").strip()


class RoastStorage:
    """SQLite persistence for completed roast logs & Artisan-compatible export."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS roasts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at REAL NOT NULL,
                    title TEXT NOT NULL,
                    bean_name TEXT DEFAULT '',
                    bean_country TEXT DEFAULT '',
                    bean_process TEXT DEFAULT '',
                    bean_farm TEXT DEFAULT '',
                    roast_level TEXT DEFAULT '',
                    mode TEXT DEFAULT 'simulator',
                    profile_id TEXT DEFAULT '',
                    green_weight_g REAL DEFAULT 350,
                    roasted_weight_g REAL DEFAULT 0,
                    duration_sec INTEGER DEFAULT 0,
                    charge_temp REAL DEFAULT 0,
                    drop_temp REAL DEFAULT 0,
                    dtr_pct REAL DEFAULT 0,
                    notes TEXT DEFAULT '',
                    events_json TEXT NOT NULL,
                    samples_json TEXT NOT NULL
                )
                """
            )
            # Safe schema migration for existing databases
            existing_cols = {
                row["name"] for row in conn.execute("PRAGMA table_info(roasts)").fetchall()
            }
            for col in ("bean_country", "bean_process", "bean_farm"):
                if col not in existing_cols:
                    conn.execute(f"ALTER TABLE roasts ADD COLUMN {col} TEXT DEFAULT ''")

            # Dedicated manageable tag table (so users can cleanly add & delete tags)
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS bean_tags (
                    kind TEXT NOT NULL,
                    value TEXT NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (kind, value)
                )
                """
            )
            # Planned roast batch queue table (for preparing multiple roasts ahead of time)
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS roast_batches (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at REAL NOT NULL,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'pending',
                    bean_country TEXT DEFAULT '',
                    bean_process TEXT DEFAULT '',
                    bean_farm TEXT DEFAULT '',
                    green_weight_g REAL DEFAULT 350,
                    profile_id TEXT DEFAULT '',
                    profile_name TEXT DEFAULT '',
                    roast_level TEXT DEFAULT '',
                    preheat_target REAL DEFAULT 200,
                    notes TEXT DEFAULT '',
                    roast_id INTEGER DEFAULT NULL
                )
                """
            )
            # App flags table for one-time migrations/seeding (so deleted tags never resurrect)
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS app_flags (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            # Seed initial default tags once if table is empty
            cnt = conn.execute("SELECT COUNT(*) AS c FROM bean_tags").fetchone()["c"]
            now = time.time()
            if cnt == 0:
                for idx, val in enumerate(DEFAULT_COUNTRIES):
                    conn.execute(
                        "INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)",
                        ("countries", val, now - idx),
                    )
                for idx, val in enumerate(DEFAULT_PROCESSES):
                    conn.execute(
                        "INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)",
                        ("processes", val, now - idx),
                    )
                # Import any existing farms/custom values already saved in roasts
                rows = conn.execute(
                    "SELECT bean_country, bean_process, bean_farm, created_at FROM roasts ORDER BY created_at DESC"
                ).fetchall()
                for r in rows:
                    ts = float(r["created_at"] or now)
                    for kind, col in (("countries", "bean_country"), ("processes", "bean_process")):
                        v = (r[col] or "").strip()
                        if v:
                            conn.execute(
                                "INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)",
                                (kind, v, ts),
                            )
                    for tok in split_farm_tokens(r["bean_farm"] or ""):
                        conn.execute(
                            "INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)",
                            ("farms", tok, ts),
                        )

            # One-time seed of common grade/region farm tags (AA, AB, PB, 耶加雪菲...)
            seeded = conn.execute(
                "SELECT 1 FROM app_flags WHERE key = 'farm_presets_v1'"
            ).fetchone()
            if not seeded:
                for idx, val in enumerate(DEFAULT_FARM_TAGS):
                    conn.execute(
                        "INSERT OR IGNORE INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)",
                        ("farms", val, now - 1000 - idx),
                    )
                conn.execute(
                    "INSERT INTO app_flags (key, value) VALUES ('farm_presets_v1', '1')"
                )

            # One-time cleanup: split any previously saved multi-word farm tags (e.g. "藝妓 卡麥祈")
            # on whitespace into individual selectable tags
            split_done = conn.execute(
                "SELECT 1 FROM app_flags WHERE key = 'split_farm_spaces_v1'"
            ).fetchone()
            if not split_done:
                farm_rows = conn.execute(
                    "SELECT value, updated_at FROM bean_tags WHERE kind = 'farms'"
                ).fetchall()
                for row in farm_rows:
                    val = row["value"] or ""
                    toks = split_farm_tokens(val)
                    if len(toks) > 1:
                        conn.execute(
                            "DELETE FROM bean_tags WHERE kind = 'farms' AND value = ?",
                            (val,),
                        )
                        ts = float(row["updated_at"] or now)
                        for idx, tok in enumerate(toks):
                            conn.execute(
                                """
                                INSERT INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)
                                ON CONFLICT(kind, value) DO UPDATE SET updated_at = MAX(updated_at, excluded.updated_at)
                                """,
                                ("farms", tok, ts + idx * 0.001),
                            )
                conn.execute(
                    "INSERT INTO app_flags (key, value) VALUES ('split_farm_spaces_v1', '1')"
                )

    def add_bean_tags(self, country: str = "", process: str = "", farm: str = "") -> None:
        now = time.time()
        with self._connect() as conn:
            for kind, raw in (("countries", country), ("processes", process)):
                val = (raw or "").strip()
                if val:
                    conn.execute(
                        """
                        INSERT INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)
                        ON CONFLICT(kind, value) DO UPDATE SET updated_at = excluded.updated_at
                        """,
                        (kind, val, now),
                    )
            for idx, tok in enumerate(split_farm_tokens(farm)):
                conn.execute(
                    """
                    INSERT INTO bean_tags (kind, value, updated_at) VALUES (?, ?, ?)
                    ON CONFLICT(kind, value) DO UPDATE SET updated_at = excluded.updated_at
                    """,
                    ("farms", tok, now + idx * 0.001),
                )

    def delete_bean_tag(self, kind: str, value: str) -> bool:
        if kind not in ("countries", "processes", "farms"):
            return False
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM bean_tags WHERE kind = ? AND value = ?",
                (kind, value.strip()),
            )
            return cur.rowcount > 0

    def get_bean_suggestions(self) -> Dict[str, List[str]]:
        out: Dict[str, List[str]] = {"countries": [], "processes": [], "farms": []}
        with self._connect() as conn:
            for kind in ("countries", "processes", "farms"):
                rows = conn.execute(
                    "SELECT value FROM bean_tags WHERE kind = ? ORDER BY updated_at DESC",
                    (kind,),
                ).fetchall()
                out[kind] = [r["value"] for r in rows]
        return out

    def save_roast(self, data: Dict[str, Any]) -> int:
        country = (data.get("bean_country") or "").strip()
        process = (data.get("bean_process") or "").strip()
        farm = (data.get("bean_farm") or "").strip()
        bean_name = compose_bean_name(country, process, farm, fallback=data.get("bean_name", ""))
        title = (data.get("title") or "").strip() or bean_name or "未命名烘焙紀錄"

        with self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO roasts (
                    created_at, title, bean_name, bean_country, bean_process, bean_farm,
                    roast_level, mode, profile_id,
                    green_weight_g, roasted_weight_g, duration_sec,
                    charge_temp, drop_temp, dtr_pct, notes,
                    events_json, samples_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    data.get("created_at", time.time()),
                    title,
                    bean_name,
                    country,
                    process,
                    farm,
                    data.get("roast_level", ""),
                    data.get("mode", "simulator"),
                    data.get("profile_id", ""),
                    float(data.get("green_weight_g", 350) or 0),
                    float(data.get("roasted_weight_g", 0) or 0),
                    int(data.get("duration_sec", 0)),
                    float(data.get("charge_temp", 0) or 0),
                    float(data.get("drop_temp", 0) or 0),
                    float(data.get("dtr_pct", 0) or 0),
                    data.get("notes", ""),
                    json.dumps(data.get("events", {}), ensure_ascii=False),
                    json.dumps(data.get("samples", []), ensure_ascii=False),
                ),
            )
            rid = int(cur.lastrowid)
        self.add_bean_tags(country, process, farm)
        return rid

    def list_roasts(self, limit: int = 80) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, created_at, title, bean_name, bean_country, bean_process, bean_farm,
                       roast_level, mode, profile_id,
                       green_weight_g, roasted_weight_g, duration_sec,
                       charge_temp, drop_temp, dtr_pct, notes, events_json
                FROM roasts
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["events"] = json.loads(d.pop("events_json") or "{}")
                out.append(d)
            return out

    def get_roast(self, roast_id: int) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM roasts WHERE id = ?", (roast_id,)).fetchone()
            if not row:
                return None
            d = dict(row)
            d["events"] = json.loads(d.pop("events_json") or "{}")
            d["samples"] = json.loads(d.pop("samples_json") or "[]")
            return d

    def update_roast_meta(self, roast_id: int, meta: Dict[str, Any]) -> bool:
        existing = self.get_roast(roast_id)
        if not existing:
            return False

        country = meta["bean_country"].strip() if meta.get("bean_country") is not None else (existing.get("bean_country") or "")
        process = meta["bean_process"].strip() if meta.get("bean_process") is not None else (existing.get("bean_process") or "")
        farm = meta["bean_farm"].strip() if meta.get("bean_farm") is not None else (existing.get("bean_farm") or "")

        if any(k in meta for k in ("bean_country", "bean_process", "bean_farm")):
            bean_name = compose_bean_name(country, process, farm, fallback=meta.get("bean_name") or existing.get("bean_name", ""))
        else:
            bean_name = meta.get("bean_name") if meta.get("bean_name") is not None else existing.get("bean_name", "")

        with self._connect() as conn:
            cur = conn.execute(
                """
                UPDATE roasts
                SET title = COALESCE(?, title),
                    bean_name = ?,
                    bean_country = ?,
                    bean_process = ?,
                    bean_farm = ?,
                    roast_level = COALESCE(?, roast_level),
                    green_weight_g = COALESCE(?, green_weight_g),
                    roasted_weight_g = COALESCE(?, roasted_weight_g),
                    notes = COALESCE(?, notes)
                WHERE id = ?
                """,
                (
                    meta.get("title"),
                    bean_name,
                    country,
                    process,
                    farm,
                    meta.get("roast_level"),
                    meta.get("green_weight_g"),
                    meta.get("roasted_weight_g"),
                    meta.get("notes"),
                    roast_id,
                ),
            )
            ok = cur.rowcount > 0
        if ok:
            self.add_bean_tags(country, process, farm)
        return ok

    def delete_roast(self, roast_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM roasts WHERE id = ?", (roast_id,))
            return cur.rowcount > 0

    # ---- Roast Batch Queue CRUD ----
    def list_batches(self) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM roast_batches
                ORDER BY
                    CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                    sort_order ASC,
                    id ASC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    def get_batch(self, batch_id: int) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM roast_batches WHERE id = ?", (batch_id,)).fetchone()
            return dict(row) if row else None

    def create_batch(self, data: Dict[str, Any]) -> Dict[str, Any]:
        country = (data.get("bean_country") or "").strip()
        process = (data.get("bean_process") or "").strip()
        farm = (data.get("bean_farm") or "").strip()
        with self._connect() as conn:
            max_order = conn.execute(
                "SELECT COALESCE(MAX(sort_order), 0) AS m FROM roast_batches"
            ).fetchone()["m"]
            cur = conn.execute(
                """
                INSERT INTO roast_batches (
                    created_at, sort_order, status,
                    bean_country, bean_process, bean_farm,
                    green_weight_g, profile_id, profile_name, roast_level,
                    preheat_target, notes
                ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    time.time(),
                    int(max_order) + 10,
                    country,
                    process,
                    farm,
                    float(data.get("green_weight_g", 350) or 350),
                    (data.get("profile_id") or "").strip(),
                    (data.get("profile_name") or "").strip(),
                    (data.get("roast_level") or "").strip(),
                    float(data.get("preheat_target", 200) or 200),
                    (data.get("notes") or "").strip(),
                ),
            )
            bid = int(cur.lastrowid)
        self.add_bean_tags(country, process, farm)
        return self.get_batch(bid)  # type: ignore[return-value]

    def update_batch(self, batch_id: int, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        existing = self.get_batch(batch_id)
        if not existing:
            return None
        country = data["bean_country"].strip() if data.get("bean_country") is not None else existing["bean_country"]
        process = data["bean_process"].strip() if data.get("bean_process") is not None else existing["bean_process"]
        farm = data["bean_farm"].strip() if data.get("bean_farm") is not None else existing["bean_farm"]
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE roast_batches
                SET bean_country = ?,
                    bean_process = ?,
                    bean_farm = ?,
                    green_weight_g = COALESCE(?, green_weight_g),
                    profile_id = COALESCE(?, profile_id),
                    profile_name = COALESCE(?, profile_name),
                    roast_level = COALESCE(?, roast_level),
                    preheat_target = COALESCE(?, preheat_target),
                    notes = COALESCE(?, notes),
                    status = COALESCE(?, status),
                    roast_id = COALESCE(?, roast_id)
                WHERE id = ?
                """,
                (
                    country,
                    process,
                    farm,
                    data.get("green_weight_g"),
                    data.get("profile_id"),
                    data.get("profile_name"),
                    data.get("roast_level"),
                    data.get("preheat_target"),
                    data.get("notes"),
                    data.get("status"),
                    data.get("roast_id"),
                    batch_id,
                ),
            )
        self.add_bean_tags(country, process, farm)
        return self.get_batch(batch_id)

    def set_batch_status(
        self, batch_id: int, status: str, roast_id: Optional[int] = None
    ) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            if status == "active":
                conn.execute(
                    "UPDATE roast_batches SET status = 'pending' WHERE status = 'active' AND id != ?",
                    (batch_id,),
                )
            conn.execute(
                """
                UPDATE roast_batches
                SET status = ?, roast_id = COALESCE(?, roast_id)
                WHERE id = ?
                """,
                (status, roast_id, batch_id),
            )
        return self.get_batch(batch_id)

    def move_batch(self, batch_id: int, direction: str) -> bool:
        pending = [b for b in self.list_batches() if b["status"] == "pending"]
        idx = next((i for i, b in enumerate(pending) if b["id"] == batch_id), -1)
        if idx < 0:
            return False
        swap_idx = idx - 1 if direction == "up" else idx + 1
        if swap_idx < 0 or swap_idx >= len(pending):
            return False
        a, b = pending[idx], pending[swap_idx]
        with self._connect() as conn:
            conn.execute("UPDATE roast_batches SET sort_order = ? WHERE id = ?", (b["sort_order"], a["id"]))
            conn.execute("UPDATE roast_batches SET sort_order = ? WHERE id = ?", (a["sort_order"], b["id"]))
        return True

    def delete_batch(self, batch_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM roast_batches WHERE id = ?", (batch_id,))
            return cur.rowcount > 0

    def clear_done_batches(self) -> int:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM roast_batches WHERE status = 'done'")
            return cur.rowcount

    def export_artisan_alog(self, roast_id: int) -> Optional[str]:
        """Export roast as a simplified Artisan-compatible .alog dictionary format."""
        roast = self.get_roast(roast_id)
        if not roast:
            return None
        samples = roast["samples"]
        events = roast["events"]
        timex = [float(s["t"]) for s in samples]
        temp1 = [float(s.get("et", s["bt"])) for s in samples]
        temp2 = [float(s["bt"]) for s in samples]

        def find_idx(ev_key: str) -> int:
            ev = events.get(ev_key)
            if not ev:
                return 0
            target_t = ev["t"]
            best = 0
            best_diff = 1e9
            for idx, tv in enumerate(timex):
                diff = abs(tv - target_t)
                if diff < best_diff:
                    best_diff = diff
                    best = idx
            return best

        timeindex = [
            find_idx("CHARGE") if "CHARGE" in events else -1,
            find_idx("DRY_END"),
            find_idx("FC_START"),
            find_idx("FC_END"),
            find_idx("SC_START"),
            0,
            find_idx("DROP"),
            0,
        ]

        alog = {
            "recording_version": "3.0.0",
            "title": roast["title"],
            "beans": roast["bean_name"],
            "weight": [roast["green_weight_g"], roast["roasted_weight_g"], "g"],
            "mode": "C",
            "roastingnotes": roast["notes"],
            "timex": timex,
            "temp1": temp1,
            "temp2": temp2,
            "timeindex": timeindex,
            "roastertype": "Skywalker V1 (黑武士)",
        }
        return repr(alog)
