#!/usr/bin/env python3
"""
Launcher for Skywalker Black Knight Roaster Web Console.
- Starts at port 8600 (configurable via ROASTER_BASE_PORT).
- If the port is occupied, increments by +100 (8600 -> 8700 -> 8800 ...) until a free port is found.
- Persists the selected port to data/active_port and updates Avahi service advertisement if writable.
"""

from __future__ import annotations

import os
import socket
import sys
from pathlib import Path

import uvicorn

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = APP_DIR / "data"
AVAHI_SERVICE_PATH = Path("/etc/avahi/services/roaster-console.service")


def get_device_id() -> str:
    for p in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            val = Path(p).read_text(encoding="utf-8").strip()
            if val:
                return val[:12]
        except Exception:
            pass
    return socket.gethostname()


def is_port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


def pick_available_port(host: str, base_port: int = 8600, step: int = 100) -> int:
    port = base_port
    while port <= 65500:
        if is_port_free(host, port):
            return port
        print(f"[roaster-console] Port {port} is in use, trying {port + step}...", flush=True)
        port += step
    raise RuntimeError(f"找不到可用連接埠 (起始 {base_port}, 步進 +{step})")


def update_avahi_service_file(port: int) -> None:
    """Update mDNS/DNS-SD service XML with active port & stable device_id (best-effort)."""
    device_id = get_device_id()
    xml = f"""<?xml version="1.0" standalone='no'?>
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<service-group>
  <name replace-wildcards="yes">Skywalker Roaster Console (%h)</name>
  <service>
    <type>_http._tcp</type>
    <port>{port}</port>
    <txt-record>path=/</txt-record>
    <txt-record>device_id={device_id}</txt-record>
    <txt-record>app=skywalker-roaster</txt-record>
  </service>
  <service>
    <type>_roaster._tcp</type>
    <port>{port}</port>
    <txt-record>device_id={device_id}</txt-record>
    <txt-record>hostname={socket.gethostname()}.local</txt-record>
  </service>
</service-group>
"""
    try:
        if AVAHI_SERVICE_PATH.parent.exists():
            AVAHI_SERVICE_PATH.write_text(xml, encoding="utf-8")
    except PermissionError:
        # Non-root user if file wasn't chowned to jonas; ignore silently
        pass
    except Exception as exc:
        print(f"[roaster-console] Avahi XML update skipped: {exc}", flush=True)


def main() -> None:
    host = os.environ.get("ROASTER_HOST", "0.0.0.0")
    base_port = int(os.environ.get("ROASTER_BASE_PORT", "8600"))
    step = int(os.environ.get("ROASTER_PORT_STEP", "100"))

    port = pick_available_port(host, base_port=base_port, step=step)
    os.environ["ROASTER_ACTIVE_PORT"] = str(port)

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    (DATA_DIR / "active_port").write_text(str(port), encoding="utf-8")
    update_avahi_service_file(port)

    hostname = socket.gethostname()
    print(
        f"[roaster-console] Starting on http://{hostname}.local:{port} (0.0.0.0:{port}, device_id={get_device_id()})",
        flush=True,
    )

    sys.path.insert(0, str(APP_DIR))
    uvicorn.run(
        "backend.main:app",
        host=host,
        port=port,
        log_level="info",
    )


if __name__ == "__main__":
    main()
