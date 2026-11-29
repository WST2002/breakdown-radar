// Runs one full simulated 20-minute cycle through the real pipeline logic (no Kafka) and checks the outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FleetSim, CYCLE_MS } from '../lib/sim.js';
import { FLEET } from '../lib/fleet.js';
import { normalize } from '../lib/normalize.js';
import { VehicleState, step } from '../lib/detect.js';
import { Router } from '../lib/route-alerts.js';

function runCycle(minutes = CYCLE_MS / 60000) {
  const t0 = Date.UTC(2026, 10, 29, 6, 0, 0);
  const sim = new FleetSim(t0);
  const states = new Map();
  const router = new Router();
  const alerts = [];
  const dlq = [];
  for (let ms = t0; ms <= t0 + minutes * 60000; ms += 2000) {
    for (const raw of sim.tick(ms)) {
      const n = normalize(raw, FLEET);
      if (n.error) { dlq.push(n.error); continue; }
      const r = n.record;
      if (!states.has(r.vehicleId)) states.set(r.vehicleId, new VehicleState(r.vehicleId));
      for (const ev of step(states.get(r.vehicleId), r)) {
        for (const a of router.route(ev, ms)) alerts.push({ ...a, minute: +((ms - t0) / 60000).toFixed(1) });
      }
    }
  }
  return { alerts, dlq };
}

const { alerts, dlq } = runCycle();
// Three full cycles: what happens at the cycle boundaries must not look like a fault.
const long = runCycle(3 * CYCLE_MS / 60000);
const by = (vid, type) => alerts.filter((a) => a.alert.vehicleId === vid && a.alert.type === type);

test('slow leak on TRK-02 is caught, escalates to critical, then clears after the fix', () => {
  const leak = by('TRK-02', 'SLOW_LEAK');
  assert.ok(leak.length >= 1, 'no slow-leak alert');
  assert.ok(leak[0].minute < 8, `first leak alert too late: ${leak[0].minute}`);
  assert.ok(leak.some((a) => a.topic === 'critical'), 'leak never reached critical');
  assert.ok(leak[0].alert.etaMin > 0, 'leak alert has no time-to-unsafe');
  assert.ok(alerts.some((a) => a.alert.vehicleId === 'TRK-02' && a.alert.kind === 'resolved'), 'leak never cleared');
});

test('overheat on TRK-05 warns before the engine reaches 110 C', () => {
  const risk = by('TRK-05', 'OVERHEAT_RISK');
  assert.ok(risk.length >= 1, 'no overheat-risk alert');
  const hard = by('TRK-05', 'OVERHEAT');
  if (hard.length) assert.ok(risk[0].minute < hard[0].minute, 'risk alert did not come before overheat');
});

test('fuel theft on parked TRK-07 goes to the critical topic', () => {
  const theft = by('TRK-07', 'FUEL_THEFT');
  assert.ok(theft.length >= 1, 'no theft alert');
  assert.equal(theft[0].topic, 'critical');
});

test('refuel at a fuel station on TRK-10 is recorded as info, never as theft or leak', () => {
  assert.ok(by('TRK-10', 'REFUEL').length >= 1, 'refuel not recorded');
  assert.equal(by('TRK-10', 'FUEL_THEFT').length + by('TRK-10', 'FUEL_LEAK').length, 0);
});

test('one bad tyre reading on TRK-04 (vendor B) raises no alert', () => {
  assert.equal(alerts.filter((a) => a.alert.vehicleId === 'TRK-04').length, 0);
});

test('blowout on TRK-11 is critical', () => {
  const b = alerts.filter((a) => a.alert.vehicleId === 'TRK-11' && a.topic === 'critical');
  assert.ok(b.length >= 1, 'no critical alert for blowout');
  assert.ok(['RAPID_DEFLATION', 'TYRE_UNSAFE'].includes(b[0].alert.type));
});

test('healthy trucks raise no alerts', () => {
  const faulty = new Set(['TRK-02', 'TRK-05', 'TRK-07', 'TRK-10', 'TRK-11']);
  const noisy = alerts.filter((a) => !faulty.has(a.alert.vehicleId));
  assert.deepEqual(noisy.map((a) => `${a.alert.vehicleId}:${a.alert.type}`), []);
});

test('over three cycles, no false fuel alerts at cycle boundaries', () => {
  const wrong = long.alerts.filter((a) => (a.alert.vehicleId === 'TRK-10' && /THEFT|LEAK/.test(a.alert.type)) || (a.alert.vehicleId === 'TRK-07' && a.alert.type === 'REFUEL'));
  assert.deepEqual(wrong.map((a) => `${a.minute} ${a.alert.vehicleId} ${a.alert.type}`), []);
});

test('over three cycles, every fault is caught again in each cycle', () => {
  for (const [vid, type] of [['TRK-02', 'SLOW_LEAK'], ['TRK-07', 'FUEL_THEFT'], ['TRK-10', 'REFUEL'], ['TRK-05', 'OVERHEAT_RISK']]) {
    const cycles = new Set(long.alerts.filter((a) => a.alert.vehicleId === vid && a.alert.type === type && a.alert.kind !== 'resolved').map((a) => Math.floor(a.minute / 20)));
    assert.deepEqual([...cycles].sort(), [0, 1, 2], `${vid} ${type} seen in cycles ${[...cycles]}`);
  }
});

