#!/usr/bin/env python3
"""
Headless Raspberry Pi Hardware Bridge for Black Knight (Skywalker V1 + Module B).
- Zero local web UI / zero local SQLite management — all UI, inventory, batches & history live on Cloudflare.
- Connects outbound via WSS to wss://roast.meetate.cc/ws/bridge with Bearer token authentication.
- Keeps ALL safety-critical & closed-loop real-time control locally on the Raspberry Pi:
    * Module B serial driver (/dev/ttyUSB0, 115200 8N1, 480ms pacing + READ-back retries)
    * Predictive Thermal-Inertia Anti-Windup PID Preheat
    * Auto-Schedule stage follower
    * Auto-TP, 15s linear-regression RoR, DTR & phase metrics
    * BT >= 198°C auto-start cooling fan (never auto-turns off COOL)
    * Full Cooldown (<= 60°C auto power_off)
    * 255°C hardware over-temp guard
    * Disconnect Safety Guard (>120s offline while heating -> automatic ESTOP)
    * Local disk spool for completed roasts if Wi-Fi drops at Drop time (re-uploaded on reconnect)
"""
from __future__ import annotations

import asyncio
import json
import os
import signal
import socket
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import websockets

from drivers.base import RoasterTelemetry
from drivers.skycommand import SkyCommandHardwareDriver

CLOUD_WS_URL = os.environ.get("ROASTER_CLOUD_WS_URL", "wss://roast.meetate.cc/ws/bridge").strip()
BRIDGE_TOKEN = os.environ.get("ROASTER_BRIDGE_TOKEN", "").strip()
SERIAL_PORT = os.environ.get("ROASTER_SERIAL_PORT", "/dev/ttyUSB0").strip()
DISCONNECT_SAFETY_SEC = float(os.environ.get("ROASTER_DISCONNECT_SAFETY_SEC", "120"))
SPOOL_PATH = Path(os.environ.get("ROASTER_SPOOL_PATH", str(Path(__file__).resolve().parent / "pending_roasts.json")))


def get_device_id() -> str:
    for p in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            v = Path(p).read_text(encoding="utf-8").strip()
            if v:
                return v[:12]
        except Exception:
            pass
    return socket.gethostname()


def compose_bean_name(country: str, process: str, farm: str, fallback: str = "") -> str:
    parts = [p.strip() for p in (country, process, farm) if p and p.strip()]
    return " · ".join(parts) if parts else (fallback or "").strip()


