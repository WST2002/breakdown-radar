// Simulated corridors (approximate highway shapes) and stops along them.
// All place markers are generic stop IDs, not real businesses.

export const ROUTES = {
  'DEL-JAI': {
    name: 'Delhi to Jaipur (NH48)',
    path: [
      [28.5355, 77.0910], [28.4595, 77.0266], [28.3489, 76.9441], [28.2020, 76.8180],
      [28.0540, 76.6230], [27.8770, 76.4060], [27.6920, 76.1950], [27.5230, 76.0100],
      [27.3520, 75.9100], [27.1480, 75.8530], [26.9124, 75.7873],
    ],
  },
  'MUM-PUN': {
    name: 'Mumbai to Pune (Expressway)',
    path: [
      [19.0330, 73.0297], [18.9890, 73.1180], [18.9200, 73.2050], [18.8440, 73.2830],
      [18.7700, 73.3620], [18.7480, 73.4070], [18.7120, 73.5160], [18.6600, 73.6550],
      [18.6150, 73.7520], [18.5600, 73.8170], [18.5204, 73.8567],
    ],
  },
  'BLR-CHE': {
    name: 'Bengaluru to Chennai (NH48)',
    path: [
      [12.9716, 77.5946], [12.9800, 77.7500], [12.9600, 77.9500], [12.9200, 78.1500],
      [12.8800, 78.3800], [12.9100, 78.6500], [12.9300, 78.9500], [12.9400, 79.1300],
      [12.9500, 79.3400], [12.9800, 79.6500], [13.0400, 79.9500], [13.0827, 80.2707],
    ],
  },
};

// kind: service = workshop bay that can fix tyres/cooling; fuel = fuel station; depot = fleet depot
export const STOPS = [
  { id: 'SB-DJ-1', kind: 'service', route: 'DEL-JAI', at: 0.22 },
  { id: 'FS-DJ-1', kind: 'fuel', route: 'DEL-JAI', at: 0.35 },
  { id: 'SB-DJ-2', kind: 'service', route: 'DEL-JAI', at: 0.55 },
  { id: 'FS-DJ-2', kind: 'fuel', route: 'DEL-JAI', at: 0.7 },
  { id: 'SB-DJ-3', kind: 'service', route: 'DEL-JAI', at: 0.86 },
  { id: 'SB-MP-0', kind: 'service', route: 'MUM-PUN', at: 0.08 },
  { id: 'SB-MP-1', kind: 'service', route: 'MUM-PUN', at: 0.3 },
  { id: 'FS-MP-1', kind: 'fuel', route: 'MUM-PUN', at: 0.48 },
  { id: 'SB-MP-2', kind: 'service', route: 'MUM-PUN', at: 0.75 },
  { id: 'SB-BC-1', kind: 'service', route: 'BLR-CHE', at: 0.18 },
  { id: 'FS-BC-1', kind: 'fuel', route: 'BLR-CHE', at: 0.4 },
  { id: 'SB-BC-2', kind: 'service', route: 'BLR-CHE', at: 0.6 },
  { id: 'FS-BC-2', kind: 'fuel', route: 'BLR-CHE', at: 0.78 },
  { id: 'SB-BC-3', kind: 'service', route: 'BLR-CHE', at: 0.9 },
];

export function haversineKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const lengthCache = new Map();
export function routeLengthKm(routeId) {
  if (!lengthCache.has(routeId)) {
    const p = ROUTES[routeId].path;
    let km = 0;
    for (let i = 1; i < p.length; i++) km += haversineKm(p[i - 1], p[i]);
    lengthCache.set(routeId, km);
  }
  return lengthCache.get(routeId);
}

// Point at fraction f (0..1) of the route by distance.
export function pointAt(routeId, f) {
  const p = ROUTES[routeId].path;
  const target = Math.min(Math.max(f, 0), 1) * routeLengthKm(routeId);
  let acc = 0;
  for (let i = 1; i < p.length; i++) {
    const seg = haversineKm(p[i - 1], p[i]);
    if (acc + seg >= target) {
      const t = seg === 0 ? 0 : (target - acc) / seg;
      return [p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t];
    }
    acc += seg;
  }
  return p[p.length - 1];
}

export function stopPosition(stop) {
  return pointAt(stop.route, stop.at);
}

// Fraction along the route closest to a position (sampled; good enough for a few hundred km).
export function progressOf(routeId, pos) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i <= 400; i++) {
    const f = i / 400;
    const d = haversineKm(pointAt(routeId, f), pos);
    if (d < bestD) { bestD = d; best = f; }
  }
  return { fraction: best, offRouteKm: bestD };
}

// Nearest stop of a kind ahead of the vehicle (in driving direction), with road distance.
export function nearestStopAhead(routeId, fraction, kind = 'service', direction = 1) {
  const len = routeLengthKm(routeId);
  const ahead = STOPS.filter((s) => s.route === routeId && s.kind === kind && (s.at - fraction) * direction >= -0.005)
    .map((s) => ({ ...s, km: Math.abs(s.at - fraction) * len }))
    .sort((a, b) => a.km - b.km);
  if (ahead.length) return ahead[0];
  const any = STOPS.filter((s) => s.route === routeId && s.kind === kind)
    .map((s) => ({ ...s, km: Math.abs(s.at - fraction) * len, behind: true }))
    .sort((a, b) => a.km - b.km);
  return any[0] || null;
}

// Is the position within radiusKm of a stop of this kind?
export function atStop(routeId, pos, kind, radiusKm = 0.6) {
  return STOPS.find((s) => s.route === routeId && s.kind === kind && haversineKm(stopPosition(s), pos) <= radiusKm) || null;
}
