from __future__ import annotations

import math
import random
import threading
import time

from .base import BaseRoasterDriver, RoasterTelemetry


class SimulatorRoasterDriver(BaseRoasterDriver):
    """
    Realistic Skywalker V1 (黑武士 1000W 碳纖維紅外線滾筒烘豆機) thermal physics simulator.
    Models drum/heater thermal mass, bean thermal mass, probe inertia (realistic Turning Point),
    endothermic moisture drying, exothermic first crack, airflow cooling, and time acceleration.
    """

    mode = "simulator"

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._connected = False
        self._ambient = 24.0

        # Physical state
        self._drum_temp = self._ambient
        self._bean_temp = self._ambient
        self._probe_temp = self._ambient
        self._beans_loaded = False

        # Actuators
        self._heat = 0        # 0-100
        self._vent = 0        # 0-100
        self._drum = 0        # 0 or 100
        self._filter_fan = 0  # 0-100
        self._cool = 0        # 0-100

        # Simulation timing
        self._sim_speed = 1.0  # 1x, 2x, 5x, 10x
        self._last_wall = time.monotonic()

    def connect(self) -> None:
        with self._lock:
            self._connected = True
            self._last_wall = time.monotonic()

    def disconnect(self) -> None:
        with self._lock:
            self._connected = False

    def set_sim_speed(self, speed: float) -> None:
        with self._lock:
            self._step_locked()
            self._sim_speed = max(1.0, min(20.0, float(speed)))

    def fast_preheat(self, target_temp: float) -> None:
        """Instantly bring the simulated drum to target charge temperature for quick testing."""
        with self._lock:
            t = max(self._ambient, min(230.0, float(target_temp)))
            self._beans_loaded = False
            self._drum_temp = t + 4.0
            self._probe_temp = t
            self._bean_temp = self._ambient
            self._drum = 100
            self._heat = 35
            self._vent = 20
            self._cool = 0
            self._last_wall = time.monotonic()

    def on_charge(self) -> None:
        with self._lock:
            self._step_locked()
            self._beans_loaded = True
            self._bean_temp = self._ambient + 2.0
            # Opening hopper & dropping 350g room-temp beans drops drum air slightly
            self._drum_temp = max(self._ambient + 20.0, self._drum_temp - 14.0)
            self._cool = 0
            if self._drum == 0:
                self._drum = 100

    def on_drop(self) -> None:
        with self._lock:
            self._step_locked()
            self._beans_loaded = False

    def _step_locked(self) -> None:
        now = time.monotonic()
        wall_dt = now - self._last_wall
        self._last_wall = now
        if wall_dt <= 0:
            return
        # Cap wall_dt in case system slept
        sim_dt = min(wall_dt, 2.0) * self._sim_speed

        # Sub-step in <= 0.5s increments for numerical stability
        n_steps = max(1, int(math.ceil(sim_dt / 0.5)))
        dt = sim_dt / n_steps

        for _ in range(n_steps):
            self._integrate(dt)

    def _integrate(self, dt: float) -> None:
        amb = self._ambient
        heat = self._heat
        vent = self._vent
        cool = self._cool

        # Heater power input calibrated for Skywalker 1000W IR + ~350g bean thermal mass
        heater_input = heat * 0.0365

        # Ambient + vent convective heat loss from drum
        vent_loss_rate = 0.0052 + (vent / 100.0) * 0.0062 + (cool / 100.0) * 0.018
        drum_loss = (self._drum_temp - amb) * vent_loss_rate

        if not self._beans_loaded:
            # Empty drum heating / cooling (24C -> 200C in ~3 min at 85% heat)
            d_drum = (heater_input - drum_loss) * 0.45
            self._drum_temp = max(amb, min(285.0, self._drum_temp + d_drum * dt))
            self._probe_temp += (self._drum_temp - self._probe_temp) * (dt / 5.0)
            self._bean_temp = amb
        else:
            # Heat transfer from drum/IR to beans (stronger when drum is spinning)
            agitation = 1.0 if self._drum > 0 else 0.55
            k_transfer = 0.0064 * agitation
            q_to_beans = (self._drum_temp - self._bean_temp) * k_transfer

            # Endothermic drying dip around 100-150°C (moisture evaporation)
            drying_endo = 0.0
            if 95.0 < self._bean_temp < 155.0:
                drying_endo = 0.036 * math.sin(math.pi * (self._bean_temp - 95.0) / 60.0)

            # Mild exothermic release around First Crack (192-208°C)
            fc_exo = 0.0
            if 192.0 < self._bean_temp < 210.0:
                fc_exo = 0.042 * math.exp(-((self._bean_temp - 198.5) ** 2) / 22.0)

            # Direct IR radiant heating reaches beans directly
            ir_direct = heater_input * 0.095

            # Convective cooling on beans when vent is high
            bean_vent_cool = (self._bean_temp - amb) * (vent / 100.0) * 0.0011

            # Drum energy balance (beans absorb energy from drum)
            d_drum = (heater_input * 0.90 - drum_loss - q_to_beans * 0.72) * 0.36
            self._drum_temp = max(amb, min(295.0, self._drum_temp + d_drum * dt))

            # Bean thermal balance
            d_bean = (q_to_beans * 0.80 + ir_direct - drying_endo + fc_exo - bean_vent_cool) * 0.52
            self._bean_temp = max(amb, min(255.0, self._bean_temp + d_bean * dt))

            # Probe reads bean mass mostly (84%) + drum air radiation (16%), with realistic thermal lag
            target_probe = 0.84 * self._bean_temp + 0.16 * self._drum_temp
            self._probe_temp += (target_probe - self._probe_temp) * (dt / 34.0)

    def read(self) -> RoasterTelemetry:
        with self._lock:
            self._step_locked()
            noise_bt = random.uniform(-0.07, 0.07)
            noise_et = random.uniform(-0.10, 0.10)
            bt = round(max(self._ambient - 1.0, self._probe_temp + noise_bt), 2)
            et = round(max(self._ambient - 1.0, self._drum_temp + noise_et), 2)
            return RoasterTelemetry(
                connected=self._connected,
                mode=self.mode,
                port="SIMULATOR",
                bt=bt,
                et=et,
                heat=self._heat,
                vent=self._vent,
                drum=self._drum,
                filter_fan=self._filter_fan,
                cool=self._cool,
                sim_speed=self._sim_speed,
                last_error="",
            )

    def set_heat(self, value: int) -> None:
        with self._lock:
            self._step_locked()
            self._heat = max(0, min(100, int(value)))

    def set_vent(self, value: int) -> None:
        with self._lock:
            self._step_locked()
            self._vent = max(0, min(100, int(value)))

    def set_drum(self, on: bool) -> None:
        with self._lock:
            self._step_locked()
            self._drum = 100 if on else 0

    def set_filter(self, value: int) -> None:
        with self._lock:
            self._step_locked()
            self._filter_fan = max(0, min(100, int(value)))

    def set_cool(self, value: int) -> None:
        with self._lock:
            self._step_locked()
            self._cool = max(0, min(100, int(value)))

    def estop(self) -> None:
        with self._lock:
            self._step_locked()
            self._heat = 0
            self._vent = 100

    def power_off(self) -> None:
        with self._lock:
            self._step_locked()
            self._heat = 0
            self._vent = 0
            self._drum = 0
            self._filter_fan = 0
            self._cool = 0
