// Turns detector events into actionable alerts and decides where each one goes.
import { nearestStopAhead, progressOf } from './geo.js';

const TYRE_NAMES = {
  'front-left': 'front-left tyre',
  'front-right': 'front-right tyre',
  'rear-left-outer': 'rear-left outer tyre',
  'rear-left-inner': 'rear-left inner tyre',
  'rear-right-inner': 'rear-right inner tyre',
  'rear-right-outer': 'rear-right outer tyre',
};

const COOLDOWN_MS = 5 * 60000;

function eta(min) {
  if (min === null || min === undefined) return '';
  if (min <= 0) return 'now';
  return `in about ${min} min`;
}

function stopText(stop, speedKmph) {
  if (!stop) return 'no service stop on this route';
  const km = stop.km.toFixed(1);
  if (stop.behind) return `${stop.id}, ${km} km back (no service stop ahead on this route)`;
  const mins = speedKmph > 5 ? Math.round((stop.km / speedKmph) * 60) : null;
  const when = mins === null ? '' : mins < 1 ? ' (under 1 min)' : ` (~${mins} min)`;
  return `${stop.id}, ${km} km ahead${when}`;
}

export function describe(ev) {
  const { fraction } = progressOf(ev.route, ev.position);
  const service = nearestStopAhead(ev.route, fraction, 'service', ev.direction);
  const e = ev.evidence || {};
  const who = `${ev.vehicleId} (${ev.driver})`;
  let title;
  let action;
  let why;
  switch (ev.type) {
    case 'SLOW_LEAK':
      title = `Slow leak: ${TYRE_NAMES[e.tyre]} on ${who}`;
      why = `${e.psiNow} psi, falling ${Math.abs(e.psiPerMin)} psi/min over ${e.windowMin} min; unsafe below 85 psi ${eta(ev.etaMin)}.`;
      action = `Call driver: reduce speed and stop at ${stopText(service, ev.speedKmph)} to fix the tyre.`;
      break;
    case 'TYRE_UNSAFE':
      title = `Tyre unsafe: ${TYRE_NAMES[e.tyre]} on ${who}`;
      why = `${e.psiNow} psi, below the 85 psi safe limit.`;
      action = `Call driver now: pull over safely; nearest service ${stopText(service, ev.speedKmph)}.`;
      break;
    case 'RAPID_DEFLATION':
      title = `Rapid deflation: ${TYRE_NAMES[e.tyre]} on ${who}`;
      why = `Lost ${e.dropLastMin} psi in ${e.dropSecs} s, about ${e.fastPsiPerMin} psi/min (now ${e.psiNow} psi).`;
      action = 'Call driver now: hold the wheel straight, slow down gently, stop on the shoulder.';
      break;
    case 'OVERHEAT_RISK':
      title = `Engine heating up on ${who}`;
      why = `${e.tempNowC} °C, rising ${e.cPerMin} °C/min; reaches 110 °C ${eta(ev.etaMin)}.`;
      action = `Call driver: ease load and stop at ${stopText(service, ev.speedKmph)} to check coolant.`;
      break;
    case 'OVERHEAT':
      title = `Engine overheating on ${who}`;
      why = `${e.tempNowC} °C, above the 110 °C limit.`;
      action = 'Call driver now: stop safely and switch off the engine; send roadside help.';
      break;
    case 'FUEL_THEFT':
      title = `Possible fuel theft: ${who}`;
      why = `${e.unexplainedL} L gone in ${e.windowMin} min while parked with ignition off${e.atFuelStation ? ` at ${e.atFuelStation}` : ''}.`;
      action = 'Call driver and nearest supervisor now; check the tank cap and seal.';
      break;
    case 'FUEL_LEAK':
      title = `Possible fuel leak: ${who}`;
      why = `${e.unexplainedL} L more than the distance explains (${e.fuelDropL} L used, ~${e.expectedBurnL} L expected) in ${e.windowMin} min.`;
      action = `Call driver: stop at ${stopText(service, ev.speedKmph)} and check the fuel line.`;
      break;
    case 'REFUEL':
      title = `Refuel recorded: ${who}`;
      why = `${e.addedL} L added${e.atFuelStation ? ` at ${e.atFuelStation}` : ' outside a known fuel station'}.`;
      action = e.atFuelStation ? 'No action.' : 'Check the fuel bill: refuel was outside a known station.';
      break;
    default:
      title = `${ev.type} on ${who}`;
      why = '';
      action = '';
  }
  return { title, why, action, nearestService: service ? { id: service.id, km: +service.km.toFixed(1) } : null };
}

export class Router {
  constructor() {
    this.last = new Map(); // vehicle|key -> { sentAt, severity, etaMin }
  }

  // Returns [{ topic: 'critical'|'ops', alert }] (0 or 1 item).
  route(ev, now = ev.ts) {
    const id = `${ev.vehicleId}|${ev.key}`;
    const prev = this.last.get(id);

    if (ev.status === 'resolved') {
      if (!prev) return [];
      this.last.delete(id);
      return [{ topic: 'ops', alert: this.build(ev, 'resolved', now) }];
    }

    let severity = ev.severity;
    let escalated = false;
    if (prev) {
      const etaDropped = prev.etaMin > 0 && ev.etaMin !== null && ev.etaMin <= prev.etaMin * 0.6;
      const sevUp = rank(severity) > rank(prev.severity);
      const typeChanged = prev.type !== ev.type;
      const stale = now - prev.sentAt >= COOLDOWN_MS;
      if (!sevUp && !etaDropped && !typeChanged && !stale) return [];
      escalated = sevUp || etaDropped || (typeChanged && rank(severity) >= rank(prev.severity));
    }
    this.last.set(id, { sentAt: now, severity, etaMin: ev.etaMin, type: ev.type });
    if (severity === 'info') return [{ topic: 'ops', alert: this.build(ev, 'info', now) }];
    return [{ topic: severity === 'critical' ? 'critical' : 'ops', alert: this.build(ev, escalated ? 'escalated' : prev ? 'reminder' : 'new', now) }];
  }

  build(ev, kind, now) {
    const d = describe(ev);
    return {
      alertId: `${ev.vehicleId}-${ev.key}-${ev.ts}`,
      kind,
      vehicleId: ev.vehicleId,
      driver: ev.driver,
      type: ev.type,
      severity: kind === 'resolved' ? 'resolved' : ev.severity,
      etaMin: ev.etaMin ?? null,
      title: kind === 'resolved' ? `Cleared: ${d.title}` : d.title,
      why: kind === 'resolved' ? 'Readings are back in the normal range.' : d.why,
      action: kind === 'resolved' ? 'Condition no longer seen in live data.' : d.action,
      nearestService: d.nearestService,
      position: ev.position,
      route: ev.route,
      evidence: ev.evidence,
      eventTs: ev.ts,
      routedAt: now,
      simulated: true,
    };
  }
}

function rank(s) {
  return { info: 0, warning: 1, critical: 2 }[s] ?? 0;
}
