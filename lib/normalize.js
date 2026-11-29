// Two simulated telematics vendors send different shapes and units.
// normalize() turns either into one canonical record, or returns { error } for the dead-letter topic.

export const TYRES = ['front-left', 'front-right', 'rear-left-outer', 'rear-left-inner', 'rear-right-inner', 'rear-right-outer'];

const KPA_PER_PSI = 6.894757;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function inRange(v, lo, hi) {
  return v !== null && v >= lo && v <= hi;
}

export function normalize(input, fleet) {
  let msg;
  try {
    msg = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    return { error: 'not valid JSON' };
  }
  if (!msg || typeof msg !== 'object') return { error: 'empty message' };

  let rec;
  if (msg.vendor === 'A') {
    rec = {
      vehicleId: msg.vehicleId,
      ts: Date.parse(msg.ts),
      lat: num(msg.lat),
      lon: num(msg.lon),
      speedKmph: num(msg.speedKmph),
      rpm: num(msg.rpm),
      engineTempC: num(msg.engineTempC),
      fuelL: num(msg.fuelL),
      tyresPsi: Array.isArray(msg.tyresPsi) ? msg.tyresPsi.map(num) : null,
      ignition: msg.ignition === true,
    };
  } else if (msg.vendor === 'B') {
    const truck = fleet?.[msg.vin];
    rec = {
      vehicleId: msg.vin,
      ts: num(msg.timestamp),
      lat: num(msg.position?.latitude),
      lon: num(msg.position?.longitude),
      speedKmph: num(msg.speed_mps) === null ? null : +(msg.speed_mps * 3.6).toFixed(1),
      rpm: num(msg.engine_rpm),
      engineTempC: num(msg.coolant_f) === null ? null : +(((msg.coolant_f - 32) * 5) / 9).toFixed(1),
      fuelL: num(msg.fuel_pct) === null || !truck ? null : +((msg.fuel_pct / 100) * truck.tankL).toFixed(1),
      tyresPsi: Array.isArray(msg.tyre_kpa) ? msg.tyre_kpa.map((k) => (num(k) === null ? null : +(k / KPA_PER_PSI).toFixed(2))) : null,
      ignition: msg.ign === 1 || msg.ign === true || msg.ign === '1',
    };
  } else {
    return { error: `unknown vendor ${JSON.stringify(msg.vendor)}` };
  }

  const truck = fleet?.[rec.vehicleId];
  if (!truck) return { error: `unknown vehicle ${JSON.stringify(rec.vehicleId)}` };
  if (!Number.isFinite(rec.ts)) return { error: 'missing or bad timestamp' };
  if (!inRange(rec.lat, -90, 90) || !inRange(rec.lon, -180, 180)) return { error: 'missing or bad position' };
  if (!inRange(rec.speedKmph, 0, 160)) return { error: 'speed out of range' };
  if (!inRange(rec.fuelL, 0, truck.tankL * 1.05)) return { error: 'fuel out of range' };
  if (!rec.tyresPsi || rec.tyresPsi.length !== TYRES.length) return { error: 'tyre array missing or wrong size' };

  // Out-of-range single sensors are kept but nulled, so one bad sensor does not drop the whole record.
  const flags = [];
  if (!inRange(rec.engineTempC, -30, 160)) { flags.push('engineTemp'); rec.engineTempC = null; }
  rec.tyresPsi = rec.tyresPsi.map((p, i) => {
    if (!inRange(p, 0, 200)) { flags.push(`tyre:${TYRES[i]}`); return null; }
    return p;
  });

  return {
    record: {
      ...rec,
      driver: truck.driver,
      route: truck.route,
      direction: truck.direction,
      tankL: truck.tankL,
      vendor: msg.vendor,
      sensorFlags: flags,
    },
  };
}
