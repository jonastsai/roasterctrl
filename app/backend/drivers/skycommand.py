from __future__ import annotations

import threading
import time
from collections import deque
from typing import Deque, Dict, List, Optional

import serial

from .base import BaseRoasterDriver, RoasterTelemetry


class SkyCommandHardwareDriver(BaseRoasterDriver):
    """
    Real hardware driver for Skywalker Roaster Module B (主啟科技控制器 / SkyCommand TC4 protocol).
    Communicates over USB serial (/dev/ttyUSB0, 115200 8N1).
    - Adds 150ms command pacing so Arduino Serial.readString() never merges consecutive commands.
    - Sends OFF on connect/disconnect so actuators always start/end safely at 0%.
    - Includes software over-temp guard (255°C auto ESTOP) on top of Module B's 300°C / 10s watchdog.
    """

    mode = "hardware"
    SOFTWARE_MAX_TEMP_C = 255.0
    CMD_PACING_SEC = 0.16

    def __init__(self, port: str = "/dev/ttyUSB0", baudrate: int = 115200) -> None:
        self._port = port
        self._baudrate = baudrate
        self._lock = threading.Lock()
        self._ser: Optional[serial.Serial] = None
        self._last_cmd_wall = 0.0
        self._txrx_log: Deque[Dict[str, str]] = deque(maxlen=40)
        self._state = RoasterTelemetry(
            connected=False,
            mode=self.mode,
            port=port,
            bt=0.0,
            et=0.0,
        )

    def _log(self, direction: str, text: str) -> None:
        ts = time.strftime("%H:%M:%S")
        self._txrx_log.append({"ts": ts, "dir": direction, "text": text})

    def get_comm_log(self) -> List[Dict[str, str]]:
        with self._lock:
            return list(self._txrx_log)

    def connect(self) -> None:
        with self._lock:
            if self._ser and self._ser.is_open:
                self._state.connected = True
                return
            try:
                ser = serial.Serial(
                    port=self._port,
                    baudrate=self._baudrate,
                    timeout=1.0,
                    write_timeout=0.8,
                )
                # CH340 Arduino resets on open; wait for bootloader
                time.sleep(2.2)
                ser.reset_input_buffer()
                self._ser = ser
                self._last_cmd_wall = 0.0

                self._send_raw_locked("UNITS;C", record=True)
                self._send_raw_locked("CHAN;1200", record=True)
                chan_resp = ser.readline().decode("ascii", errors="ignore").strip()
                if chan_resp:
                    self._log("RX", chan_resp)

                # Ensure machine starts completely OFF on connect
                self._send_raw_locked("OFF", record=True)
                self._state.heat = 0
                self._state.vent = 0
                self._state.drum = 0
                self._state.filter_fan = 0
                self._state.cool = 0
                self._state.connected = True
                self._state.last_error = ""
            except Exception as exc:
                self._ser = None
                self._state.connected = False
                self._state.last_error = f"實體烘豆機連線失敗 ({self._port}): {exc}"
                self._log("ERR", self._state.last_error)
                raise

    def disconnect(self) -> None:
        with self._lock:
            if self._ser:
                try:
                    self._send_raw_locked("OFF", record=True)
                    time.sleep(0.12)
                except Exception:
                    pass
                try:
                    self._ser.close()
                except Exception:
                    pass
                self._ser = None
            self._state.connected = False

    def _send_raw_locked(self, cmd: str, record: bool = True) -> None:
        if not self._ser or not self._ser.is_open:
            raise RuntimeError("序列埠未連線")
        elapsed = time.monotonic() - self._last_cmd_wall
        if elapsed < self.CMD_PACING_SEC:
            time.sleep(self.CMD_PACING_SEC - elapsed)
        payload = cmd.strip()
        self._ser.write((payload + "\n").encode("ascii"))
        self._ser.flush()
        self._last_cmd_wall = time.monotonic()
        if record:
            self._log("TX", payload)

    def read(self) -> RoasterTelemetry:
        with self._lock:
            if not self._ser or not self._ser.is_open:
                self._state.connected = False
                return RoasterTelemetry(**self._state.to_dict())
            try:
                self._ser.reset_input_buffer()
                self._send_raw_locked("READ", record=False)
                line = self._ser.readline().decode("ascii", errors="ignore").strip()
                if line and "," in line:
                    parts = [p.strip() for p in line.split(",")]
                    if len(parts) >= 5:
                        et = float(parts[1])
                        bt = float(parts[2])
                        heat = int(float(parts[3]))
                        vent = int(float(parts[4]))
                        self._state.et = round(et, 2)
                        self._state.bt = round(bt, 2)
                        self._state.heat = heat
                        self._state.vent = vent
                        self._state.connected = True
                        self._state.last_error = ""

                        # Software over-temperature safety guard
                        if bt >= self.SOFTWARE_MAX_TEMP_C and heat > 0:
                            self._send_raw_locked("ESTOP", record=True)
                            self._state.heat = 0
                            self._state.vent = 100
                            self._state.last_error = (
                                f"安全保護觸發：豆溫達 {bt:.1f}°C，已自動急停！"
                            )
                            self._log("ERR", self._state.last_error)
                else:
                    self._state.last_error = f"模組 B 未回傳有效數據 ({line!r})"
            except Exception as exc:
                self._state.last_error = f"讀取錯誤: {exc}"
                self._state.connected = False
                self._log("ERR", self._state.last_error)
            return RoasterTelemetry(**self._state.to_dict())

    def set_heat(self, value: int) -> None:
        val = max(0, min(100, int(value)))
        with self._lock:
            self._send_raw_locked(f"OT1;{val}")
            self._state.heat = val

    def set_vent(self, value: int) -> None:
        val = max(0, min(100, int(value)))
        with self._lock:
            self._send_raw_locked(f"OT2;{val}")
            self._state.vent = val

    def set_drum(self, on: bool) -> None:
        val = 100 if on else 0
        with self._lock:
            self._send_raw_locked(f"DRUM;{val}")
            self._state.drum = val

    def set_filter(self, value: int) -> None:
        val = max(0, min(100, int(value)))
        with self._lock:
            self._send_raw_locked(f"FILTER;{val}")
            self._state.filter_fan = val

    def set_cool(self, value: int) -> None:
        val = max(0, min(100, int(value)))
        with self._lock:
            self._send_raw_locked(f"COOL;{val}")
            self._state.cool = val

    def estop(self) -> None:
        with self._lock:
            self._send_raw_locked("ESTOP")
            self._state.heat = 0
            self._state.vent = 100

    def power_off(self) -> None:
        with self._lock:
            self._send_raw_locked("OFF")
            self._state.heat = 0
            self._state.vent = 0
            self._state.drum = 0
            self._state.filter_fan = 0
            self._state.cool = 0
