// Stage 2 (processing): per-vehicle rolling windows, trend + time-to-unsafe -> br.events
import { loadEnv, runStage, topics } from '../lib/kafka.js';
import { VehicleState, step } from '../lib/detect.js';

loadEnv();
const T = topics();
const states = new Map();
await runStage({
  name: 'detector',
  input: T.clean,
  handle: ({ value }) => {
    const rec = JSON.parse(value);
    if (!states.has(rec.vehicleId)) states.set(rec.vehicleId, new VehicleState(rec.vehicleId));
    return step(states.get(rec.vehicleId), rec).map((ev) => ({ topic: T.events, key: rec.vehicleId, value: ev }));
  },
});
