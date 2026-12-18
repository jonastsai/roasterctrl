from __future__ import annotations

import json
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
    "哥倫比亞",
    "巴西",
    "印尼",
    "宏都拉斯",
    "薩爾瓦多",
    "尼加拉瓜",
    "秘魯",
    "墨西哥",
    "坦尚尼亞",
    "盧安達",
    "蒲隆地",
    "烏干達",
    "葉門",
    "巴布亞紐幾內亞",
    "印度",
    "台灣",
    "中國雲南",
]

DEFAULT_PROCESSES: List[str] = [
    "水洗",
    "雙重水洗",
    "日曬",
    "蜜處理",
    "黃蜜",
    "紅蜜",
    "黑蜜",
    "白蜜",
    "厭氧水洗",
    "厭氧日曬",
    "厭氧蜜處理",
    "酒桶發酵",
    "濕刨法",
    "二氧化碳浸漬",
    "去果皮日曬",
    "特殊發酵",
]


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

    def get_bean_suggestions(self) -> Dict[str, List[str]]:
        countries = list(DEFAULT_COUNTRIES)
        processes = list(DEFAULT_PROCESSES)
        farms: List[str] = []

        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT bean_country, bean_process, bean_farm
                FROM roasts
                ORDER BY created_at DESC
                """
            ).fetchall()

            seen_c = set(countries)
            seen_p = set(processes)
            seen_f: set[str] = set()

            for r in rows:
                c = (r["bean_country"] or "").strip()
                p = (r["bean_process"] or "").strip()
                f = (r["bean_farm"] or "").strip()
                if c and c not in seen_c:
                    countries.append(c)
                    seen_c.add(c)
                if p and p not in seen_p:
                    processes.append(p)
                    seen_p.add(p)
                if f and f not in seen_f:
                    farms.append(f)
                    seen_f.add(f)

        return {
            "countries": countries,
            "processes": processes,
            "farms": farms,
        }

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
            return int(cur.lastrowid)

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
            return cur.rowcount > 0

    def delete_roast(self, roast_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM roasts WHERE id = ?", (roast_id,))
            return cur.rowcount > 0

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
