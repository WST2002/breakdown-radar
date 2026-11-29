// Stateful per-vehicle detection. Pure logic: no Kafka here, so it is easy to test.
import { TYRES } from './normalize.js';
import { atStop, haversineKm } from './geo.js';

export const LIMITS = {
  tyreUnsafePsi: 85, // below this a loaded truck tyre is unsafe to drive on
  tyreLeakSlope: -0.12, // psi per minute, sustained
  tyreRapidPsiPerMin: 12, // measured over the last minute = rapid deflation
  tyreRapidMinDropPsi: 6,
  tempUnsafeC: 110,
  tempWatchC: 96,
  tempRiseSlope: 0.35, // °C per minute, sustained
  fuelBurnLPerKm: 0.36,
  fuelTheftL: 12, // unexplained drop while parked
  fuelLeakL: 14, // unexplained drop while moving
  windowMin: 8,
  minPoints: 6,
  minSpanMin: 3,
};

export const RESOLVE_AFTER_MS = 90000;

// Median of each reading and the four before it: up to two bad readings in a row are ignored,
// including at the newest end of the window (a real change shows up about two readings later).
export function median5(values) {
  return values.map((v, i) => {
    const w = values.slice(Math.max(0, i - 4), i + 1).filter((x) => x !== null && x !== undefined);
    if (!w.length) return null;
    const s = [...w].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  });
}

// Least-squares slope of y over x (minutes). Returns null if not enough data.
export function slope(points) {
  const pts = points.filter((p) => p.y !== null && p.y !== undefined);
  if (pts.length < 2) return null;
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.x, 0) / n;
  const my = pts.reduce((a, p) => a + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of pts) { num += (p.x - mx) * (p.y - my); den += (p.x - mx) ** 2; }
  return den === 0 ? null : num / den;
}

// Minutes until y crosses limit at the current slope (null if not heading there).
export function minutesUntil(current, perMin, limit) {
  if (current === null || perMin === null || perMin === 0) return null;
  const m = (limit - current) / perMin;
  return m > 0 ? m : null;
}

export class VehicleState {
  constructor(vehicleId) {
    this.vehicleId = vehicleId;
    this.history = [];
    this.active = new Map(); // key -> last emitted event
    this.lastSeen = new Map(); // key -> ts the condition was last true
  }

  add(rec) {
    this.history.push(rec);
    const cutoff = rec.ts - 15 * 60000;
    while (this.history.length && this.history[0].ts < cutoff) this.history.shift();
  }

  window(minutes) {
    const last = this.history.at(-1);
    if (!last) return [];
    return this.history.filter((r) => r.ts >= last.ts - minutes * 60000);
  }
}

function enough(win) {
  return win.length >= LIMITS.minPoints && (win.at(-1).ts - win[0].ts) / 60000 >= LIMITS.minSpanMin;
}

function series(win, pick) {
  const t0 = win[0].ts;
  const ys = median5(win.map(pick));
  return win.map((r, i) => ({ x: (r.ts - t0) / 60000, y: ys[i] }));
}

function base(rec, type, severity, details) {
  return {
    vehicleId: rec.vehicleId,
    type,
    severity,
    ts: rec.ts,
    position: [rec.lat, rec.lon],
    route: rec.route,
    direction: rec.direction,
    speedKmph: rec.speedKmph,
    driver: rec.driver,
    ...details,
  };
}

