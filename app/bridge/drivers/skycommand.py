from __future__ import annotations

import threading
import time
from collections import deque
from typing import Deque, Dict, List, Optional

import serial

from .base import BaseRoasterDriver, RoasterTelemetry


class SkyCommandHardwareDriver(BaseRoasterDriver):
    """
    Production hardware driver for Skywalker Roaster TC4 控制器 (主啟科技控制器 / SkyCommand TC4 protocol).
    Communicates over USB serial (/dev/ttyUSB0, 115200 8N1).

    Key hardware findings verified directly against TC4 控制器:
    - TC4 控制器's Arduino main loop takes ~300-400ms (pulseIn RX + bit-banged TX), so commands sent
      closer than ~450ms can concatenate in UART RX buffer and get dropped by Serial.readString().
    - TC4 控制器 supports: READ, UNITS;C, CHAN;1200, OT1;<0-100>, OT2;<0-100>, DRUM;<0|100>,
      FILTER;<0-100>, COOL;<0-100>, OFF (no semicolon).
    - TC4 控制器 does NOT act on the literal 'ESTOP' command, so estop() explicitly executes
      verified OT1;0 + OT2;100 (+ COOL;100) with READ-back confirmation retries!
    """

    mode = "hardware"
    SOFTWARE_MAX_TEMP_C = 255.0
    CMD_PACING_SEC = 0.48
    MAX_RETRIES = 3
    MAX_CONSECUTIVE_READ_FAILURES = 3

    def __init__(self, port: str = "/dev/ttyUSB0", baudrate: int = 115200) -> None:
        self._port = port
        self._baudrate = baudrate
        self._lock = threading.Lock()
        self._ser: Optional[serial.Serial] = None
        self._last_cmd_wall = 0.0
        self._txrx_log: Deque[Dict[str, str]] = deque(maxlen=50)
        self._consecutive_read_failures: int = 0
        self.overtemp_tripped: bool = False
        self.overtemp_bt: float = 0.0
        self._state = RoasterTelemetry(
            connected=False,
            mode=self.mode,
            port=port,
            bt=0.0,
            et=0.0,
        )

    def consume_overtemp_trip(self) -> Optional[float]:
        with self._lock:
            if not self.overtemp_tripped:
                return None
            bt = self.overtemp_bt
            self.overtemp_tripped = False
            self.overtemp_bt = 0.0
            return bt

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
                    timeout=1.2,
                    write_timeout=0.8,
                )
                # CH340 Arduino resets on open; wait for bootloader
                time.sleep(2.3)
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
                self._consecutive_read_failures = 0
                self.overtemp_tripped = False
                self.overtemp_bt = 0.0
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
                    time.sleep(0.45)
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

    def _read_locked(self, log_rx: bool = False, check_overtemp: bool = True) -> bool:
        if not self._ser or not self._ser.is_open:
            self._state.connected = False
            return False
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
                    self._consecutive_read_failures = 0
                    self._state.et = round(et, 2)
                    self._state.bt = round(bt, 2)
                    self._state.heat = heat
                    self._state.vent = vent
                    self._state.connected = True
                    self._state.last_error = ""
                    if log_rx:
                        self._log("RX", f"BT={bt:.1f}°C H={heat}% V={vent}%")

                    # Software over-temperature safety guard
                    if check_overtemp and bt >= self.SOFTWARE_MAX_TEMP_C and heat > 0:
                        self.overtemp_tripped = True
                        self.overtemp_bt = round(bt, 2)
                        self._log("ERR", f"安全保護觸發：豆溫達 {bt:.1f}°C，自動執行急停！")
                        self._estop_locked()
                        self._state.last_error = (
                            f"安全保護觸發：豆溫達 {bt:.1f}°C，已自動急停！"
                        )
                    return True
            self._consecutive_read_failures += 1
            self._state.last_error = f"TC4 控制器未回傳有效數據 ({line!r})"
            if self._consecutive_read_failures >= self.MAX_CONSECUTIVE_READ_FAILURES:
                self._state.connected = False
                self._log(
                    "ERR",
                    f"連續 {self._consecutive_read_failures} 次讀取無效，判定 TC4 控制器離線",
                )
            return False
        except Exception as exc:
            self._consecutive_read_failures += 1
            self._state.last_error = f"讀取錯誤: {exc}"
            self._state.connected = False
            self._log("ERR", self._state.last_error)
            return False

    def read(self) -> RoasterTelemetry:
        with self._lock:
            self._read_locked(log_rx=False)
            return RoasterTelemetry(**self._state.to_dict())

    def set_heat(self, value: int) -> None:
        val = max(0, min(100, int(value)))
        with self._lock:
            for attempt in range(self.MAX_RETRIES):
                self._send_raw_locked(f"OT1;{val}")
                if self._read_locked(log_rx=(attempt == 0)):
                    if self._state.heat == val:
                        return
                self._log("ERR", f"OT1;{val} 重試 ({attempt + 1}/{self.MAX_RETRIES})")
            self._state.heat = val

    def set_vent(self, value: int) -> None:
        val = max(0, min(100, int(value)))
        with self._lock:
            for attempt in range(self.MAX_RETRIES):
                self._send_raw_locked(f"OT2;{val}")
                if self._read_locked(log_rx=(attempt == 0)):
                    if self._state.vent == val:
                        return
                self._log("ERR", f"OT2;{val} 重試 ({attempt + 1}/{self.MAX_RETRIES})")
            self._state.vent = val

    def set_drum(self, on: bool) -> None:
        val = 100 if on else 0
        with self._lock:
            self._send_raw_locked(f"DRUM;{val}")
            self._state.drum = val

    def set_filter(self, value: int) -> None:
        # Official TC4 控制器 (.aset) spec uses binary FILTER;1 (ON) / FILTER;0 (OFF), never 100!
        cmd_val = 1 if int(value) > 0 else 0
        with self._lock:
            self._send_raw_locked(f"FILTER;{cmd_val}")
            self._state.filter_fan = 100 if cmd_val else 0

    def set_cool(self, value: int) -> None:
        # Official TC4 控制器 (.aset) spec uses binary COOL;100 (ON) / COOL;0 (OFF)
        cmd_val = 100 if int(value) > 0 else 0
        with self._lock:
            self._send_raw_locked(f"COOL;{cmd_val}")
            self._state.cool = cmd_val

    def _estop_locked(self) -> None:
        """TC4 控制器 ignores literal ESTOP, so enforce verified OT1;0 + OT2;100 + COOL;100."""
        for attempt in range(self.MAX_RETRIES):
            self._send_raw_locked("OT1;0")
            self._send_raw_locked("OT2;100")
            if self._read_locked(log_rx=True, check_overtemp=False):
                if self._state.heat == 0 and self._state.vent == 100:
                    break
            self._log("ERR", f"ESTOP 確認重試 ({attempt + 1}/{self.MAX_RETRIES})")
        self._send_raw_locked("COOL;100")
        self._state.heat = 0
        self._state.vent = 100
        self._state.cool = 100

    def estop(self) -> None:
        with self._lock:
            self._estop_locked()

    def power_off(self) -> None:
        with self._lock:
            ok = False
            for attempt in range(self.MAX_RETRIES):
                self._send_raw_locked("OFF")
                if self._read_locked(log_rx=True):
                    if self._state.heat == 0 and self._state.vent == 0:
                        ok = True
                        break
                self._log("ERR", f"OFF 確認重試 ({attempt + 1}/{self.MAX_RETRIES})")
            if not ok:
                # Explicit fallback zeroing of all channels
                self._send_raw_locked("OT1;0")
                self._send_raw_locked("OT2;0")
                self._send_raw_locked("DRUM;0")
                self._send_raw_locked("FILTER;0")
                self._send_raw_locked("COOL;0")
                self._read_locked(log_rx=True)
            self._state.heat = 0
            self._state.vent = 0
            self._state.drum = 0
            self._state.filter_fan = 0
            self._state.cool = 0
