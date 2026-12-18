from __future__ import annotations

import asyncio
import json
import time
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from fastapi import WebSocket

from .drivers.base import BaseRoasterDriver, RoasterTelemetry
from .drivers.simulator import SimulatorRoasterDriver
from .drivers.skycommand import SkyCommandHardwareDriver
from .profiles import get_profile_by_id
from .storage import RoastStorage, compose_bean_name


class RoastSessionManager:
    """
    Central coordinator running on the RPI.
    - Defaults to REAL HARDWARE mode (/dev/ttyUSB0, Module B SkyCommand), with Simulator toggle.
    - Runs 1Hz telemetry polling, RoR (15s linear regression), automatic TP detection, DTR & phases.
    - Supports automatic Preheat Target Hold (stops heating & holds steady at target charge temp).
    - Supports optional Auto-Schedule mode to automatically apply preset curve heat/vent stages.
    """

    def __init__(
        self,
        storage: RoastStorage,
        serial_port: str = "/dev/ttyUSB0",
        default_mode: str = "hardware",
    ) -> None:
        self.storage = storage
        self.serial_port = serial_port

        self._sim_driver = SimulatorRoasterDriver()
        self._hw_driver = SkyCommandHardwareDriver(port=serial_port)

        if default_mode == "simulator":
            self.driver: BaseRoasterDriver = self._sim_driver
            self.driver.connect()
        else:
            self.driver = self._hw_driver
            try:
                self.driver.connect()
            except Exception:
                # Stay in hardware mode with connected=False so user sees exact error
                pass

        self.telemetry: RoasterTelemetry = self.driver.read()
        self.clients: Set[WebSocket] = set()
        self._loop_task: Optional[asyncio.Task] = None

        # Roast session state
        self.phase: str = "IDLE"  # IDLE | PREHEAT | ROASTING | COOLING | FINISHED
        self.elapsed_sec: float = 0.0
        self.samples: List[Dict[str, Any]] = []
        self.events: Dict[str, Dict[str, Any]] = {}

        # Preheat thermostat, Full Cooldown & Auto-Schedule state
        self.preheat_target: float = 200.0
        self.preheat_ready: bool = False
        self.cooldown_target: float = 60.0
        self.auto_schedule: bool = True
        self._last_applied_stage_idx: int = -1
        self._last_preheat_ctrl: tuple[int, int] = (-1, -1)
        self._last_preheat_adj_wall: float = 0.0
        self._preheat_integral: float = 0.0

        # Optional ntfy.sh mobile push notification topic (persisted next to DB)
        self._prefs_path: Path = storage.db_path.parent / "prefs.json"
        self.ntfy_topic: str = self._load_prefs().get("ntfy_topic", "")
        self._notified_preheat: bool = False
        self._notified_near_fc: bool = False
        self._notified_near_drop: bool = False
        self._auto_cooled_198: bool = False

        # Live metadata for current batch
        self.active_batch_id: Optional[int] = None
        self.last_saved_roast_id: Optional[int] = None
        self._deducted_inventory: bool = False
        self.batch_meta: Dict[str, Any] = {
            "title": "",
            "green_bean_id": None,
            "bean_country": "肯亞",
            "bean_process": "水洗",
            "bean_farm": "AA / AB (SL28, SL34)",
            "bean_name": "肯亞 · 水洗 · AA / AB (SL28, SL34)",
            "roast_level": "中焙",
            "green_weight_g": 320,
            "roasted_weight_g": 0,
            "notes": "",
        }

        # Active Ghost Reference Curve (preset profile or past roast)
        self.ghost: Optional[Dict[str, Any]] = None
        self.load_preset_ghost("kenya-aa-shb-medium")

        # Internal RoR & TP tracking
        self._bt_window: List[tuple[float, float]] = []
        self._current_ror: float = 0.0
        self._tp_min_bt: Optional[float] = None
        self._tp_min_t: Optional[float] = None
        self._tp_locked: bool = False
        self._last_tick_wall: float = time.monotonic()
        self._last_recorded_sec: int = -1

    async def start(self) -> None:
        if self._loop_task is None:
            self._last_tick_wall = time.monotonic()
            self._loop_task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        if self._loop_task:
            self._loop_task.cancel()
            try:
                await self._loop_task
            except asyncio.CancelledError:
                pass
            self._loop_task = None
        self.driver.disconnect()

    def switch_mode(self, mode: str, port: Optional[str] = None) -> Dict[str, Any]:
        if mode not in ("simulator", "hardware"):
            raise ValueError("模式必須為 simulator 或 hardware")
        if mode == self.driver.mode and (port is None or port == self.serial_port) and self.telemetry.connected:
            return self.get_snapshot()

        # Safely power off current driver before switching
        try:
            self.driver.power_off()
            self.driver.disconnect()
        except Exception:
            pass

        self.reset_roast()

        if mode == "hardware":
            if port:
                self.serial_port = port
                self._hw_driver = SkyCommandHardwareDriver(port=port)
            self.driver = self._hw_driver
            try:
                self._hw_driver.connect()
            except Exception as exc:
                self.telemetry = self.driver.read()
                raise RuntimeError(f"無法連線實體烘豆機 ({self.serial_port}): {exc}") from exc
        else:
            self.driver = self._sim_driver
            self.driver.connect()

        self.telemetry = self.driver.read()
        return self.get_snapshot()

    def reconnect_hardware(self) -> Dict[str, Any]:
        if self.driver.mode != "hardware":
            return self.switch_mode("hardware", self.serial_port)
        try:
            self._hw_driver.disconnect()
        except Exception:
            pass
        self._hw_driver.connect()
        self.telemetry = self._hw_driver.read()
        return self.get_snapshot()

    def load_preset_ghost(self, profile_id: str) -> Optional[Dict[str, Any]]:
        profile = get_profile_by_id(profile_id)
        if not profile:
            return None
        self.ghost = {
            "source": "preset",
            "id": profile["id"],
            "name": profile["name"],
            "subtitle": profile["subtitle"],
            "roast_level_label": profile["roast_level_label"],
            "charge_temp": profile["charge_temp"],
            "fc_start_target": profile.get("fc_start_target"),
            "drop_temp": profile["drop_temp"],
            "dtr_target": profile["dtr_target"],
            "stages": profile["stages"],
            "curve": profile["curve"],
        }
        self.preheat_target = float(profile["charge_temp"])
        country = profile.get("origin", "").split("(")[0].strip()
        raw_proc = profile.get("process", "").split("(")[0].strip()
        if "蜜" in raw_proc:
            process = "蜜處理"
        elif "日曬" in raw_proc:
            process = "日曬"
        elif "水洗" in raw_proc:
            process = "水洗"
        else:
            process = raw_proc
        farm = profile.get("bean_type", "").strip()
        if country and farm.startswith(country):
            farm = farm[len(country):].strip()
        self.batch_meta["green_bean_id"] = None
        self.batch_meta["bean_country"] = country
        self.batch_meta["bean_process"] = process
        self.batch_meta["bean_farm"] = farm
        self.batch_meta["bean_name"] = compose_bean_name(country, process, farm, fallback=profile["bean_type"])
        self.batch_meta["roast_level"] = profile["roast_level_label"]
        self.batch_meta["green_weight_g"] = profile["batch_size_g"]
        self._last_applied_stage_idx = -1
        return self.ghost

    def select_green_bean(self, bean_id: int, apply_profile: bool = True) -> Dict[str, Any]:
        bean = self.storage.get_green_bean(bean_id)
        if not bean:
            raise ValueError("找不到指定的生豆庫存")
        if apply_profile and bean.get("default_profile_id") and self.phase != "ROASTING":
            self.load_preset_ghost(bean["default_profile_id"])
            self.auto_schedule = True
        self.batch_meta["green_bean_id"] = bean["id"]
        self.batch_meta["bean_country"] = bean["bean_country"]
        self.batch_meta["bean_process"] = bean["bean_process"]
        self.batch_meta["bean_farm"] = bean["bean_farm"]
        self.batch_meta["bean_name"] = bean["bean_name"]
        # If remaining stock is less than current batch weight (and > 50g), gently adjust batch weight to remaining stock
        rem = float(bean.get("remaining_weight_g") or 0)
        cur_w = float(self.batch_meta.get("green_weight_g") or 320)
        if 50.0 <= rem < cur_w:
            self.batch_meta["green_weight_g"] = round(rem, 0)
        return self.get_snapshot(include_samples=False)

    def load_history_ghost(self, roast_id: int) -> Optional[Dict[str, Any]]:
        roast = self.storage.get_roast(roast_id)
        if not roast:
            return None
        curve = [
            {
                "t": s["t"],
                "bt": s["bt"],
                "ror": s.get("ror", 0.0),
                "heat": s.get("heat", 0),
                "vent": s.get("vent", 0),
            }
            for s in roast["samples"]
        ]
        self.ghost = {
            "source": "history",
            "id": f"history-{roast_id}",
            "name": f"[歷史紀錄] {roast['title']}",
            "subtitle": f"{roast['bean_name']} · {roast['roast_level']}",
            "roast_level_label": roast["roast_level"] or "自訂",
            "charge_temp": roast["charge_temp"],
            "drop_temp": roast["drop_temp"],
            "dtr_target": f"{roast['dtr_pct']:.1f}%",
            "stages": [],
            "curve": curve,
        }
        if roast["charge_temp"] >= 100:
            self.preheat_target = float(roast["charge_temp"])
        self._last_applied_stage_idx = -1
        return self.ghost

    def load_batch(self, batch_id: int, start_preheat: bool = False) -> Dict[str, Any]:
        batch = self.storage.get_batch(batch_id)
        if not batch:
            raise ValueError("找不到指定的烘豆批次")
        if self.phase == "ROASTING":
            raise RuntimeError("目前正在烘焙中，請先完成下豆或重置再載入下一鍋批次")

        self.reset_roast()
        if batch.get("profile_id"):
            self.load_preset_ghost(batch["profile_id"])
            self.auto_schedule = True

        country = (batch.get("bean_country") or "").strip()
        process = (batch.get("bean_process") or "").strip()
        farm = (batch.get("bean_farm") or "").strip()
        self.batch_meta["green_bean_id"] = batch.get("green_bean_id")
        self.batch_meta["bean_country"] = country
        self.batch_meta["bean_process"] = process
        self.batch_meta["bean_farm"] = farm
        self.batch_meta["bean_name"] = compose_bean_name(country, process, farm)
        self.batch_meta["green_weight_g"] = float(batch.get("green_weight_g") or 350)
        if batch.get("roast_level"):
            self.batch_meta["roast_level"] = batch["roast_level"]
        self.batch_meta["notes"] = batch.get("notes") or ""
        self.preheat_target = float(batch.get("preheat_target") or self.preheat_target or 200.0)

        self.active_batch_id = batch_id
        self.storage.set_batch_status(batch_id, "active")

        if start_preheat:
            self.start_preheat(target_temp=self.preheat_target)

        return self.get_snapshot(include_samples=True)

    def clear_ghost(self) -> None:
        self.ghost = None
        self._last_applied_stage_idx = -1

    def _load_prefs(self) -> Dict[str, Any]:
        try:
            if self._prefs_path.exists():
                return json.loads(self._prefs_path.read_text(encoding="utf-8"))
        except Exception:
            pass
        return {}

    def set_ntfy_topic(self, topic: str) -> None:
        self.ntfy_topic = topic.strip().strip("/")
        try:
            self._prefs_path.write_text(
                json.dumps({"ntfy_topic": self.ntfy_topic}, ensure_ascii=False),
                encoding="utf-8",
            )
        except Exception:
            pass

    def send_push_notification(self, title: str, message: str, priority: str = "high") -> bool:
        if not self.ntfy_topic:
            return False
        url = f"https://ntfy.sh/{self.ntfy_topic}"
        req = urllib.request.Request(
            url,
            data=message.encode("utf-8"),
            headers={
                "Title": title.encode("utf-8").decode("latin-1", errors="ignore") or "Roaster Alert",
                "Priority": priority,
                "Tags": "coffee,fire",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5):
                return True
        except Exception:
            return False

    def reset_roast(self) -> None:
        self.phase = "IDLE"
        self.elapsed_sec = 0.0
        self.samples = []
        self.events = {}
        self._bt_window = []
        self._current_ror = 0.0
        self._tp_min_bt = None
        self._tp_min_t = None
        self._tp_locked = False
        self._last_recorded_sec = -1
        self._last_applied_stage_idx = -1
        self.preheat_ready = False
        self._last_preheat_ctrl = (-1, -1)
        self._last_preheat_adj_wall = 0.0
        self._preheat_integral = 0.0
        self._notified_preheat = False
        self._notified_near_fc = False
        self._notified_near_drop = False
        self._auto_cooled_198 = False
        self._deducted_inventory = False
        self.last_saved_roast_id = None

    def start_preheat(self, target_temp: Optional[float] = None) -> None:
        if target_temp is not None:
            self.preheat_target = max(60.0, min(230.0, float(target_temp)))
        self.phase = "PREHEAT"
        self.preheat_ready = False
        self._notified_preheat = False
        self._last_preheat_ctrl = (-1, -1)
        self._last_preheat_adj_wall = 0.0
        self._preheat_integral = 0.0
        # Never turn off COOL fan automatically — previous batch may still be cooling!
        self.driver.set_drum(True)
        # Immediately compute and apply initial preheat heat + vent (verified with retries on HW)
        self._apply_preheat_thermostat(force=True)
        self.telemetry = self.driver.read()

    def start_cooldown(self, target_temp: float = 60.0) -> Dict[str, Any]:
        """Full Machine Cooldown: cut heat, spin drum + max vent & cooling fan, auto power_off at <= target_temp."""
        self.cooldown_target = max(35.0, min(90.0, float(target_temp)))
        self.auto_schedule = False
        self.phase = "COOLDOWN"
        self.driver.set_heat(0)
        self.driver.set_drum(True)
        self.driver.set_vent(100)
        self.driver.set_cool(100)
        self.telemetry = self.driver.read()
        # If already at or below target temp, complete shutdown immediately
        if self.telemetry.connected and self.telemetry.bt <= self.cooldown_target:
            self.driver.power_off()
            self.telemetry = self.driver.read()
            self.phase = "IDLE"
        return self.get_snapshot(include_samples=False)

    def _compute_preheat_ror(self) -> float:
        """Responsive 10s linear slope (°C/min) for predictive preheat braking (allows fast empty-drum rates)."""
        if len(self._bt_window) < 3:
            return 0.0
        t_latest = self._bt_window[-1][0]
        pts = [(t, bt) for (t, bt) in self._bt_window if t_latest - t <= 10.0]
        if len(pts) < 3 or (pts[-1][0] - pts[0][0]) < 2.0:
            return 0.0
        n = len(pts)
        mean_t = sum(p[0] for p in pts) / n
        mean_y = sum(p[1] for p in pts) / n
        num = sum((p[0] - mean_t) * (p[1] - mean_y) for p in pts)
        den = sum((p[0] - mean_t) ** 2 for p in pts)
        if den <= 1e-6:
            return 0.0
        return max(-35.0, min(65.0, (num / den) * 60.0))

    def _apply_preheat_thermostat(self, force: bool = False) -> None:
        """
        Predictive Thermal-Inertia PD Preheat Controller (Zero-Overshoot Fast Approach):
        - Predicts where BT will coast to given current heating momentum:
            bt_pred = bt + max(0, ror) * LEAD_MIN  (LEAD_MIN = 0.42 min ≈ 25s IR+drum inertia)
        - Sprints at 90% heat while far away, then smoothly feathers heat down based on
          predicted remaining error (pred_err = target - bt_pred) BEFORE overshooting.
        - Cuts heat to 0% immediately when momentum alone reaches target, and gently boosts
          vent if BT overshoots or approaches way too hot.
        - Holds steady right around target with minimal ±1°C ripple.
        """
        now = time.monotonic()
        if not force and (now - self._last_preheat_adj_wall) < 2.2:
            return
        dt_ctrl = min(5.0, max(1.0, now - self._last_preheat_adj_wall)) if self._last_preheat_adj_wall > 0 else 2.2
        self._last_preheat_adj_wall = now

        bt = self.telemetry.bt
        target = self.preheat_target
        err = target - bt
        ror = self._compute_preheat_ror()

        if bt >= target - 1.5:
            self.preheat_ready = True
            if not self._notified_preheat:
                self._notified_preheat = True
                self.send_push_notification(
                    "Preheat Ready",
                    f"黑武士已預熱至 {bt:.1f}°C（目標 {target:.0f}°C），已自動煞車穩溫中，可以入豆！",
                )

        # Predictive coast temperature (25s lead for 1000W carbon-fiber IR + drum thermal lag)
        lead_min = 0.42
        bt_pred = bt + max(0.0, ror) * lead_min
        pred_err = target - bt_pred

        # Conditional anti-windup integral: only integrates near target to eliminate steady-state offset
        if abs(err) <= 10.0 and abs(ror) <= 12.0:
            self._preheat_integral = max(-15.0, min(25.0, self._preheat_integral + err * dt_ctrl * 0.10))
        elif err > 15.0:
            self._preheat_integral = 0.0

        # Estimated steady-state hold power for empty drum at V=15% (~18% around 185°C)
        h_hold = max(12.0, min(26.0, (target - 55.0) * 0.14))

        if err <= -2.0:
            # Already above target by >= 2°C: cut heat and use proportional vent cooling
            heat = 0
            vent = min(80, int(round((25.0 + (-err) * 12.0) / 5.0) * 5))
        elif err <= -0.3:
            # Slightly above target: zero heat, mild vent
            heat, vent = 0, 20
        elif pred_err <= -2.5:
            # Still below target, but heating momentum is way too high -> early air brake!
            heat, vent = 0, 30
        elif pred_err <= 0.0 or (err <= 0.6 and ror > 1.8):
            # Momentum alone will land BT on target -> cut heat and coast in smoothly
            heat, vent = 0, 15
        else:
            # Controlled PID approach on predicted error: fast when far, gentle near target
            raw_heat = h_hold + self._preheat_integral + pred_err * 3.4
            heat = int(round(max(10.0, min(90.0, raw_heat)) / 5.0) * 5)
            vent = 15

        # Apply only when changed meaningfully (or forced at preheat start) to avoid bus spam
        cur_h, cur_v = self._last_preheat_ctrl
        heat_changed = force or (heat == 0 and cur_h != 0) or (heat != 0 and cur_h == 0) or abs(heat - cur_h) >= 5
        vent_changed = force or abs(vent - cur_v) >= 5
        if heat_changed or vent_changed:
            if force or (heat_changed and self.telemetry.heat != heat):
                self.driver.set_heat(heat)
            if force or (vent_changed and self.telemetry.vent != vent):
                self.driver.set_vent(vent)
            self._last_preheat_ctrl = (heat, vent)

    def _apply_auto_schedule(self) -> None:
        """If Auto-Schedule is enabled during ROASTING, automatically apply preset heat/vent stages."""
        if not self.auto_schedule or not self.ghost:
            return
        stages = self.ghost.get("stages") or []
        if not stages:
            return
        t_now = self.elapsed_sec
        for idx, st in enumerate(stages):
            if st["start_sec"] <= t_now <= st["end_sec"]:
                if idx != self._last_applied_stage_idx:
                    self._last_applied_stage_idx = idx
                    self.driver.set_heat(int(st["heat"]))
                    self.driver.set_vent(int(st["vent"]))
                break

    def mark_event(self, event_type: str, auto_cool_on_drop: bool = True) -> Dict[str, Any]:
        event_type = event_type.upper()
        bt = self.telemetry.bt

        if event_type == "CHARGE":
            self.reset_roast()
            self.phase = "ROASTING"
            self.driver.on_charge()
            # Even if user skipped Preheat and pressed Charge directly, always start drum
            # and ensure heat + vent are active — NEVER turn off COOL fan automatically!
            self.driver.set_drum(True)
            if self.auto_schedule and self.ghost and self.ghost.get("stages"):
                self._apply_auto_schedule()
            else:
                if self.telemetry.heat == 0:
                    self.driver.set_heat(70)
                if self.telemetry.vent == 0:
                    self.driver.set_vent(25)
            self.telemetry = self.driver.read()
            bt = self.telemetry.bt
            self.elapsed_sec = 0.0
            self.events["CHARGE"] = {"t": 0, "bt": round(bt, 1), "label": "入豆 Charge"}
            self._tp_min_bt = bt
            self._tp_min_t = 0.0
            self._tp_locked = False
            self._record_sample(0)
            return self.events["CHARGE"]

        t_int = int(round(self.elapsed_sec))
        labels = {
            "TP": "回溫點 TP",
            "DRY_END": "轉黃 DE",
            "FC_START": "一爆開始 FCs",
            "FC_ROLLING": "一爆密集 FCr",
            "FC_END": "一爆結束 FCe",
            "SC_START": "二爆開始 SCs",
            "DROP": "下豆 Drop",
        }
        if event_type not in labels:
            raise ValueError(f"不支援的事件類型: {event_type}")

        ev = {"t": t_int, "bt": round(bt, 1), "label": labels[event_type]}
        self.events[event_type] = ev

        if event_type == "TP":
            self._tp_locked = True
        elif event_type == "DROP":
            self.phase = "COOLING" if auto_cool_on_drop else "FINISHED"
            self.driver.on_drop()
            if auto_cool_on_drop:
                self.driver.set_heat(0)
                self.driver.set_vent(100)
                self.driver.set_cool(100)
            self.telemetry = self.driver.read()
            # Ensure final Drop point is recorded and auto-save roast immediately!
            self._record_sample(max(t_int, (self.samples[-1]["t"] + 1) if self.samples else 0))
            if self.samples:
                if self.last_saved_roast_id is None:
                    self.last_saved_roast_id = self.save_current_roast()
                else:
                    self.storage.update_roast_meta(self.last_saved_roast_id, {
                        "bean_country": self.batch_meta.get("bean_country", ""),
                        "bean_process": self.batch_meta.get("bean_process", ""),
                        "bean_farm": self.batch_meta.get("bean_farm", ""),
                        "roast_level": self.batch_meta.get("roast_level", ""),
                        "green_weight_g": self.batch_meta.get("green_weight_g", 350),
                        "roasted_weight_g": self.batch_meta.get("roasted_weight_g", 0),
                        "notes": self.batch_meta.get("notes", ""),
                    })
                ev["saved_roast_id"] = self.last_saved_roast_id
                # Auto-deduct roasted green weight from linked Green Bean Inventory once per roast
                gbid = self.batch_meta.get("green_bean_id")
                used_g = float(self.batch_meta.get("green_weight_g") or 0)
                if gbid is not None and used_g > 0 and not self._deducted_inventory:
                    self._deducted_inventory = True
                    updated_bean = self.storage.deduct_green_bean(int(gbid), used_g)
                    if updated_bean:
                        ev["inventory_deducted"] = {
                            "bean_id": int(gbid),
                            "bean_name": updated_bean.get("bean_name", ""),
                            "deducted_g": used_g,
                            "remaining_g": updated_bean.get("remaining_weight_g", 0),
                            "depleted": not updated_bean.get("in_stock", False),
                        }
                        if not updated_bean.get("in_stock", False):
                            self.batch_meta["green_bean_id"] = None
                if self.active_batch_id is not None:
                    self.storage.set_batch_status(
                        self.active_batch_id, "done", roast_id=self.last_saved_roast_id
                    )
                    self.active_batch_id = None

        return ev

    def save_current_roast(self, meta_override: Optional[Dict[str, Any]] = None) -> int:
        if meta_override:
            self.batch_meta.update({k: v for k, v in meta_override.items() if v is not None})
        country = (self.batch_meta.get("bean_country") or "").strip()
        process = (self.batch_meta.get("bean_process") or "").strip()
        farm = (self.batch_meta.get("bean_farm") or "").strip()
        combined_bean = compose_bean_name(
            country, process, farm, fallback=self.batch_meta.get("bean_name", "")
        )
        self.batch_meta["bean_name"] = combined_bean

        metrics = self._compute_metrics()
        charge_ev = self.events.get("CHARGE")
        drop_ev = self.events.get("DROP")
        duration = (
            drop_ev["t"]
            if drop_ev
            else (int(self.samples[-1]["t"]) if self.samples else int(self.elapsed_sec))
        )
        title = self.batch_meta.get("title") or (
            f"{combined_bean or '烘焙'} ({self.batch_meta.get('roast_level', '')})"
        )
        payload = {
            "created_at": time.time(),
            "title": title.strip(),
            "bean_country": country,
            "bean_process": process,
            "bean_farm": farm,
            "bean_name": combined_bean,
            "roast_level": self.batch_meta.get("roast_level", ""),
            "mode": self.driver.mode,
            "profile_id": self.ghost["id"] if self.ghost else "",
            "green_weight_g": self.batch_meta.get("green_weight_g", 350),
            "roasted_weight_g": self.batch_meta.get("roasted_weight_g", 0),
            "duration_sec": duration,
            "charge_temp": charge_ev["bt"] if charge_ev else 0.0,
            "drop_temp": drop_ev["bt"] if drop_ev else (self.samples[-1]["bt"] if self.samples else 0.0),
            "dtr_pct": metrics["dtr_pct"],
            "notes": self.batch_meta.get("notes", ""),
            "events": self.events,
            "samples": self.samples,
            "green_bean_id": self.batch_meta.get("green_bean_id"),
        }
        rid = self.storage.save_roast(payload)
        self.last_saved_roast_id = rid
        return rid

    def _compute_ror(self) -> float:
        if len(self._bt_window) < 4:
            return 0.0
        t_latest = self._bt_window[-1][0]
        pts = [(t, bt) for (t, bt) in self._bt_window if t_latest - t <= 16.0]
        if len(pts) < 4 or (pts[-1][0] - pts[0][0]) < 3.0:
            return 0.0
        n = len(pts)
        mean_t = sum(p[0] for p in pts) / n
        mean_y = sum(p[1] for p in pts) / n
        num = sum((p[0] - mean_t) * (p[1] - mean_y) for p in pts)
        den = sum((p[0] - mean_t) ** 2 for p in pts)
        if den <= 1e-6:
            return 0.0
        slope_per_min = (num / den) * 60.0
        return round(max(-30.0, min(35.0, slope_per_min)), 1)

    def _update_auto_tp(self, t_sec: float, bt: float) -> None:
        if self._tp_locked or self.phase != "ROASTING":
            return
        if t_sec < 10:
            self._tp_min_bt = bt
            self._tp_min_t = t_sec
            return
        if self._tp_min_bt is None or bt < self._tp_min_bt:
            self._tp_min_bt = bt
            self._tp_min_t = t_sec
        elif t_sec >= 35 and bt >= self._tp_min_bt + 1.5:
            self._tp_locked = True
            self.events["TP"] = {
                "t": int(round(self._tp_min_t or t_sec)),
                "bt": round(self._tp_min_bt, 1),
                "label": "回溫點 TP",
                "auto": True,
            }

    def _record_sample(self, t_int: int) -> None:
        if t_int == self._last_recorded_sec:
            return
        self._last_recorded_sec = t_int
        self.samples.append(
            {
                "t": t_int,
                "bt": round(self.telemetry.bt, 1),
                "et": round(self.telemetry.et, 1),
                "ror": self._current_ror,
                "heat": self.telemetry.heat,
                "vent": self.telemetry.vent,
            }
        )

    def _compute_metrics(self) -> Dict[str, Any]:
        total_t = self.elapsed_sec if self.phase == "ROASTING" else (
            self.events["DROP"]["t"] if "DROP" in self.events else self.elapsed_sec
        )
        de_t = self.events["DRY_END"]["t"] if "DRY_END" in self.events else None
        fcs_t = self.events["FC_START"]["t"] if "FC_START" in self.events else None

        dt_sec = 0.0
        dtr_pct = 0.0
        if fcs_t is not None and total_t > fcs_t:
            dt_sec = total_t - fcs_t
            dtr_pct = (dt_sec / total_t) * 100.0 if total_t > 0 else 0.0

        drying_pct = 0.0
        maillard_pct = 0.0
        if total_t > 0:
            if de_t is not None:
                drying_pct = min(100.0, (de_t / total_t) * 100.0)
                if fcs_t is not None and fcs_t > de_t:
                    maillard_pct = min(100.0 - drying_pct, ((fcs_t - de_t) / total_t) * 100.0)
                else:
                    maillard_pct = max(0.0, 100.0 - drying_pct)
            else:
                drying_pct = 100.0 if self.phase == "ROASTING" else 0.0

        ghost_target_bt = None
        ghost_delta_bt = None
        active_stage = None
        near_drop_alert = False

        if self.ghost:
            t_now = self.elapsed_sec
            curve = self.ghost.get("curve", [])
            if curve and self.phase == "ROASTING":
                if t_now <= curve[0]["t"]:
                    ghost_target_bt = curve[0]["bt"]
                elif t_now >= curve[-1]["t"]:
                    ghost_target_bt = curve[-1]["bt"]
                else:
                    for i in range(len(curve) - 1):
                        if curve[i]["t"] <= t_now <= curve[i + 1]["t"]:
                            span = max(1, curve[i + 1]["t"] - curve[i]["t"])
                            frac = (t_now - curve[i]["t"]) / span
                            ghost_target_bt = round(
                                curve[i]["bt"] + frac * (curve[i + 1]["bt"] - curve[i]["bt"]), 1
                            )
                            break
                if ghost_target_bt is not None:
                    ghost_delta_bt = round(self.telemetry.bt - ghost_target_bt, 1)

            for st in self.ghost.get("stages", []):
                if st["start_sec"] <= t_now <= st["end_sec"]:
                    active_stage = st
                    break

            fc_target = (self.ghost.get("fc_start_target") or {}).get("bt")
            if (
                self.phase == "ROASTING"
                and fc_target
                and "FC_START" not in self.events
                and self.elapsed_sec > 180
                and self.telemetry.bt >= fc_target - 4.0
                and not self._notified_near_fc
            ):
                self._notified_near_fc = True
                asyncio.get_event_loop().run_in_executor(
                    None,
                    self.send_push_notification,
                    "Approaching First Crack",
                    f"黑武士豆溫已達 {self.telemetry.bt:.1f}°C，即將進入一爆（預估 {fc_target}°C），聽到爆裂聲請按「一爆開始 FCs」開始計算發展率！",
                    "high",
                )

            drop_target = self.ghost.get("drop_temp")
            if self.phase == "ROASTING" and drop_target and self.telemetry.bt >= drop_target - 3.0:
                near_drop_alert = True
                if not self._notified_near_drop:
                    self._notified_near_drop = True
                    # Fire mobile push in background if configured
                    asyncio.get_event_loop().run_in_executor(
                        None,
                        self.send_push_notification,
                        "Drop Beans Soon!",
                        f"黑武士豆溫已達 {self.telemetry.bt:.1f}°C，即將到達目標下豆溫 {drop_target}°C，請準備下豆冷卻！",
                        "urgent",
                    )

        return {
            "ror": self._current_ror,
            "elapsed_sec": round(self.elapsed_sec, 1),
            "dev_time_sec": round(dt_sec, 1),
            "dtr_pct": round(dtr_pct, 1),
            "drying_pct": round(drying_pct, 1),
            "maillard_pct": round(maillard_pct, 1),
            "ghost_target_bt": ghost_target_bt,
            "ghost_delta_bt": ghost_delta_bt,
            "active_stage": active_stage,
            "near_drop_alert": near_drop_alert,
        }

    def get_snapshot(self, include_samples: bool = True) -> Dict[str, Any]:
        comm_log = (
            self._hw_driver.get_comm_log()
            if self.driver.mode == "hardware"
            else []
        )
        batches = self.storage.list_batches()
        pending_batches = [b for b in batches if b["status"] == "pending"]
        in_stock_beans = self.storage.list_green_beans(only_in_stock=True)
        snap: Dict[str, Any] = {
            "type": "state",
            "phase": self.phase,
            "preheat_target": self.preheat_target,
            "preheat_ready": self.preheat_ready,
            "cooldown_target": self.cooldown_target,
            "auto_schedule": self.auto_schedule,
            "active_batch_id": self.active_batch_id,
            "pending_batch_count": len(pending_batches),
            "next_pending_batch": pending_batches[0] if pending_batches else None,
            "in_stock_beans": in_stock_beans,
            "in_stock_bean_count": len(in_stock_beans),
            "last_saved_roast_id": self.last_saved_roast_id,
            "ntfy_topic": self.ntfy_topic,
            "telemetry": self.telemetry.to_dict(),
            "metrics": self._compute_metrics(),
            "events": self.events,
            "batch_meta": self.batch_meta,
            "ghost": self.ghost,
            "comm_log": comm_log[-12:],
        }
        if include_samples:
            snap["samples"] = self.samples
        else:
            snap["latest_sample"] = self.samples[-1] if self.samples else None
        return snap

    async def _run_loop(self) -> None:
        while True:
            try:
                now = time.monotonic()
                wall_dt = now - self._last_tick_wall
                self._last_tick_wall = now

                self.telemetry = await asyncio.to_thread(self.driver.read)

                sim_mult = self.telemetry.sim_speed if self.driver.mode == "simulator" else 1.0
                dt_roast = min(wall_dt, 2.0) * sim_mult

                if self.phase == "PREHEAT" and self.telemetry.connected:
                    # Track live BT slope during PREHEAT for predictive PD braking & KPI display
                    t_ref = time.monotonic() * sim_mult
                    self._bt_window.append((t_ref, self.telemetry.bt))
                    cutoff = t_ref - 20.0
                    self._bt_window = [p for p in self._bt_window if p[0] >= cutoff]
                    self._current_ror = self._compute_ror()
                    await asyncio.to_thread(self._apply_preheat_thermostat)
                elif self.phase == "COOLDOWN" and self.telemetry.connected:
                    t_ref = time.monotonic() * sim_mult
                    self._bt_window.append((t_ref, self.telemetry.bt))
                    cutoff = t_ref - 20.0
                    self._bt_window = [p for p in self._bt_window if p[0] >= cutoff]
                    self._current_ror = self._compute_ror()
                    if self.telemetry.bt <= self.cooldown_target:
                        bt_now = self.telemetry.bt
                        await asyncio.to_thread(self.driver.power_off)
                        self.telemetry = await asyncio.to_thread(self.driver.read)
                        self.phase = "IDLE"
                        asyncio.get_event_loop().run_in_executor(
                            None,
                            self.send_push_notification,
                            "Cooldown Complete",
                            f"黑武士全機冷卻完成！目前爐溫 {bt_now:.1f}°C（≤ {self.cooldown_target:.0f}°C），所有風扇與馬達已自動關閉。",
                            "default",
                        )
                elif self.phase == "ROASTING":
                    self.elapsed_sec += dt_roast
                    self._bt_window.append((self.elapsed_sec, self.telemetry.bt))
                    cutoff = self.elapsed_sec - 40.0
                    self._bt_window = [p for p in self._bt_window if p[0] >= cutoff]
                    self._current_ror = self._compute_ror()
                    self._update_auto_tp(self.elapsed_sec, self.telemetry.bt)
                    if self.auto_schedule and self.telemetry.connected:
                        await asyncio.to_thread(self._apply_auto_schedule)
                    # Auto-start bean cooling tray fan once BT climbs to >= 198°C (after 60s so Charge temp doesn't trigger)
                    if (
                        self.telemetry.connected
                        and not self._auto_cooled_198
                        and self.elapsed_sec >= 60.0
                        and self.telemetry.bt >= 198.0
                    ):
                        self._auto_cooled_198 = True
                        if self.telemetry.cool == 0:
                            await asyncio.to_thread(self.driver.set_cool, 100)
                    t_int = int(round(self.elapsed_sec))
                    self._record_sample(t_int)
                else:
                    t_ref = time.monotonic() * sim_mult
                    self._bt_window.append((t_ref, self.telemetry.bt))
                    cutoff = t_ref - 20.0
                    self._bt_window = [p for p in self._bt_window if p[0] >= cutoff]
                    self._current_ror = self._compute_ror()

                await self.broadcast(include_samples=False)
            except Exception:
                pass
            await asyncio.sleep(0.5 if self.driver.mode == "simulator" else 1.0)

    async def broadcast(self, include_samples: bool = False) -> None:
        if not self.clients:
            return
        payload = self.get_snapshot(include_samples=include_samples)
        dead: List[WebSocket] = []
        for ws in list(self.clients):
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)