// Returns the conditions currently true for the vehicle, and which checks had enough data to decide.
// A condition is only cleared when its check ran on enough data, so missing sensor data never looks like recovery.
export function evaluate(state) {
  const win = state.window(LIMITS.windowMin);
  const rec = win.at(-1);
  const found = [];
  const checked = new Set();
  if (!rec || !enough(win)) return { found, checked };

  // Tyres
  TYRES.forEach((tyre, i) => {
    const s = series(win, (r) => r.tyresPsi?.[i] ?? null);
    const valid = s.filter((p) => p.y !== null);
    if (valid.length < LIMITS.minPoints) return;
    checked.add(`tyre:${tyre}`);
    const now = valid.at(-1).y;
    const lastMin = valid.filter((p) => p.x >= valid.at(-1).x - 1.0);
    const spanMin = lastMin.length >= 2 ? valid.at(-1).x - lastMin[0].x : 0;
    const drop1m = lastMin.length >= 2 ? lastMin[0].y - now : 0;
    const ratePerMin = spanMin >= 0.4 && lastMin.length >= 4 ? drop1m / spanMin : 0;
    const k = slope(valid);
    const evidence = { tyre, psiNow: +now.toFixed(1), psiPerMin: k === null ? null : +k.toFixed(2), windowMin: +valid.at(-1).x.toFixed(1), points: valid.length };
    if (ratePerMin >= LIMITS.tyreRapidPsiPerMin && drop1m >= LIMITS.tyreRapidMinDropPsi) {
      found.push(base(rec, 'RAPID_DEFLATION', 'critical', { key: `tyre:${tyre}`, etaMin: 0, evidence: { ...evidence, dropLastMin: +drop1m.toFixed(1), dropSecs: Math.round(spanMin * 60), fastPsiPerMin: +ratePerMin.toFixed(1) } }));
    } else if (now < LIMITS.tyreUnsafePsi) {
      found.push(base(rec, 'TYRE_UNSAFE', 'critical', { key: `tyre:${tyre}`, etaMin: 0, evidence }));
    } else if (k !== null && k <= LIMITS.tyreLeakSlope && (slope(valid.filter((p) => p.x >= valid.at(-1).x - 2)) ?? 0) < 0) {
      // Both the 8-minute trend and the last 2 minutes must be falling, so a repaired tyre is not reported as leaking.
      const eta = minutesUntil(now, k, LIMITS.tyreUnsafePsi);
      found.push(base(rec, 'SLOW_LEAK', eta !== null && eta <= 30 ? 'critical' : 'warning', { key: `tyre:${tyre}`, etaMin: eta === null ? null : Math.round(eta), evidence }));
    }
  });

  // Engine temperature
  const ts = series(win, (r) => r.engineTempC);
  const tv = ts.filter((p) => p.y !== null);
  if (tv.length >= LIMITS.minPoints) {
    checked.add('engine');
    const now = tv.at(-1).y;
    const k = slope(tv);
    const evidence = { tempNowC: +now.toFixed(1), cPerMin: k === null ? null : +k.toFixed(2), windowMin: +tv.at(-1).x.toFixed(1), points: tv.length };
    if (now >= LIMITS.tempUnsafeC) {
      found.push(base(rec, 'OVERHEAT', 'critical', { key: 'engine', etaMin: 0, evidence }));
    } else if (now >= LIMITS.tempWatchC && k !== null && k >= LIMITS.tempRiseSlope) {
      const eta = minutesUntil(now, k, LIMITS.tempUnsafeC);
      found.push(base(rec, 'OVERHEAT_RISK', eta !== null && eta <= 15 ? 'critical' : 'warning', { key: 'engine', etaMin: eta === null ? null : Math.round(eta), evidence }));
    }
  }

  // Fuel: compare the drop over the last 5 minutes with what the distance driven explains.
  const fw = state.window(5);
  if (fw.length >= 4 && (fw.at(-1).ts - fw[0].ts) / 60000 >= 2) {
    const fuel = median5(fw.map((r) => r.fuelL));
    const first = fuel.find((v) => v !== null);
    const last = [...fuel].reverse().find((v) => v !== null);
    if (first !== undefined && last !== undefined) checked.add('fuel');
    let km = 0;
    for (let i = 1; i < fw.length; i++) km += haversineKm([fw[i - 1].lat, fw[i - 1].lon], [fw[i].lat, fw[i].lon]);
    const expected = km * LIMITS.fuelBurnLPerKm;
    const drop = first - last;
    const unexplained = drop - expected;
    const parked = fw.every((r) => r.speedKmph < 3);
    const ignitionOff = fw.every((r) => !r.ignition);
    const evidence = { fuelDropL: +drop.toFixed(1), expectedBurnL: +expected.toFixed(1), unexplainedL: +unexplained.toFixed(1), windowMin: +((fw.at(-1).ts - fw[0].ts) / 60000).toFixed(1), parked, ignitionOff };
    if (drop < -40) {
      const station = atStop(rec.route, [rec.lat, rec.lon], 'fuel');
      found.push(base(rec, 'REFUEL', 'info', { key: 'fuel', etaMin: null, evidence: { ...evidence, addedL: +(-drop).toFixed(1), atFuelStation: station?.id || null } }));
    } else if (parked && ignitionOff && unexplained >= LIMITS.fuelTheftL) {
      const station = atStop(rec.route, [rec.lat, rec.lon], 'fuel');
      found.push(base(rec, 'FUEL_THEFT', 'critical', { key: 'fuel', etaMin: null, evidence: { ...evidence, atFuelStation: station?.id || null } }));
    } else if (unexplained >= LIMITS.fuelLeakL) {
      found.push(base(rec, 'FUEL_LEAK', 'critical', { key: 'fuel', etaMin: null, evidence }));
    }
  }

  return { found, checked };
}

// Feed one record; returns events to publish: new/changed conditions and resolutions.
export function step(state, rec) {
  state.add(rec);
  const { found: now, checked } = evaluate(state);
  const out = [];
  const seen = new Set();
  for (const ev of now) {
    seen.add(ev.key);
    state.lastSeen.set(ev.key, rec.ts);
    const prev = state.active.get(ev.key);
    if (!prev || prev.type !== ev.type || prev.severity !== ev.severity || rec.ts - prev.ts >= 60000) {
      state.active.set(ev.key, ev);
      out.push({ ...ev, status: prev && prev.type === ev.type ? 'update' : 'open' });
    }
  }
  for (const [key, prev] of state.active) {
    // Resolve only after the condition has been absent for a while, so a value near a limit does not flap.
    if (!seen.has(key) && checked.has(key) && rec.ts - (state.lastSeen.get(key) ?? 0) >= RESOLVE_AFTER_MS) {
      state.active.delete(key);
      if (prev.type !== 'REFUEL') out.push({ ...prev, ts: rec.ts, position: [rec.lat, rec.lon], status: 'resolved', etaMin: null });
    }
  }
  return out;
}