class RoasterBridge:
    def __init__(self) -> None:
        self.device_id = get_device_id()
        self.hostname = socket.gethostname()
        self.driver = SkyCommandHardwareDriver(port=SERIAL_PORT)
        try:
            self.driver.connect()
        except Exception as exc:
            print(f"[bridge] Initial serial connect deferred ({SERIAL_PORT}): {exc}", flush=True)

        self.telemetry: RoasterTelemetry = self.driver.read()
        self._last_serial_retry_wall = time.monotonic()

        # Roast session state (synced with Cloud)
        self.phase: str = "IDLE"  # IDLE | PREHEAT | ROASTING | COOLING | COOLDOWN | FINISHED
        self.elapsed_sec: float = 0.0
        self.samples: List[Dict[str, Any]] = []
        self.events: Dict[str, Dict[str, Any]] = {}

        self.preheat_target: float = 188.0
        self.preheat_ready: bool = False
        self.cooldown_target: float = 60.0
        self.auto_schedule: bool = True
        self.active_batch_id: Optional[int] = None
        self.batch_meta: Dict[str, Any] = {
            "title": "",
            "green_bean_id": None,
            "bean_country": "",
            "bean_process": "",
            "bean_farm": "",
            "bean_name": "",
            "roast_level": "",
            "green_weight_g": 320,
            "roasted_weight_g": 0,
            "notes": "",
        }
        self.ghost: Optional[Dict[str, Any]] = None

        # Internal controllers & trackers
        self._bt_window: List[tuple[float, float]] = []
        self._current_ror: float = 0.0
        self._tp_min_bt: Optional[float] = None
        self._tp_min_t: Optional[float] = None
        self._tp_locked: bool = False
        self._last_tick_wall: float = time.monotonic()
        self._last_recorded_sec: int = -1
        self._last_applied_stage_idx: int = -1
        self._last_preheat_ctrl: tuple[int, int] = (-1, -1)
        self._last_preheat_adj_wall: float = 0.0
        self._preheat_integral: float = 0.0
        self._notified_preheat: bool = False
        self._notified_near_fc: bool = False
        self._notified_near_drop: bool = False
        self._auto_cooled_198: bool = False
        self._saved_roast_this_run: bool = False

        # Cloud WebSocket state & disconnect safety
        self._ws: Any = None
        self._cloud_connected: bool = False
        self._disconnected_since_wall: Optional[float] = None
        self._disconnect_estop_fired: bool = False
        self._outbound_queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=200)
        self._state_dirty: bool = True
        self._last_state_push_wall: float = 0.0
        self._pending_roasts: List[Dict[str, Any]] = self._load_spool()

    # ---- Disk spool for completed roasts ----
    def _load_spool(self) -> List[Dict[str, Any]]:
        try:
            if SPOOL_PATH.exists():
                data = json.loads(SPOOL_PATH.read_text(encoding="utf-8"))
                if isinstance(data, list):
                    return data
        except Exception:
            pass
        return []

    def _save_spool(self) -> None:
        try:
            SPOOL_PATH.parent.mkdir(parents=True, exist_ok=True)
            SPOOL_PATH.write_text(json.dumps(self._pending_roasts, ensure_ascii=False), encoding="utf-8")
        except Exception as exc:
            print(f"[bridge] Spool write failed: {exc}", flush=True)

    def _enqueue_msg(self, msg: Dict[str, Any]) -> None:
        try:
            self._outbound_queue.put_nowait(msg)
        except asyncio.QueueFull:
            pass

    def _queue_push_alert(self, title: str, message: str, priority: str = "high") -> None:
        self._enqueue_msg({"type": "push_alert", "title": title, "message": message, "priority": priority})

    # ---- Roast Control Logic (mirrors verified local session logic) ----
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
        self._saved_roast_this_run = False
        self._state_dirty = True

    def apply_session_sync(self, payload: Dict[str, Any]) -> None:
        if "preheat_target" in payload and payload["preheat_target"] is not None:
            self.preheat_target = max(60.0, min(230.0, float(payload["preheat_target"])))
            self.preheat_ready = False
        if "cooldown_target" in payload and payload["cooldown_target"] is not None:
            self.cooldown_target = max(35.0, min(90.0, float(payload["cooldown_target"])))
        if "auto_schedule" in payload and payload["auto_schedule"] is not None:
            self.auto_schedule = bool(payload["auto_schedule"])
            if self.auto_schedule and self.phase == "ROASTING":
                self._last_applied_stage_idx = -1
                self._apply_auto_schedule()
        if "active_batch_id" in payload:
            self.active_batch_id = payload["active_batch_id"]
        if isinstance(payload.get("batch_meta"), dict):
            self.batch_meta.update(payload["batch_meta"])
        if "ghost" in payload:
            self.ghost = payload["ghost"]
            self._last_applied_stage_idx = -1
        self._state_dirty = True

    def start_preheat(self, target_temp: Optional[float] = None) -> None:
        if target_temp is not None:
            self.preheat_target = max(60.0, min(230.0, float(target_temp)))
        self.phase = "PREHEAT"
        self.preheat_ready = False
        self._notified_preheat = False
        self._last_preheat_ctrl = (-1, -1)
        self._last_preheat_adj_wall = 0.0
        self._preheat_integral = 0.0
        self.driver.set_drum(True)
        self._apply_preheat_thermostat(force=True)
        self.telemetry = self.driver.read()
        self._state_dirty = True

    def start_cooldown(self, target_temp: float = 60.0) -> None:
        self.cooldown_target = max(35.0, min(90.0, float(target_temp)))
        self.auto_schedule = False
        self.phase = "COOLDOWN"
        self.driver.set_heat(0)
        self.driver.set_drum(True)
        self.driver.set_vent(100)
        self.driver.set_cool(100)
        self.telemetry = self.driver.read()
        if self.telemetry.connected and self.telemetry.bt <= self.cooldown_target:
            self.driver.power_off()
            self.telemetry = self.driver.read()
            self.phase = "IDLE"
        self._state_dirty = True

    def _compute_ror(self) -> float:
        if len(self._bt_window) < 4:
            return 0.0
        t_latest = self._bt_window[-1][0]
        pts = [(t, bt) for (t, bt) in self._bt_window if t_latest - t <= 16.0]
        if len(pts) < 4 or (pts[-1][0] - pts[0][0]) < 3.0:
            return 0.0
        n = len(pts)
        mt = sum(p[0] for p in pts) / n
        my = sum(p[1] for p in pts) / n
        num = sum((p[0] - mt) * (p[1] - my) for p in pts)
        den = sum((p[0] - mt) ** 2 for p in pts)
        if den <= 1e-6:
            return 0.0
        return round(max(-30.0, min(35.0, (num / den) * 60.0)), 1)

    def _compute_preheat_ror(self) -> float:
        if len(self._bt_window) < 3:
            return 0.0
        t_latest = self._bt_window[-1][0]
        pts = [(t, bt) for (t, bt) in self._bt_window if t_latest - t <= 10.0]
        if len(pts) < 3 or (pts[-1][0] - pts[0][0]) < 2.0:
            return 0.0
        n = len(pts)
        mt = sum(p[0] for p in pts) / n
        my = sum(p[1] for p in pts) / n
        num = sum((p[0] - mt) * (p[1] - my) for p in pts)
        den = sum((p[0] - mt) ** 2 for p in pts)
        if den <= 1e-6:
            return 0.0
        return max(-35.0, min(65.0, (num / den) * 60.0))

    def _apply_preheat_thermostat(self, force: bool = False) -> None:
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
                self._queue_push_alert(
                    "Preheat Ready",
                    f"黑武士已預熱至 {bt:.1f}°C（目標 {target:.0f}°C），已自動煞車穩溫中，可以入豆！",
                    "high",
                )

        bt_pred = bt + max(0.0, ror) * 0.42
        pred_err = target - bt_pred

        if abs(err) <= 10.0 and abs(ror) <= 12.0:
            self._preheat_integral = max(-15.0, min(25.0, self._preheat_integral + err * dt_ctrl * 0.10))
        elif err > 15.0:
            self._preheat_integral = 0.0

        h_hold = max(12.0, min(26.0, (target - 55.0) * 0.14))

        if err <= -2.0:
            heat = 0
            vent = min(80, int(round((25.0 + (-err) * 12.0) / 5.0) * 5))
        elif err <= -0.3:
            heat, vent = 0, 20
        elif pred_err <= -2.5:
            heat, vent = 0, 30
        elif pred_err <= 0.0 or (err <= 0.6 and ror > 1.8):
            heat, vent = 0, 15
        else:
            raw_heat = h_hold + self._preheat_integral + pred_err * 3.4
            heat = int(round(max(10.0, min(90.0, raw_heat)) / 5.0) * 5)
            vent = 15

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

    def _record_sample(self, t_int: int) -> None:
        if t_int == self._last_recorded_sec:
            return
        self._last_recorded_sec = t_int
        self.samples.append({
            "t": t_int,
            "bt": round(self.telemetry.bt, 1),
            "et": round(self.telemetry.et, 1),
            "ror": self._current_ror,
            "heat": self.telemetry.heat,
            "vent": self.telemetry.vent,
        })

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
                self._queue_push_alert(
                    "Approaching First Crack",
                    f"黑武士豆溫已達 {self.telemetry.bt:.1f}°C，即將進入一爆（預估 {fc_target}°C），聽到爆裂聲請按「一爆開始 FCs」！",
                    "high",
                )

            drop_target = self.ghost.get("drop_temp")
            if self.phase == "ROASTING" and drop_target and self.telemetry.bt >= drop_target - 3.0:
                near_drop_alert = True
                if not self._notified_near_drop:
                    self._notified_near_drop = True
                    self._queue_push_alert(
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

    def mark_event(self, event_type: str, auto_cool_on_drop: bool = True) -> Dict[str, Any]:
        event_type = event_type.upper()
        bt = self.telemetry.bt

        if event_type == "CHARGE":
            self.reset_roast()
            self.phase = "ROASTING"
            self.driver.on_charge()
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
            self._state_dirty = True
            return self.events["CHARGE"]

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

        t_int = int(round(self.elapsed_sec))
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
            self._record_sample(max(t_int, (self.samples[-1]["t"] + 1) if self.samples else 0))

            if self.samples and not self._saved_roast_this_run:
                self._saved_roast_this_run = True
                metrics = self._compute_metrics()
                country = (self.batch_meta.get("bean_country") or "").strip()
                process = (self.batch_meta.get("bean_process") or "").strip()
                farm = (self.batch_meta.get("bean_farm") or "").strip()
                combined = compose_bean_name(country, process, farm, fallback=self.batch_meta.get("bean_name", ""))
                level = self.batch_meta.get("roast_level", "")
                title = (self.batch_meta.get("title") or "").strip() or f"{combined or '烘焙'} ({level})".strip()
                req_id = f"roast-{uuid.uuid4().hex[:16]}"
                charge_ev = self.events.get("CHARGE")
                roast_record = {
                    "request_id": req_id,
                    "payload": {
                        "created_at": time.time(),
                        "title": title,
                        "bean_country": country,
                        "bean_process": process,
                        "bean_farm": farm,
                        "bean_name": combined,
                        "green_bean_id": self.batch_meta.get("green_bean_id"),
                        "roast_level": level,
                        "mode": "hardware",
                        "profile_id": self.ghost["id"] if self.ghost else "",
                        "green_weight_g": self.batch_meta.get("green_weight_g", 320),
                        "roasted_weight_g": self.batch_meta.get("roasted_weight_g", 0),
                        "duration_sec": t_int,
                        "charge_temp": charge_ev["bt"] if charge_ev else 0.0,
                        "drop_temp": ev["bt"],
                        "dtr_pct": metrics["dtr_pct"],
                        "notes": self.batch_meta.get("notes", ""),
                        "events": self.events,
                        "samples": list(self.samples),
                        "active_batch_id": self.active_batch_id,
                    },
                }
                self._pending_roasts.append(roast_record)
                self._save_spool()
                self._enqueue_msg({"type": "roast_completed", **roast_record})

        self._state_dirty = True
        return ev

    def execute_command(self, action: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        if action == "control":
            manual = payload.get("manual_override", True)
            if manual and (payload.get("heat") is not None or payload.get("vent") is not None):
                if self.phase == "ROASTING" and self.auto_schedule:
                    self.auto_schedule = False
                elif self.phase == "PREHEAT":
                    self.phase = "IDLE"
            if payload.get("heat") is not None:
                self.driver.set_heat(int(payload["heat"]))
            if payload.get("vent") is not None:
                self.driver.set_vent(int(payload["vent"]))
            if payload.get("drum") is not None:
                self.driver.set_drum(bool(payload["drum"]))
            if payload.get("filter_fan") is not None:
                self.driver.set_filter(int(payload["filter_fan"]))
            if payload.get("cool") is not None:
                self.driver.set_cool(int(payload["cool"]))
            self.telemetry = self.driver.read()
            self._state_dirty = True
            return {}
        if action == "preheat":
            self.start_preheat(payload.get("target_temp"))
            return {}
        if action == "event":
            ev = self.mark_event(str(payload.get("event", "")), bool(payload.get("auto_cool_on_drop", True)))
            return {"event": ev}
        if action == "cooldown":
            self.start_cooldown(float(payload.get("target_temp", 60.0)))
            return {}
        if action == "estop":
            self.auto_schedule = False
            if self.phase == "PREHEAT":
                self.phase = "IDLE"
            self.driver.estop()
            self.telemetry = self.driver.read()
            self._state_dirty = True
            return {}
        if action == "power_off":
            self.auto_schedule = False
            self.driver.power_off()
            self.telemetry = self.driver.read()
            if self.phase in ("PREHEAT", "COOLING", "COOLDOWN"):
                self.phase = "IDLE"
            self._state_dirty = True
            return {}
        if action == "reset":
            self.reset_roast()
            return {}
        if action == "reconnect":
            try:
                self.driver.disconnect()
            except Exception:
                pass
            self.driver.connect()
            self.telemetry = self.driver.read()
            self._state_dirty = True
            return {}
        raise ValueError(f"Unknown bridge action: {action}")

    def build_state_payload(self, include_samples: bool = False) -> Dict[str, Any]:
        snap: Dict[str, Any] = {
            "phase": self.phase,
            "preheat_target": self.preheat_target,
            "preheat_ready": self.preheat_ready,
            "cooldown_target": self.cooldown_target,
            "auto_schedule": self.auto_schedule,
            "device_id": self.device_id,
            "hostname": self.hostname,
            "telemetry": self.telemetry.to_dict(),
            "metrics": self._compute_metrics(),
            "events": self.events,
            "comm_log": self.driver.get_comm_log()[-12:],
        }
        if include_samples:
            snap["samples"] = self.samples
        else:
            snap["latest_sample"] = self.samples[-1] if self.samples else None
        return snap

    # ---- Hardware Control Loop (runs forever locally at 1Hz regardless of network!) ----
    async def hardware_loop(self) -> None:
        while True:
            try:
                now = time.monotonic()
                wall_dt = min(now - self._last_tick_wall, 2.0)
                self._last_tick_wall = now

                # Auto-reconnect serial port every 5s if USB was unplugged/replugged
                if not self.telemetry.connected and (now - self._last_serial_retry_wall) >= 5.0:
                    self._last_serial_retry_wall = now
                    try:
                        await asyncio.to_thread(self.driver.connect)
                        print(f"[bridge] Serial reconnected on {SERIAL_PORT}", flush=True)
                    except Exception:
                        pass

                self.telemetry = await asyncio.to_thread(self.driver.read)

                # Disconnect safety guard: if offline > DISCONNECT_SAFETY_SEC while heating -> automatic ESTOP
                if not self._cloud_connected and self._disconnected_since_wall is not None:
                    offline_sec = now - self._disconnected_since_wall
                    if (
                        offline_sec >= DISCONNECT_SAFETY_SEC
                        and self.telemetry.connected
                        and self.telemetry.heat > 0
                        and not self._disconnect_estop_fired
                    ):
                        self._disconnect_estop_fired = True
                        print(
                            f"[bridge] SAFETY: Cloud offline for {offline_sec:.0f}s while heat={self.telemetry.heat}% -> ESTOP!",
                            flush=True,
                        )
                        self.auto_schedule = False
                        if self.phase == "PREHEAT":
                            self.phase = "IDLE"
                        elif self.phase == "ROASTING":
                            self.phase = "COOLING"
                        await asyncio.to_thread(self.driver.estop)
                        self.telemetry = await asyncio.to_thread(self.driver.read)
                        self._queue_push_alert(
                            "Disconnect Safety Stop",
                            f"樹莓派與雲端斷線超過 {int(DISCONNECT_SAFETY_SEC)} 秒且仍在加熱中，已自動安全關火並全開排風冷卻！",
                            "urgent",
                        )
                        self._state_dirty = True

                if self.phase == "PREHEAT" and self.telemetry.connected:
                    self._bt_window.append((now, self.telemetry.bt))
                    self._bt_window = [p for p in self._bt_window if now - p[0] <= 20.0]
                    self._current_ror = self._compute_ror()
                    await asyncio.to_thread(self._apply_preheat_thermostat)
                elif self.phase == "COOLDOWN" and self.telemetry.connected:
                    self._bt_window.append((now, self.telemetry.bt))
                    self._bt_window = [p for p in self._bt_window if now - p[0] <= 20.0]
                    self._current_ror = self._compute_ror()
                    if self.telemetry.bt <= self.cooldown_target:
                        bt_now = self.telemetry.bt
                        await asyncio.to_thread(self.driver.power_off)
                        self.telemetry = await asyncio.to_thread(self.driver.read)
                        self.phase = "IDLE"
                        self._queue_push_alert(
                            "Cooldown Complete",
                            f"黑武士全機冷卻完成！目前爐溫 {bt_now:.1f}°C（≤ {self.cooldown_target:.0f}°C），所有風扇與馬達已自動關閉。",
                            "default",
                        )
                        self._state_dirty = True
                elif self.phase == "ROASTING":
                    self.elapsed_sec += wall_dt
                    self._bt_window.append((self.elapsed_sec, self.telemetry.bt))
                    self._bt_window = [p for p in self._bt_window if self.elapsed_sec - p[0] <= 40.0]
                    self._current_ror = self._compute_ror()
                    self._update_auto_tp(self.elapsed_sec, self.telemetry.bt)
                    if self.auto_schedule and self.telemetry.connected:
                        await asyncio.to_thread(self._apply_auto_schedule)
                    if (
                        self.telemetry.connected
                        and not self._auto_cooled_198
                        and self.elapsed_sec >= 60.0
                        and self.telemetry.bt >= 198.0
                    ):
                        self._auto_cooled_198 = True
                        if self.telemetry.cool == 0:
                            await asyncio.to_thread(self.driver.set_cool, 100)
                    self._record_sample(int(round(self.elapsed_sec)))
                else:
                    self._bt_window.append((now, self.telemetry.bt))
                    self._bt_window = [p for p in self._bt_window if now - p[0] <= 20.0]
                    self._current_ror = self._compute_ror()

                # Push telemetry to Cloud: 1Hz when active, every 3s when IDLE (or immediately when dirty)
                push_interval = 1.0 if self.phase != "IDLE" else 3.0
                if self._cloud_connected and (self._state_dirty or (now - self._last_state_push_wall) >= push_interval):
                    self._last_state_push_wall = now
                    include_all = self._state_dirty and len(self.samples) > 0
                    self._state_dirty = False
                    self._enqueue_msg({
                        "type": "bridge_state",
                        "state": self.build_state_payload(include_samples=include_all),
                    })
            except Exception as exc:
                print(f"[bridge] hardware_loop error: {exc}", flush=True)
            await asyncio.sleep(1.0)

    # ---- Outbound Cloudflare WSS Connection Loop ----
    async def cloud_loop(self) -> None:
        if not BRIDGE_TOKEN:
            print("[bridge] FATAL: ROASTER_BRIDGE_TOKEN is not set!", flush=True)
            sys.exit(1)

        backoff = 2.0
        while True:
            try:
                print(f"[bridge] Connecting to {CLOUD_WS_URL} ...", flush=True)
                headers = {"Authorization": f"Bearer {BRIDGE_TOKEN}"}
                async with websockets.connect(
                    CLOUD_WS_URL,
                    additional_headers=headers,
                    ping_interval=None,  # We send JSON {"type":"ping"} for DO Hibernation auto-response
                    close_timeout=5,
                    max_size=4 * 1024 * 1024,
                ) as ws:
                    self._ws = ws
                    self._cloud_connected = True
                    self._disconnected_since_wall = None
                    self._disconnect_estop_fired = False
                    backoff = 2.0
                    print("[bridge] Connected to Cloudflare RoasterHub!", flush=True)

                    # Send hello with full current state (preserves mid-roast recovery!)
                    hello = {
                        "type": "bridge_hello",
                        "device_id": self.device_id,
                        "hostname": self.hostname,
                        "port": SERIAL_PORT,
                        "version": "2.0.0",
                        **self.build_state_payload(include_samples=True),
                    }
                    await ws.send(json.dumps(hello, ensure_ascii=False))

                    # Flush any spooled completed roasts
                    for rec in list(self._pending_roasts):
                        await ws.send(json.dumps({"type": "roast_completed", **rec}, ensure_ascii=False))

                    async def sender() -> None:
                        last_ping = time.monotonic()
                        while True:
                            try:
                                msg = await asyncio.wait_for(self._outbound_queue.get(), timeout=5.0)
                                await ws.send(json.dumps(msg, ensure_ascii=False))
                            except asyncio.TimeoutError:
                                pass
                            now_p = time.monotonic()
                            if now_p - last_ping >= 25.0:
                                last_ping = now_p
                                await ws.send('{"type":"ping"}')

                    async def receiver() -> None:
                        async for raw in ws:
                            if not isinstance(raw, str):
                                continue
                            try:
                                msg = json.loads(raw)
                            except Exception:
                                continue
                            mtype = msg.get("type")
                            if mtype == "pong":
                                continue
                            if mtype == "sync_session" and isinstance(msg.get("payload"), dict):
                                await asyncio.to_thread(self.apply_session_sync, msg["payload"])
                            elif mtype == "roast_saved_ack":
                                req_id = msg.get("request_id")
                                if req_id:
                                    self._pending_roasts = [
                                        r for r in self._pending_roasts if r.get("request_id") != req_id
                                    ]
                                    self._save_spool()
                                    print(f"[bridge] Cloud confirmed roast saved: #{msg.get('roast_id')}", flush=True)
                            elif mtype == "cmd":
                                cmd_id = msg.get("cmd_id", "")
                                action = str(msg.get("action", ""))
                                payload = msg.get("payload") or {}
                                try:
                                    data = await asyncio.to_thread(self.execute_command, action, payload)
                                    await ws.send(json.dumps({
                                        "type": "cmd_ack",
                                        "cmd_id": cmd_id,
                                        "ok": True,
                                        "data": data,
                                    }, ensure_ascii=False))
                                    # Immediately push fresh state after command
                                    await ws.send(json.dumps({
                                        "type": "bridge_state",
                                        "state": self.build_state_payload(include_samples=(action in ("reset", "event"))),
                                    }, ensure_ascii=False))
                                except Exception as exc:
                                    await ws.send(json.dumps({
                                        "type": "cmd_ack",
                                        "cmd_id": cmd_id,
                                        "ok": False,
                                        "error": str(exc),
                                    }, ensure_ascii=False))

                    send_task = asyncio.create_task(sender())
                    recv_task = asyncio.create_task(receiver())
                    done, pending = await asyncio.wait(
                        [send_task, recv_task], return_when=asyncio.FIRST_COMPLETED
                    )
                    for t in pending:
                        t.cancel()
                    for t in done:
                        exc = t.exception()
                        if exc:
                            raise exc
            except Exception as exc:
                print(f"[bridge] Cloud WS disconnected: {exc}. Reconnecting in {backoff:.0f}s...", flush=True)
            finally:
                self._ws = None
                self._cloud_connected = False
                if self._disconnected_since_wall is None:
                    self._disconnected_since_wall = time.monotonic()

            await asyncio.sleep(backoff)
            backoff = min(15.0, backoff * 1.5)

    async def run(self) -> None:
        hw_task = asyncio.create_task(self.hardware_loop())
        cloud_task = asyncio.create_task(self.cloud_loop())
        await asyncio.gather(hw_task, cloud_task)


def main() -> None:
    bridge = RoasterBridge()

    def _handle_sig(_sig: int, _frame: Any) -> None:
        print("[bridge] Shutting down cleanly...", flush=True)
        try:
            bridge.driver.disconnect()
        except Exception:
            pass
        sys.exit(0)

    signal.signal(signal.SIGTERM, _handle_sig)
    signal.signal(signal.SIGINT, _handle_sig)
    asyncio.run(bridge.run())


if __name__ == "__main__":
    main()
