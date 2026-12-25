/* Pure Browser-Side Offline Black Knight (Skywalker V1) Thermal Simulator
 * Runs 100% locally in the browser even when Raspberry Pi is powered off.
 * Matches the real machine's calibrated 1000W IR physics, predictive PID preheat,
 * Auto-Schedule stage follower, auto-TP, 15s linear-regression RoR, and DTR.
 */
class BrowserRoasterSimulator {
  constructor(onTick) {
    this.onTick = onTick;
    this.active = false;
    this._timer = null;
    this.simSpeed = 1;
    this.ambient = 24.0;
    this.bt = 24.0;
    this.et = 24.0;
    this.irPower = 0.0;
    this.heat = 0;
    this.vent = 0;
    this.drum = 0;
    this.filterFan = 0;
    this.cool = 0;
    this.hasBeans = false;
    this.phase = "IDLE";
    this.elapsedSec = 0;
    this.preheatTarget = 188;
    this.preheatReady = false;
    this.cooldownTarget = 60;
    this.autoSchedule = true;
    this.events = {};
    this.samples = [];
    this.ghost = null;
    this.batchMeta = {};
    this._btWindow = [];
    this._currentRor = 0;
    this._tpMinBt = null;
    this._tpMinT = null;
    this._tpLocked = false;
    this._lastRecordedSec = -1;
    this._lastAppliedStageIdx = -1;
    this._preheatIntegral = 0;
    this._lastPreheatEval = 0;
    this._autoCooled198 = false;
    this._simClock = 0;
    this._lastWall = performance.now();
  }

  start(initialGhost, initialMeta, preheatTarget, autoSchedule) {
    this.active = true;
    this.ghost = initialGhost || null;
    this.batchMeta = { ...(initialMeta || {}) };
    this.preheatTarget = Number(preheatTarget || initialGhost?.charge_temp || 188);
    this.autoSchedule = autoSchedule !== false;
    this.reset();
    this.bt = this.ambient;
    this.et = this.ambient;
    this.irPower = 0;
    this._lastWall = performance.now();
    if (this._timer) clearInterval(this._timer);
    this._timer = setInterval(() => this._tick(), 250);
    this._emit(true);
  }

