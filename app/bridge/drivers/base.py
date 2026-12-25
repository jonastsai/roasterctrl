from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, asdict
from typing import Dict, Any


@dataclass
class RoasterTelemetry:
    connected: bool = False
    mode: str = "simulator"  # "simulator" | "hardware"
    port: str = "/dev/ttyUSB0"
    bt: float = 24.0         # Bean Temperature (°C)
    et: float = 24.0         # Environment / Secondary Temperature (°C)
    heat: int = 0            # OT1: 0-100%
    vent: int = 0            # OT2: 0-100%
    drum: int = 0            # DRUM: 0 or 100
    filter_fan: int = 0      # FILTER: 0-100%
    cool: int = 0            # COOL: 0-100%
    sim_speed: float = 1.0   # Simulator time multiplier
    last_error: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class BaseRoasterDriver(ABC):
    """Abstract interface for both Simulator and real SkyCommand / TC4 控制器 hardware."""

    mode: str = "base"

    @abstractmethod
    def connect(self) -> None:
        ...

    @abstractmethod
    def disconnect(self) -> None:
        ...

    @abstractmethod
    def read(self) -> RoasterTelemetry:
        ...

    @abstractmethod
    def set_heat(self, value: int) -> None:
        ...

    @abstractmethod
    def set_vent(self, value: int) -> None:
        ...

    @abstractmethod
    def set_drum(self, on: bool) -> None:
        ...

    @abstractmethod
    def set_filter(self, value: int) -> None:
        ...

    @abstractmethod
    def set_cool(self, value: int) -> None:
        ...

    @abstractmethod
    def estop(self) -> None:
        ...

    @abstractmethod
    def power_off(self) -> None:
        ...

    # Optional simulator hooks (no-op on real hardware)
    def on_charge(self) -> None:
        pass

    def on_drop(self) -> None:
        pass

    def set_sim_speed(self, speed: float) -> None:
        pass

    def fast_preheat(self, target_temp: float) -> None:
        pass
