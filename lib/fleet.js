// Simulated fleet master data (what a fleet's vehicle registry would hold).
const ROUTE_IDS = ['DEL-JAI', 'MUM-PUN', 'BLR-CHE'];

export const FLEET = Object.fromEntries(
  Array.from({ length: 12 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    const id = `TRK-${n}`;
    return [id, {
      id,
      driver: `Driver D-${n}`,
      route: ROUTE_IDS[i % 3],
      direction: i % 2 === 0 ? 1 : -1,
      vendor: i % 4 === 3 ? 'B' : 'A',
      tankL: 400,
      basePsi: 105,
      cruiseKmph: 58 + (i % 5) * 4,
    }];
  }),
);