  stop() {
    this.active = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  setGhost(ghost) {
    this.ghost = ghost;
    if (ghost && ghost.charge_temp) {
      this.preheatTarget = Number(ghost.charge_temp);
    }
    this._lastAppliedStageIdx = -1;
    this._emit(false);
  }

  setBatchMeta(meta) {
    this.batchMeta = { ...this.batchMeta, ...meta };
    this._emit(false);
  }

  setPreheatTarget(t) {
    this.preheatTarget = Math.max(60, Math.min(230, Number(t) || 188));
    this.preheatReady = false;
    this._emit(false);
  }

  setAutoSchedule(on) {
    this.autoSchedule = !!on;
    if (this.autoSchedule && this.phase === "ROASTING") {
      this._lastAppliedStageIdx = -1;
      this._applyAutoSchedule();
    }
    this._emit(false);
  }

  setSimSpeed(spd) {
    this.simSpeed = Math.max(1, Math.min(20, Number(spd) || 1));
    this._emit(false);
  }

  fastPreheat(target) {
    const t = Number(target || this.preheatTarget || 188);
    this.preheatTarget = t;
    this.bt = t;
    this.et = t + 8;
    this.irPower = 18;
    this.drum = 100;
    this.vent = 15;
    this.heat = 0;
    this.hasBeans = false;
    this.phase = "PREHEAT";
    this.preheatReady = true;
    this._btWindow = [];
    this._currentRor = 0;
    this._emit(false);
  }

  reset() {
    this.phase = "IDLE";
    this.elapsedSec = 0;
    this.samples = [];
    this.events = {};
    this._btWindow = [];
    this._currentRor = 0;
    this._tpMinBt = null;
    this._tpMinT = null;
    this._tpLocked = false;
    this._lastRecordedSec = -1;
    this._lastAppliedStageIdx = -1;
    this.preheatReady = false;
    this._preheatIntegral = 0;
    this._autoCooled198 = false;
    this.hasBeans = false;
    this._emit(true);
  }

  control(cmd) {
    if (cmd.manual_override !== false && (cmd.heat !== undefined || cmd.vent !== undefined)) {
      if (this.phase === "ROASTING" && this.autoSchedule) this.autoSchedule = false;
      else if (this.phase === "PREHEAT") this.phase = "IDLE";
    }
    if (cmd.heat !== undefined) this.heat = Math.max(0, Math.min(100, Math.round(cmd.heat)));
    if (cmd.vent !== undefined) this.vent = Math.max(0, Math.min(100, Math.round(cmd.vent)));
    if (cmd.drum !== undefined) this.drum = cmd.drum ? 100 : 0;
    if (cmd.filter_fan !== undefined) this.filterFan = cmd.filter_fan > 0 ? 100 : 0;
    if (cmd.cool !== undefined) this.cool = cmd.cool > 0 ? 100 : 0;
    this._emit(false);
  }

  startPreheat(target) {
    if (target !== undefined) this.preheatTarget = Math.max(60, Math.min(230, Number(target)));
    this.phase = "PREHEAT";
    this.preheatReady = false;
    this._preheatIntegral = 0;
    this._lastPreheatEval = 0;
    this.drum = 100;
    this._applyPreheatPid(true);
    this._emit(false);
  }

  startCooldown(target = 60) {
    this.cooldownTarget = target;
    this.autoSchedule = false;
    this.phase = "COOLDOWN";
    this.heat = 0;
    this.drum = 100;
    this.vent = 100;
    this.cool = 100;
    if (this.bt > 0.5 && this.bt <= this.cooldownTarget) {
      this.powerOff();
    }
    this._emit(false);
  }

  estop() {
    this.autoSchedule = false;
    if (this.phase === "PREHEAT") this.phase = "IDLE";
    this.heat = 0;
    this.vent = 100;
    this.cool = 100;
    this._emit(false);
  }

  powerOff() {
    this.autoSchedule = false;
    this.heat = 0;
    this.vent = 0;
    this.drum = 0;
    this.filterFan = 0;
    this.cool = 0;
    if (["PREHEAT", "COOLING", "COOLDOWN"].includes(this.phase)) {
      this.phase = "IDLE";
    }
    this._emit(false);
  }

  markEvent(eventType, autoCoolOnDrop = true) {
    const evType = String(eventType || "").toUpperCase();
    if (evType === "CHARGE") {
      this.reset();
      this.phase = "ROASTING";
      this.hasBeans = true;
      this.drum = 100;
      if (this.autoSchedule && this.ghost?.stages?.length) {
        this._applyAutoSchedule();
      } else {
        if (this.heat === 0) this.heat = 70;
        if (this.vent === 0) this.vent = 25;
      }
      this.events.CHARGE = { t: 0, bt: Math.round(this.bt * 10) / 10, label: "入豆 Charge" };
      this._tpMinBt = this.bt;
      this._tpMinT = 0;
      this._recordSample(0);
      this._emit(true);
      return this.events.CHARGE;
    }

    const labels = {
      TP: "回溫點 TP",
      DRY_END: "轉黃 DE",
      FC_START: "一爆開始 FCs",
      FC_ROLLING: "一爆密集 FCr",
      FC_END: "一爆結束 FCe",
      SC_START: "二爆開始 SCs",
      DROP: "下豆 Drop",
    };
    const tInt = Math.round(this.elapsedSec);
    const ev = { t: tInt, bt: Math.round(this.bt * 10) / 10, label: labels[evType] || evType };
    this.events[evType] = ev;
    if (evType === "TP") this._tpLocked = true;
    if (evType === "DROP") {
      this.hasBeans = false;
      this.phase = autoCoolOnDrop ? "COOLING" : "FINISHED";
      if (autoCoolOnDrop) {
        this.heat = 0;
        this.vent = 100;
        this.cool = 100;
      }
      const nextT = this.samples.length ? Math.max(tInt, this.samples[this.samples.length - 1].t + 1) : 0;
      this._recordSample(nextT);
    }
    this._emit(true);
    return ev;
  }

  _computeSlope(windowSec, maxPos = 35) {
    if (this._btWindow.length < 3) return 0;
    const tLast = this._btWindow[this._btWindow.length - 1][0];
    const pts = this._btWindow.filter((p) => tLast - p[0] <= windowSec);
    if (pts.length < 3 || pts[pts.length - 1][0] - pts[0][0] < 2.0) return 0;
    const n = pts.length;
    const mt = pts.reduce((a, p) => a + p[0], 0) / n;
    const my = pts.reduce((a, p) => a + p[1], 0) / n;
    let num = 0;
    let den = 0;
    for (const p of pts) {
      num += (p[0] - mt) * (p[1] - my);
      den += (p[0] - mt) ** 2;
    }
    if (den <= 1e-6) return 0;
    return Math.max(-35, Math.min(maxPos, (num / den) * 60));
  }

  _applyPreheatPid(force = false) {
    if (!force && this._simClock - this._lastPreheatEval < 2.0) return;
    const dt = this._lastPreheatEval > 0 ? Math.min(5, Math.max(1, this._simClock - this._lastPreheatEval)) : 2.0;
    this._lastPreheatEval = this._simClock;
    const err = this.preheatTarget - this.bt;
    const ror = this._computeSlope(10, 65);
    if (this.bt >= this.preheatTarget - 1.5) this.preheatReady = true;
    const btPred = this.bt + Math.max(0, ror) * 0.42;
    const predErr = this.preheatTarget - btPred;
    if (Math.abs(err) <= 10 && Math.abs(ror) <= 12) {
      this._preheatIntegral = Math.max(-15, Math.min(25, this._preheatIntegral + err * dt * 0.1));
    } else if (err > 15) {
      this._preheatIntegral = 0;
    }
    const hHold = Math.max(12, Math.min(26, (this.preheatTarget - 55) * 0.14));
    if (err <= -2.0) {
      this.heat = 0;
      this.vent = Math.min(80, Math.round((25 + -err * 12) / 5) * 5);
    } else if (err <= -0.3) {
      this.heat = 0;
      this.vent = 20;
    } else if (predErr <= -2.5) {
      this.heat = 0;
      this.vent = 30;
    } else if (predErr <= 0 || (err <= 0.6 && ror > 1.8)) {
      this.heat = 0;
      this.vent = 15;
    } else {
      const raw = hHold + this._preheatIntegral + predErr * 3.4;
      this.heat = Math.round(Math.max(10, Math.min(90, raw)) / 5) * 5;
      this.vent = 15;
    }
  }

  _applyAutoSchedule() {
    if (!this.autoSchedule || !this.ghost?.stages?.length) return;
    const t = Math.floor(this.elapsedSec);
    for (let i = 0; i < this.ghost.stages.length; i++) {
      const st = this.ghost.stages[i];
      if (st.start_sec <= t && t <= st.end_sec) {
        if (i !== this._lastAppliedStageIdx) {
          this._lastAppliedStageIdx = i;
          this.heat = Math.round(st.heat);
          this.vent = Math.round(st.vent);
        }
        break;
      }
    }
  }

  _recordSample(tInt) {
    if (tInt === this._lastRecordedSec) return;
    this._lastRecordedSec = tInt;
    this.samples.push({
      t: tInt,
      bt: Math.round(this.bt * 10) / 10,
      et: Math.round(this.et * 10) / 10,
      ror: Math.round(this._currentRor * 10) / 10,
      heat: this.heat,
      vent: this.vent,
    });
  }

  _stepPhysics(dt) {
    // Realistic 1000W carbon-fiber IR + Black Knight thermal inertia calibrated to real unit
    const steps = Math.max(1, Math.ceil(dt / 0.5));
    const sub = dt / steps;
    for (let i = 0; i < steps; i++) {
      this.irPower += ((this.heat - this.irPower) / 16.0) * sub;
      if (this.hasBeans && this.phase === "ROASTING") {
        // Initial cold-bean thermal drop toward ~135°C TP over first 70s
        const chargePull = this.elapsedSec < 75 ? Math.max(0, (this.bt - 132) * 0.028 * (1 - this.elapsedSec / 75)) : 0;
        const exotherm = this.bt >= 194 && this.bt <= 214 ? 0.045 : 0;
        const heatGain = this.irPower * 0.0042;
        const ventLoss = (this.bt - this.ambient) * (0.00022 + this.vent * 0.0000145);
        this.bt = Math.max(this.ambient, Math.min(255, this.bt + (heatGain + exotherm - ventLoss - chargePull) * sub));
        this.et = this.bt + 8 + this.irPower * 0.12;
      } else {
        const coolBoost = this.cool > 0 ? 0.004 : 0;
        const loss = (this.bt - this.ambient) * (0.0008 + this.vent * 0.000045 + coolBoost);
        this.bt = Math.max(this.ambient, Math.min(255, this.bt + (this.irPower * 0.011 - loss) * sub));
        this.et = this.bt + 5 + this.irPower * 0.1;
      }
    }
  }

  _tick() {
    if (!this.active) return;
    const now = performance.now();
    const wallDt = Math.min(1.0, (now - this._lastWall) / 1000);
    this._lastWall = now;
    const dt = wallDt * this.simSpeed;
    this._simClock += dt;

    this._stepPhysics(dt);

    if (this.phase === "ROASTING") {
      this.elapsedSec += dt;
      this._btWindow.push([this.elapsedSec, this.bt]);
      this._btWindow = this._btWindow.filter((p) => this.elapsedSec - p[0] <= 30);
      this._currentRor = Math.round(this._computeSlope(16, 35) * 10) / 10;

      // Auto TP
      if (!this._tpLocked) {
        if (this.elapsedSec < 10) {
          this._tpMinBt = this.bt;
          this._tpMinT = this.elapsedSec;
        } else if (this._tpMinBt === null || this.bt < this._tpMinBt) {
          this._tpMinBt = this.bt;
          this._tpMinT = this.elapsedSec;
        } else if (this.elapsedSec >= 35 && this.bt >= this._tpMinBt + 1.5) {
          this._tpLocked = true;
          this.events.TP = {
            t: Math.round(this._tpMinT || this.elapsedSec),
            bt: Math.round(this._tpMinBt * 10) / 10,
            label: "回溫點 TP",
            auto: true,
          };
        }
      }

      if (this.autoSchedule) this._applyAutoSchedule();
      if (!this._autoCooled198 && this.elapsedSec >= 60 && this.bt >= 198) {
        this._autoCooled198 = true;
        if (this.cool === 0) this.cool = 100;
      }
      this._recordSample(Math.round(this.elapsedSec));
    } else {
      this._btWindow.push([this._simClock, this.bt]);
      this._btWindow = this._btWindow.filter((p) => this._simClock - p[0] <= 20);
      this._currentRor = Math.round(this._computeSlope(16, 35) * 10) / 10;
      if (this.phase === "PREHEAT") {
        this._applyPreheatPid(false);
      } else if (this.phase === "COOLDOWN" && this.bt <= this.cooldownTarget) {
        this.powerOff();
      }
    }

    this._emit(false);
  }

  getSnapshot(includeSamples = false) {
    const totalT = this.phase === "ROASTING" ? this.elapsedSec : (this.events.DROP?.t ?? this.elapsedSec);
    const deT = this.events.DRY_END?.t ?? null;
    const fcsT = this.events.FC_START?.t ?? null;
    let dtSec = 0;
    let dtrPct = 0;
    if (fcsT !== null && totalT > fcsT) {
      dtSec = totalT - fcsT;
      dtrPct = totalT > 0 ? (dtSec / totalT) * 100 : 0;
    }
    let dryPct = 0;
    let maiPct = 0;
    if (totalT > 0) {
      if (deT !== null) {
        dryPct = Math.min(100, (deT / totalT) * 100);
        maiPct = fcsT !== null && fcsT > deT ? Math.min(100 - dryPct, ((fcsT - deT) / totalT) * 100) : Math.max(0, 100 - dryPct);
      } else {
        dryPct = this.phase === "ROASTING" ? 100 : 0;
      }
    }

    let ghostTargetBt = null;
    let ghostDeltaBt = null;
    let activeStage = null;
    let nearDropAlert = false;
    if (this.ghost) {
      const curve = this.ghost.curve || [];
      if (curve.length && this.phase === "ROASTING") {
        const tn = this.elapsedSec;
        if (tn <= curve[0].t) ghostTargetBt = curve[0].bt;
        else if (tn >= curve[curve.length - 1].t) ghostTargetBt = curve[curve.length - 1].bt;
        else {
          for (let i = 0; i < curve.length - 1; i++) {
            if (curve[i].t <= tn && tn <= curve[i + 1].t) {
              const frac = (tn - curve[i].t) / Math.max(1, curve[i + 1].t - curve[i].t);
              ghostTargetBt = Math.round((curve[i].bt + frac * (curve[i + 1].bt - curve[i].bt)) * 10) / 10;
              break;
            }
          }
        }
        if (ghostTargetBt !== null) ghostDeltaBt = Math.round((this.bt - ghostTargetBt) * 10) / 10;
      }
      const tInt = Math.floor(this.elapsedSec);
      for (const st of this.ghost.stages || []) {
        if (st.start_sec <= tInt && tInt <= st.end_sec) {
          activeStage = st;
          break;
        }
      }
      if (this.phase === "ROASTING" && this.ghost.drop_temp && this.bt >= this.ghost.drop_temp - 3) {
        nearDropAlert = true;
      }
    }

    const snap = {
      type: "state",
      cloud_mode: true,
      bridge_online: false,
      phase: this.phase,
      preheat_target: this.preheatTarget,
      preheat_ready: this.preheatReady,
      cooldown_target: this.cooldownTarget,
      auto_schedule: this.autoSchedule,
      telemetry: {
        connected: true,
        mode: "simulator",
        port: "BROWSER-SIM",
        bt: Math.round(this.bt * 10) / 10,
        et: Math.round(this.et * 10) / 10,
        heat: this.heat,
        vent: this.vent,
        drum: this.drum,
        filter_fan: this.filterFan,
        cool: this.cool,
        sim_speed: this.simSpeed,
        last_error: "",
      },
      metrics: {
        ror: this._currentRor,
        elapsed_sec: Math.round(this.elapsedSec * 10) / 10,
        dev_time_sec: Math.round(dtSec * 10) / 10,
        dtr_pct: Math.round(dtrPct * 10) / 10,
        drying_pct: Math.round(dryPct * 10) / 10,
        maillard_pct: Math.round(maiPct * 10) / 10,
        ghost_target_bt: ghostTargetBt,
        ghost_delta_bt: ghostDeltaBt,
        active_stage: activeStage,
        near_drop_alert: nearDropAlert,
      },
      events: this.events,
      batch_meta: this.batchMeta,
      ghost: this.ghost,
      comm_log: [],
    };
    if (includeSamples) snap.samples = this.samples;
    else snap.latest_sample = this.samples.length ? this.samples[this.samples.length - 1] : null;
    return snap;
  }

  _emit(includeSamples) {
    if (this.onTick) this.onTick(this.getSnapshot(includeSamples));
  }
}

window.BrowserRoasterSimulator = BrowserRoasterSimulator;
