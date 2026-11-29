// Fleet simulator: realistic noisy telemetry from two telematics vendors, with faults injected on a fixed
// 20-minute cycle so a viewer always sees each scenario within one cycle. Everything here is synthetic.
import { FLEET } from './fleet.js';
import { STOPS, pointAt, routeLengthKm } from './geo.js';

export const CYCLE_MS = 20 * 60000;

// Fault plan per truck (minutes inside the 20-minute cycle).
// Parked trucks are offline (device asleep) at the start of each cycle, so the tank reset between cycles is never seen as a fuel change.
export const SCENARIOS = {
  'TRK-02': { kind: 'slow-leak', tyre: 2, start: 1, fastAt: 7, fixedAt: 16 },
  'TRK-05': { kind: 'overheat', start: 3, stopAt: 13 },
  'TRK-07': { kind: 'fuel-theft', parked: true, start: 6, durationMin: 5, rateLPerMin: 6, offlineUntil: 5.5 },
  'TRK-10': { kind: 'refuel', parkedAtKind: 'fuel', start: 9, durationMin: 3, rateLPerMin: 60, offlineUntil: 5.5 },
  'TRK-04': { kind: 'sensor-glitch', tyre: 0, at: 4 },
  'TRK-11': { kind: 'blowout', tyre: 5, start: 12, fixedAt: 19 },
};

function rnd(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

export class FleetSim {
  constructor(startMs = Date.now()) {
    this.start = startMs;
    this.rand = rnd(42);
    this.trucks = Object.values(FLEET).map((t, i) => {
      const sc = SCENARIOS[t.id];
      let fraction = 0.08 + ((i * 0.137) % 0.8);
      if (sc?.parkedAtKind) {
        const stop = STOPS.find((s) => s.route === t.route && s.kind === sc.parkedAtKind);
        fraction = stop.at;
      }
      return {
        ...t,
        fraction,
        fuelL: 260 + (i % 4) * 30,
        temp: 86 + (i % 3),
        psi: Array(6).fill(t.basePsi),
        parked: Boolean(sc?.parked || sc?.parkedAtKind),
        lastMs: startMs,
      };
    });
  }

  noise(amp) {
    return (this.rand() * 2 - 1) * amp;
  }

  // Advance every truck to nowMs and return raw vendor messages (strings).
  tick(nowMs) {
    const minute = ((nowMs - this.start) % CYCLE_MS) / 60000;
    const out = this.trucks.map((t) => ({ t, msg: this.advance(t, nowMs, minute) }))
      .filter(({ t }) => !(SCENARIOS[t.id]?.offlineUntil > minute))
      .map(({ msg }) => msg);
    // One malformed message per ~90 s from a misconfigured device, to exercise the dead-letter path.
    if (Math.floor((nowMs - this.start) / 90000) !== Math.floor((this.lastBad ?? -1))) {
      this.lastBad = Math.floor((nowMs - this.start) / 90000);
      out.push(this.rand() < 0.5 ? '{"vendor":"A","vehicleId":"TRK-99","ts":"bad"' : JSON.stringify({ vendor: 'C', id: 'unknown-device' }));
    }
    return out;
  }

  advance(t, nowMs, minute) {
    const dtMin = Math.max(0, (nowMs - t.lastMs) / 60000);
    t.lastMs = nowMs;
    const sc = SCENARIOS[t.id];
    let speed = 0;
    let ignition = false;

    // Overheat scenario: the driver stops when it gets bad, so the truck parks for a while.
    const overheatStopped = sc?.kind === 'overheat' && minute >= sc.stopAt;
    if (!t.parked && !overheatStopped) {
      speed = Math.max(0, t.cruiseKmph + this.noise(6));
      ignition = true;
      const km = (speed * dtMin) / 60;
      t.fraction += (t.direction * km) / routeLengthKm(t.route);
      if (t.fraction > 0.98) t.fraction = 0.02;
      if (t.fraction < 0.02) t.fraction = 0.98;
      t.fuelL = Math.max(20, t.fuelL - km * 0.33);
    } else if (overheatStopped) {
      ignition = false;
    }

    // Temperature
    let targetTemp = 88;
    if (sc?.kind === 'overheat' && minute >= sc.start && minute < sc.stopAt) targetTemp = 88 + (minute - sc.start) * 2.2;
    if (!ignition) targetTemp = Math.min(t.temp, 70);
    if (sc?.kind === 'overheat' && minute >= sc.start && minute < sc.stopAt) t.temp = targetTemp;
    else t.temp += (targetTemp - t.temp) * Math.min(1, dtMin * 0.6);

    // Tyres: keep everyone at base pressure unless a scenario says otherwise.
    t.psi = t.psi.map(() => t.basePsi);
    if (sc?.kind === 'slow-leak' && minute >= sc.start && minute < sc.fixedAt) {
      const slowMin = Math.min(minute, sc.fastAt) - sc.start;
      const fastMin = Math.max(0, minute - sc.fastAt);
      t.psi[sc.tyre] = t.basePsi - slowMin * 0.5 - fastMin * 1.6;
    }
    if (sc?.kind === 'blowout' && minute >= sc.start && minute < sc.fixedAt) {
      const secs = (minute - sc.start) * 60;
      t.psi[sc.tyre] = Math.max(30, t.basePsi - secs * 0.6);
    }

    // Fuel scenarios
    if (sc?.kind === 'fuel-theft' && minute >= sc.start && minute < sc.start + sc.durationMin) t.fuelL = Math.max(5, t.fuelL - sc.rateLPerMin * dtMin);
    if (sc?.kind === 'fuel-theft' && minute < 1) t.fuelL = 300; // a fresh night: reset the parked tank
    if (sc?.kind === 'refuel' && minute >= sc.start && minute < sc.start + sc.durationMin) t.fuelL = Math.min(t.tankL, t.fuelL + sc.rateLPerMin * dtMin);
    if (sc?.kind === 'refuel' && minute < 1) t.fuelL = 120;

    const pos = pointAt(t.route, t.fraction);
    const psi = t.psi.map((p) => +(p + this.noise(0.3)).toFixed(2));
    if (sc?.kind === 'sensor-glitch') {
      if (minute < sc.at) t.glitched = false;
      else if (!t.glitched) { psi[sc.tyre] = 0; t.glitched = true; } // exactly one bad reading per cycle
    }
    const fuel = +(t.fuelL + this.noise(1.0)).toFixed(1);
    const temp = +(t.temp + this.noise(0.4)).toFixed(1);

    if (t.vendor === 'A') {
      return JSON.stringify({
        vendor: 'A', vehicleId: t.id, ts: new Date(nowMs).toISOString(),
        lat: +pos[0].toFixed(6), lon: +pos[1].toFixed(6), speedKmph: +speed.toFixed(1),
        rpm: ignition ? Math.round(1300 + speed * 12 + this.noise(60)) : 0,
        engineTempC: temp, fuelL: fuel, tyresPsi: psi, ignition,
      });
    }
    return JSON.stringify({
      vendor: 'B', vin: t.id, timestamp: nowMs,
      position: { latitude: +pos[0].toFixed(6), longitude: +pos[1].toFixed(6) },
      speed_mps: +(speed / 3.6).toFixed(2),
      engine_rpm: ignition ? Math.round(1300 + speed * 12 + this.noise(60)) : 0,
      coolant_f: +((temp * 9) / 5 + 32).toFixed(1),
      fuel_pct: +((fuel / t.tankL) * 100).toFixed(2),
      tyre_kpa: psi.map((p) => +(p * 6.894757).toFixed(1)),
      ign: ignition ? 1 : 0,
    });
  }
}

