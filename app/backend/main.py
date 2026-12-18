from __future__ import annotations

import asyncio
import json
import os
import socket
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .profiles import get_all_profiles, get_profile_by_id
from .session import RoastSessionManager
from .storage import RoastStorage, compose_bean_name

APP_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = APP_DIR / "frontend"
DATA_DIR = APP_DIR / "data"

storage = RoastStorage(DATA_DIR / "roasts.db")
manager = RoastSessionManager(
    storage=storage,
    serial_port=os.environ.get("ROASTER_SERIAL_PORT", "/dev/ttyUSB0"),
    default_mode=os.environ.get("ROASTER_DEFAULT_MODE", "hardware"),
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await manager.start()
    try:
        yield
    finally:
        await manager.stop()


app = FastAPI(
    title="黑武士烘豆機控制系統 (Skywalker Roaster Console)",
    version="1.2.0",
    lifespan=lifespan,
)


@app.middleware("http")
async def disable_frontend_cache(request, call_next):
    response = await call_next(request)
    p = request.url.path
    if p == "/" or p.startswith("/static/") or p in ("/manifest.json", "/sw.js"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


# ---- Request Schemas ----
class ControlCommand(BaseModel):
    heat: Optional[int] = Field(None, ge=0, le=100)
    vent: Optional[int] = Field(None, ge=0, le=100)
    drum: Optional[bool] = None
    filter_fan: Optional[int] = Field(None, ge=0, le=100)
    cool: Optional[int] = Field(None, ge=0, le=100)
    manual_override: bool = True


class ModeSwitchRequest(BaseModel):
    mode: str  # "simulator" | "hardware"
    port: Optional[str] = None


class PreheatRequest(BaseModel):
    target_temp: Optional[float] = Field(None, ge=60.0, le=230.0)


class SettingsRequest(BaseModel):
    preheat_target: Optional[float] = Field(None, ge=60.0, le=230.0)
    auto_schedule: Optional[bool] = None
    green_weight_g: Optional[float] = Field(None, ge=50.0, le=1000.0)
    green_bean_id: Optional[int] = None
    clear_green_bean_id: bool = False
    bean_country: Optional[str] = None
    bean_process: Optional[str] = None
    bean_farm: Optional[str] = None
    roast_level: Optional[str] = None
    ntfy_topic: Optional[str] = None


class SimConfigRequest(BaseModel):
    sim_speed: Optional[float] = Field(None, ge=1.0, le=20.0)
    fast_preheat_temp: Optional[float] = Field(None, ge=25.0, le=230.0)


class EventRequest(BaseModel):
    event: str
    auto_cool_on_drop: bool = True


class GhostRequest(BaseModel):
    source: str  # "preset" | "history" | "clear"
    id: Optional[str] = None


class SaveRoastRequest(BaseModel):
    title: Optional[str] = None
    bean_name: Optional[str] = None
    bean_country: Optional[str] = None
    bean_process: Optional[str] = None
    bean_farm: Optional[str] = None
    roast_level: Optional[str] = None
    green_weight_g: Optional[float] = None
    roasted_weight_g: Optional[float] = None
    notes: Optional[str] = None


# ---- Device Identity & Dual-NIC Awareness ----
def _get_device_id() -> str:
    for p in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            val = Path(p).read_text(encoding="utf-8").strip()
            if val:
                return val[:12]
        except Exception:
            pass
    return socket.gethostname()


def _get_network_interfaces() -> List[Dict[str, str]]:
    """Return active non-loopback IPv4 interfaces (e.g. eth0 + wlan0) on this device."""
    out: List[Dict[str, str]] = []
    try:
        raw = subprocess.check_output(
            ["ip", "-j", "-4", "addr", "show", "up"],
            text=True,
            timeout=2,
        )
        for iface in json.loads(raw):
            name = iface.get("ifname", "")
            if not name or name == "lo" or name.startswith(("docker", "br-", "veth")):
                continue
            addrs = [a.get("local") for a in iface.get("addr_info", []) if a.get("family") == "inet"]
            if not addrs:
                continue
            kind = "wifi" if name.startswith("wl") else ("ethernet" if name.startswith(("eth", "en")) else "other")
            out.append({"name": name, "type": kind, "ip": addrs[0]})
    except Exception:
        pass
    return out


def _get_active_port() -> int:
    env_p = os.environ.get("ROASTER_ACTIVE_PORT")
    if env_p and env_p.isdigit():
        return int(env_p)
    try:
        return int((DATA_DIR / "active_port").read_text(encoding="utf-8").strip())
    except Exception:
        return 8600


@app.get("/api/device")
async def get_device_info() -> Dict[str, Any]:
    hostname = socket.gethostname()
    mdns_host = f"{hostname}.local"
    port = _get_active_port()
    ifaces = _get_network_interfaces()
    has_eth = any(i["type"] == "ethernet" for i in ifaces)
    has_wifi = any(i["type"] == "wifi" for i in ifaces)
    return {
        "device_id": _get_device_id(),
        "hostname": hostname,
        "mdns_host": mdns_host,
        "port": port,
        "url": f"http://{mdns_host}:{port}",
        "interfaces": ifaces,
        "dual_link": has_eth and has_wifi,
    }


# ---- REST API ----
@app.get("/api/state")
async def get_state() -> Dict[str, Any]:
    return manager.get_snapshot(include_samples=True)


@app.post("/api/control")
async def set_control(cmd: ControlCommand) -> Dict[str, Any]:
    def _do() -> None:
        if cmd.manual_override and (cmd.heat is not None or cmd.vent is not None):
            if manager.phase == "ROASTING" and manager.auto_schedule:
                manager.auto_schedule = False
            elif manager.phase == "PREHEAT":
                manager.phase = "IDLE"
        if cmd.heat is not None:
            manager.driver.set_heat(cmd.heat)
        if cmd.vent is not None:
            manager.driver.set_vent(cmd.vent)
        if cmd.drum is not None:
            manager.driver.set_drum(cmd.drum)
        if cmd.filter_fan is not None:
            manager.driver.set_filter(cmd.filter_fan)
        if cmd.cool is not None:
            manager.driver.set_cool(cmd.cool)
        manager.telemetry = manager.driver.read()

    try:
        await asyncio.to_thread(_do)
        await manager.broadcast(include_samples=False)
        return manager.get_snapshot(include_samples=False)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/settings")
async def update_settings(req: SettingsRequest) -> Dict[str, Any]:
    if req.preheat_target is not None:
        manager.preheat_target = req.preheat_target
        manager.preheat_ready = False
    if req.auto_schedule is not None:
        manager.auto_schedule = req.auto_schedule
        if req.auto_schedule and manager.phase == "ROASTING":
            manager._last_applied_stage_idx = -1
            await asyncio.to_thread(manager._apply_auto_schedule)
    if req.green_weight_g is not None:
        manager.batch_meta["green_weight_g"] = req.green_weight_g
    if req.clear_green_bean_id:
        manager.batch_meta["green_bean_id"] = None
    elif req.green_bean_id is not None:
        manager.batch_meta["green_bean_id"] = req.green_bean_id
    if req.bean_country is not None:
        manager.batch_meta["bean_country"] = req.bean_country.strip()
    if req.bean_process is not None:
        manager.batch_meta["bean_process"] = req.bean_process.strip()
    if req.bean_farm is not None:
        manager.batch_meta["bean_farm"] = req.bean_farm.strip()
    if req.roast_level is not None:
        manager.batch_meta["roast_level"] = req.roast_level.strip()
    if any(v is not None for v in (req.bean_country, req.bean_process, req.bean_farm)):
        manager.batch_meta["bean_name"] = compose_bean_name(
            manager.batch_meta.get("bean_country", ""),
            manager.batch_meta.get("bean_process", ""),
            manager.batch_meta.get("bean_farm", ""),
        )
        # Persist newly saved tags so they appear next time user opens Edit Bean
        storage.add_bean_tags(
            country=req.bean_country or "",
            process=req.bean_process or "",
            farm=req.bean_farm or "",
        )
    # If this batch was already auto-saved on Drop, keep the saved record's bean/weight synced too!
    if manager.last_saved_roast_id is not None and any(
        v is not None for v in (req.bean_country, req.bean_process, req.bean_farm, req.roast_level, req.green_weight_g)
    ):
        storage.update_roast_meta(
            manager.last_saved_roast_id,
            {
                "bean_country": manager.batch_meta.get("bean_country", ""),
                "bean_process": manager.batch_meta.get("bean_process", ""),
                "bean_farm": manager.batch_meta.get("bean_farm", ""),
                "roast_level": manager.batch_meta.get("roast_level", ""),
                "green_weight_g": manager.batch_meta.get("green_weight_g", 350),
            },
        )
    if req.ntfy_topic is not None:
        manager.set_ntfy_topic(req.ntfy_topic)
    await manager.broadcast(include_samples=False)
    return manager.get_snapshot(include_samples=False)


class TestPushRequest(BaseModel):
    delay_sec: int = Field(0, ge=0, le=30)


@app.post("/api/notify/test")
async def test_push(req: Optional[TestPushRequest] = None) -> Dict[str, Any]:
    if not manager.ntfy_topic:
        raise HTTPException(status_code=400, detail="請先輸入 ntfy 推播頻道名稱")
    delay = req.delay_sec if req else 0
    if delay > 0:
        async def _delayed() -> None:
            await asyncio.sleep(delay)
            await asyncio.to_thread(
                manager.send_push_notification,
                "Drop Beans Test!",
                "黑武士背景推播實測成功！即使你在看 YouTube 或鎖屏，準備下豆時都會這樣通知你。",
                "urgent",
            )
        asyncio.create_task(_delayed())
        return {"ok": True, "scheduled_sec": delay}

    ok = await asyncio.to_thread(
        manager.send_push_notification,
        "Roaster Test",
        "黑武士烘豆控制台測試通知：收到這則訊息代表手機鎖屏推播已設定成功！",
        "high",
    )
    if not ok:
        raise HTTPException(status_code=500, detail="推播發送失敗，請確認 RPI 網路可連線 ntfy.sh")
    return {"ok": True}


class CooldownRequest(BaseModel):
    target_temp: float = Field(60.0, ge=35.0, le=90.0)


@app.post("/api/cooldown")
async def start_cooldown(req: Optional[CooldownRequest] = None) -> Dict[str, Any]:
    target = req.target_temp if req else 60.0
    snap = await asyncio.to_thread(manager.start_cooldown, target)
    await manager.broadcast(include_samples=False)
    return {"ok": True, "state": snap}


@app.post("/api/estop")
async def emergency_stop() -> Dict[str, Any]:
    def _do() -> None:
        manager.auto_schedule = False
        if manager.phase == "PREHEAT":
            manager.phase = "IDLE"
        manager.driver.estop()
        manager.telemetry = manager.driver.read()

    await asyncio.to_thread(_do)
    await manager.broadcast(include_samples=False)
    return {"ok": True, "state": manager.get_snapshot(include_samples=False)}


@app.post("/api/power_off")
async def power_off() -> Dict[str, Any]:
    def _do() -> None:
        manager.auto_schedule = False
        manager.driver.power_off()
        manager.telemetry = manager.driver.read()
        if manager.phase in ("PREHEAT", "COOLING", "COOLDOWN"):
            manager.phase = "IDLE"

    await asyncio.to_thread(_do)
    await manager.broadcast(include_samples=False)
    return {"ok": True, "state": manager.get_snapshot(include_samples=False)}


@app.post("/api/preheat")
async def start_preheat(req: Optional[PreheatRequest] = None) -> Dict[str, Any]:
    target = req.target_temp if req else None
    await asyncio.to_thread(manager.start_preheat, target)
    await manager.broadcast(include_samples=False)
    return manager.get_snapshot(include_samples=False)


@app.post("/api/event")
async def trigger_event(req: EventRequest) -> Dict[str, Any]:
    try:
        ev = await asyncio.to_thread(manager.mark_event, req.event, req.auto_cool_on_drop)
        await manager.broadcast(include_samples=True)
        return {"ok": True, "event": ev, "state": manager.get_snapshot(include_samples=True)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/reset")
async def reset_session() -> Dict[str, Any]:
    manager.reset_roast()
    await manager.broadcast(include_samples=True)
    return manager.get_snapshot(include_samples=True)


@app.post("/api/mode")
async def switch_mode(req: ModeSwitchRequest) -> Dict[str, Any]:
    try:
        snap = await asyncio.to_thread(manager.switch_mode, req.mode, req.port)
        await manager.broadcast(include_samples=True)
        return snap
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/reconnect")
async def reconnect_hw() -> Dict[str, Any]:
    try:
        snap = await asyncio.to_thread(manager.reconnect_hardware)
        await manager.broadcast(include_samples=True)
        return snap
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/sim")
async def configure_simulator(req: SimConfigRequest) -> Dict[str, Any]:
    if manager.driver.mode != "simulator":
        raise HTTPException(status_code=400, detail="目前非模擬模式")
    if req.sim_speed is not None:
        manager.driver.set_sim_speed(req.sim_speed)
    if req.fast_preheat_temp is not None:
        manager.preheat_target = req.fast_preheat_temp
        manager.driver.fast_preheat(req.fast_preheat_temp)
        manager.phase = "PREHEAT"
        manager.preheat_ready = True
    manager.telemetry = manager.driver.read()
    await manager.broadcast(include_samples=False)
    return manager.get_snapshot(include_samples=False)


# ---- Preset Profiles ----
@app.get("/api/profiles")
async def list_profiles() -> Dict[str, Any]:
    return {"profiles": get_all_profiles()}


@app.get("/api/profiles/{profile_id}")
async def get_profile(profile_id: str) -> Dict[str, Any]:
    p = get_profile_by_id(profile_id)
    if not p:
        raise HTTPException(status_code=404, detail="找不到指定的曲線")
    return p


@app.post("/api/ghost")
async def set_ghost(req: GhostRequest) -> Dict[str, Any]:
    if req.source == "clear":
        manager.clear_ghost()
    elif req.source == "preset" and req.id:
        g = manager.load_preset_ghost(req.id)
        if not g:
            raise HTTPException(status_code=404, detail="找不到預設曲線")
    elif req.source == "history" and req.id:
        g = manager.load_history_ghost(int(req.id))
        if not g:
            raise HTTPException(status_code=404, detail="找不到歷史紀錄")
    else:
        raise HTTPException(status_code=400, detail="無效的背景曲線參數")
    await manager.broadcast(include_samples=False)
    return manager.get_snapshot(include_samples=False)


class BatchCreateRequest(BaseModel):
    green_bean_id: Optional[int] = None
    bean_country: str = ""
    bean_process: str = ""
    bean_farm: str = ""
    green_weight_g: float = Field(350.0, ge=50.0, le=1000.0)
    profile_id: str = ""
    profile_name: str = ""
    roast_level: str = ""
    preheat_target: float = Field(200.0, ge=60.0, le=230.0)
    notes: str = ""


class BatchUpdateRequest(BaseModel):
    green_bean_id: Optional[int] = None
    bean_country: Optional[str] = None
    bean_process: Optional[str] = None
    bean_farm: Optional[str] = None
    green_weight_g: Optional[float] = Field(None, ge=50.0, le=1000.0)
    profile_id: Optional[str] = None
    profile_name: Optional[str] = None
    roast_level: Optional[str] = None
    preheat_target: Optional[float] = Field(None, ge=60.0, le=230.0)
    notes: Optional[str] = None
    status: Optional[str] = None


class BatchStartRequest(BaseModel):
    start_preheat: bool = True


class BatchMoveRequest(BaseModel):
    direction: str  # "up" | "down"


# ---- Roast Batch Queue API ----
@app.get("/api/batches")
async def list_batches() -> Dict[str, Any]:
    return {"batches": storage.list_batches(), "active_batch_id": manager.active_batch_id}


@app.post("/api/batches")
async def create_batch(req: BatchCreateRequest) -> Dict[str, Any]:
    data = req.model_dump()
    if data["profile_id"] and not data["profile_name"]:
        prof = get_profile_by_id(data["profile_id"])
        if prof:
            data["profile_name"] = prof["name"]
            if not data["roast_level"]:
                data["roast_level"] = prof["roast_level_label"]
    batch = storage.create_batch(data)
    await manager.broadcast(include_samples=False)
    return {"ok": True, "batch": batch}


@app.patch("/api/batches/{batch_id}")
async def update_batch(batch_id: int, req: BatchUpdateRequest) -> Dict[str, Any]:
    data = req.model_dump(exclude_none=True)
    if data.get("profile_id"):
        prof = get_profile_by_id(data["profile_id"])
        if prof:
            data["profile_name"] = prof["name"]
            if "roast_level" not in data:
                data["roast_level"] = prof["roast_level_label"]
    batch = storage.update_batch(batch_id, data)
    if not batch:
        raise HTTPException(status_code=404, detail="找不到指定的烘豆批次")
    await manager.broadcast(include_samples=False)
    return {"ok": True, "batch": batch}


@app.post("/api/batches/{batch_id}/duplicate")
async def duplicate_batch(batch_id: int) -> Dict[str, Any]:
    src = storage.get_batch(batch_id)
    if not src:
        raise HTTPException(status_code=404, detail="找不到指定的烘豆批次")
    copy_item = storage.create_batch({
        "green_bean_id": src.get("green_bean_id"),
        "bean_country": src["bean_country"],
        "bean_process": src["bean_process"],
        "bean_farm": src["bean_farm"],
        "green_weight_g": src["green_weight_g"],
        "profile_id": src["profile_id"],
        "profile_name": src["profile_name"],
        "roast_level": src["roast_level"],
        "preheat_target": src["preheat_target"],
        "notes": src["notes"],
    })
    await manager.broadcast(include_samples=False)
    return {"ok": True, "batch": copy_item}


@app.post("/api/batches/{batch_id}/move")
async def move_batch(batch_id: int, req: BatchMoveRequest) -> Dict[str, Any]:
    if req.direction not in ("up", "down"):
        raise HTTPException(status_code=400, detail="方向必須為 up 或 down")
    storage.move_batch(batch_id, req.direction)
    await manager.broadcast(include_samples=False)
    return {"ok": True, "batches": storage.list_batches()}


@app.post("/api/batches/{batch_id}/start")
async def start_batch(batch_id: int, req: Optional[BatchStartRequest] = None) -> Dict[str, Any]:
    do_preheat = req.start_preheat if req else True
    try:
        snap = await asyncio.to_thread(manager.load_batch, batch_id, do_preheat)
        await manager.broadcast(include_samples=True)
        return {"ok": True, "state": snap}
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.delete("/api/batches/{batch_id}")
async def delete_batch(batch_id: int) -> Dict[str, Any]:
    if manager.active_batch_id == batch_id:
        manager.active_batch_id = None
    ok = storage.delete_batch(batch_id)
    if not ok:
        raise HTTPException(status_code=404, detail="找不到指定的烘豆批次")
    await manager.broadcast(include_samples=False)
    return {"ok": True}


@app.post("/api/batches/clear_done")
async def clear_done_batches() -> Dict[str, Any]:
    removed = storage.clear_done_batches()
    await manager.broadcast(include_samples=False)
    return {"ok": True, "removed": removed}


# ---- Green Bean Inventory API ----
class GreenBeanCreateRequest(BaseModel):
    bean_country: str = ""
    bean_process: str = ""
    bean_farm: str = ""
    initial_weight_g: float = Field(990.0, ge=0.0, le=50000.0)
    remaining_weight_g: Optional[float] = Field(None, ge=0.0, le=50000.0)
    default_profile_id: str = ""
    purchase_date: str = ""
    notes: str = ""


class GreenBeanUpdateRequest(BaseModel):
    bean_country: Optional[str] = None
    bean_process: Optional[str] = None
    bean_farm: Optional[str] = None
    initial_weight_g: Optional[float] = Field(None, ge=0.0, le=50000.0)
    remaining_weight_g: Optional[float] = Field(None, ge=0.0, le=50000.0)
    default_profile_id: Optional[str] = None
    purchase_date: Optional[str] = None
    notes: Optional[str] = None
    archived: Optional[bool] = None


class GreenBeanAdjustRequest(BaseModel):
    delta_g: Optional[float] = None
    set_remaining_g: Optional[float] = Field(None, ge=0.0, le=50000.0)


class GreenBeanSelectRequest(BaseModel):
    apply_profile: bool = True


@app.get("/api/green_beans")
async def list_green_beans(in_stock_only: bool = False) -> Dict[str, Any]:
    all_beans = storage.list_green_beans(only_in_stock=False)
    beans = [b for b in all_beans if b["in_stock"]] if in_stock_only else all_beans
    in_stock_cnt = sum(1 for b in all_beans if b["in_stock"])
    total_rem_g = sum(float(b["remaining_weight_g"] or 0) for b in all_beans if b["in_stock"])
    return {
        "beans": beans,
        "in_stock_count": in_stock_cnt,
        "total_count": len(all_beans),
        "total_remaining_g": round(total_rem_g, 1),
    }


@app.post("/api/green_beans")
async def create_green_bean(req: GreenBeanCreateRequest) -> Dict[str, Any]:
    bean = storage.create_green_bean(req.model_dump())
    await manager.broadcast(include_samples=False)
    return {"ok": True, "bean": bean}


@app.patch("/api/green_beans/{bean_id}")
async def update_green_bean(bean_id: int, req: GreenBeanUpdateRequest) -> Dict[str, Any]:
    bean = storage.update_green_bean(bean_id, req.model_dump(exclude_none=True))
    if not bean:
        raise HTTPException(status_code=404, detail="找不到指定的生豆庫存")
    await manager.broadcast(include_samples=False)
    return {"ok": True, "bean": bean}


@app.post("/api/green_beans/{bean_id}/adjust")
async def adjust_green_bean(bean_id: int, req: GreenBeanAdjustRequest) -> Dict[str, Any]:
    bean = storage.adjust_green_bean_stock(
        bean_id,
        delta_g=req.delta_g,
        set_remaining_g=req.set_remaining_g,
    )
    if not bean:
        raise HTTPException(status_code=404, detail="找不到指定的生豆庫存")
    await manager.broadcast(include_samples=False)
    return {"ok": True, "bean": bean}


@app.post("/api/green_beans/{bean_id}/select")
async def select_green_bean_for_live(
    bean_id: int, req: Optional[GreenBeanSelectRequest] = None
) -> Dict[str, Any]:
    apply_profile = req.apply_profile if req else True
    try:
        snap = manager.select_green_bean(bean_id, apply_profile=apply_profile)
        await manager.broadcast(include_samples=False)
        return {"ok": True, "state": snap}
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.delete("/api/green_beans/{bean_id}")
async def delete_green_bean(bean_id: int) -> Dict[str, Any]:
    if manager.batch_meta.get("green_bean_id") == bean_id:
        manager.batch_meta["green_bean_id"] = None
    ok = storage.delete_green_bean(bean_id)
    if not ok:
        raise HTTPException(status_code=404, detail="找不到指定的生豆庫存")
    await manager.broadcast(include_samples=False)
    return {"ok": True}


# ---- Bean Suggestions & Tag Management ----
class DeleteTagRequest(BaseModel):
    kind: str  # "countries" | "processes" | "farms"
    value: str


@app.get("/api/beans/suggestions")
async def get_bean_suggestions() -> Dict[str, Any]:
    return storage.get_bean_suggestions()


@app.delete("/api/beans/tags")
async def delete_bean_tag(req: DeleteTagRequest) -> Dict[str, Any]:
    if req.kind not in ("countries", "processes", "farms"):
        raise HTTPException(status_code=400, detail="無效的標籤類型")
    storage.delete_bean_tag(req.kind, req.value)
    return {"ok": True, "suggestions": storage.get_bean_suggestions()}


# ---- Roast History ----
@app.get("/api/roasts")
async def list_roasts() -> Dict[str, Any]:
    return {"roasts": storage.list_roasts()}


@app.post("/api/roasts/save")
async def save_roast(req: SaveRoastRequest) -> Dict[str, Any]:
    if not manager.samples:
        raise HTTPException(status_code=400, detail="目前沒有可儲存的烘焙曲線資料")
    roast_id = manager.save_current_roast(req.model_dump(exclude_none=True))
    return {"ok": True, "id": roast_id}


@app.get("/api/roasts/{roast_id}")
async def get_roast(roast_id: int) -> Dict[str, Any]:
    roast = storage.get_roast(roast_id)
    if not roast:
        raise HTTPException(status_code=404, detail="找不到該筆烘焙紀錄")
    return roast


@app.patch("/api/roasts/{roast_id}")
async def update_roast(roast_id: int, req: SaveRoastRequest) -> Dict[str, Any]:
    ok = storage.update_roast_meta(roast_id, req.model_dump(exclude_none=True))
    if not ok:
        raise HTTPException(status_code=404, detail="找不到該筆烘焙紀錄")
    return {"ok": True}


@app.delete("/api/roasts/{roast_id}")
async def delete_roast(roast_id: int) -> Dict[str, Any]:
    ok = storage.delete_roast(roast_id)
    if not ok:
        raise HTTPException(status_code=404, detail="找不到該筆烘焙紀錄")
    return {"ok": True}


@app.get("/api/roasts/{roast_id}/export.alog")
async def export_alog(roast_id: int) -> PlainTextResponse:
    content = storage.export_artisan_alog(roast_id)
    if content is None:
        raise HTTPException(status_code=404, detail="找不到該筆烘焙紀錄")
    return PlainTextResponse(
        content=content,
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="roast_{roast_id}.alog"'},
    )


# ---- WebSocket Live Stream ----
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    manager.clients.add(ws)
    try:
        await ws.send_json(manager.get_snapshot(include_samples=True))
        while True:
            _ = await ws.receive_text()
    except WebSocketDisconnect:
        manager.clients.discard(ws)
    except Exception:
        manager.clients.discard(ws)


# ---- Static Frontend ----
app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(str(FRONTEND_DIR / "index.html"))


@app.get("/manifest.json")
async def pwa_manifest() -> FileResponse:
    return FileResponse(str(FRONTEND_DIR / "manifest.json"), media_type="application/manifest+json")


@app.get("/sw.js")
async def pwa_sw() -> FileResponse:
    return FileResponse(str(FRONTEND_DIR / "sw.js"), media_type="application/javascript")