test('over three cycles, healthy trucks stay quiet', () => {
  const faulty = new Set(['TRK-02', 'TRK-05', 'TRK-07', 'TRK-10', 'TRK-11']);
  assert.deepEqual(long.alerts.filter((a) => !faulty.has(a.alert.vehicleId)).map((a) => `${a.minute} ${a.alert.vehicleId}:${a.alert.type}`), []);
});

test('a parked truck losing fuel with the engine running is a leak, not theft', async () => {
  const { VehicleState: VS, step: st } = await import('../lib/detect.js');
  const s = new VS('TRK-X'); const evs = [];
  const t0 = Date.UTC(2026, 10, 29, 6, 0, 0);
  for (let i = 0; i <= 180; i++) {
    evs.push(...st(s, { vehicleId: 'TRK-X', ts: t0 + i * 2000, lat: 28.5, lon: 77.1, speedKmph: 0, engineTempC: 85, fuelL: 300 - i * 0.12, tyresPsi: [105, 105, 105, 105, 105, 105], ignition: true, route: 'DEL-JAI', direction: 1, driver: 'D' }));
  }
  const types = new Set(evs.map((e) => e.type));
  assert.ok(types.has('FUEL_LEAK'), `got ${[...types]}`);
  assert.ok(!types.has('FUEL_THEFT'));
});

function feed(points) {
  const s = new VehicleState('TRK-X'); const evs = [];
  const t0 = Date.UTC(2026, 10, 29, 6, 0, 0);
  points.forEach((pt, i) => evs.push(...step(s, { vehicleId: 'TRK-X', ts: t0 + i * 2000, lat: 28.5, lon: 77.1, speedKmph: 60, engineTempC: 85, fuelL: 300 - i * 0.01, tyresPsi: [105, 105, 105, 105, 105, 105], ignition: true, route: 'DEL-JAI', direction: 1, driver: 'D', ...pt(i) })));
  return evs;
}

test('two bad tyre readings in a row raise no alert', () => {
  const evs = feed(Array.from({ length: 200 }, (_, i) => () => (i === 120 || i === 121 ? { tyresPsi: [0, 105, 105, 105, 105, 105] } : {})));
  assert.deepEqual(evs.map((e) => e.type), []);
});

test('a leak alert is not cleared when the tyre sensor stops reporting', () => {
  const evs = feed(Array.from({ length: 400 }, (_, i) => () => {
    const psi = 105 - Math.max(0, i - 10) * 0.03; // ~0.9 psi/min leak
    return { tyresPsi: [i > 250 ? null : psi, 105, 105, 105, 105, 105] };
  }));
  assert.ok(evs.some((e) => e.type === 'SLOW_LEAK' && e.status === 'open'), 'leak not detected');
  assert.equal(evs.filter((e) => e.status === 'resolved').length, 0, 'alert was cleared without data');
});

test('a tyre that was just repaired is not reported as leaking', () => {
  const evs = feed(Array.from({ length: 300 }, (_, i) => () => ({ tyresPsi: [i < 150 ? 105 - i * 0.5 : 105, 105, 105, 105, 105, 105] })));
  const late = evs.filter((e) => e.ts >= Date.UTC(2026, 10, 29, 6, 0, 0) + 160 * 2000 && e.status !== 'resolved');
  assert.deepEqual(late.map((e) => e.type), []);
});

test('a single fuel-sensor jump raises no alert', () => {
  const evs = feed(Array.from({ length: 200 }, (_, i) => () => (i === 100 ? { fuelL: 250 } : {})));
  assert.deepEqual(evs.map((e) => e.type), []);
});

test('the router sends a new alert when the fuel problem changes type', () => {
  const r = new Router();
  const base = { vehicleId: 'TRK-X', key: 'fuel', severity: 'critical', position: [28.5, 77.1], route: 'DEL-JAI', direction: 1, driver: 'D', speedKmph: 0, evidence: { unexplainedL: 15, windowMin: 5, fuelDropL: 15, expectedBurnL: 0 } };
  const a = r.route({ ...base, type: 'FUEL_THEFT', ts: 1000, status: 'open' }, 1000);
  const b = r.route({ ...base, type: 'FUEL_LEAK', ts: 61000, status: 'open' }, 61000);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1, 'type change was suppressed');
});

test('malformed device messages go to the dead-letter path', () => {
  assert.ok(dlq.length >= 10, `only ${dlq.length} dead letters`);
});

test('alert text names the tyre, the time left and a service stop', () => {
  const a = by('TRK-02', 'SLOW_LEAK')[0].alert;
  assert.match(a.title, /rear-left outer tyre/);
  assert.match(a.why, /psi\/min/);
  assert.match(a.action, /SB-/);
});

if (process.env.SHOW) for (const a of alerts) console.log(a.minute, a.topic.padEnd(8), a.alert.kind.padEnd(9), a.alert.title, '|', a.alert.why, '|', a.alert.action);
