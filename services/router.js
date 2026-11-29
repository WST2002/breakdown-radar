// Stage 3 (routing): dedup, escalation, plain-language action + nearest stop -> br.alerts.critical / br.alerts.ops
import { loadEnv, runStage, topics } from '../lib/kafka.js';
import { Router } from '../lib/route-alerts.js';

loadEnv();
const T = topics();
const router = new Router();
await runStage({
  name: 'router',
  input: T.events,
  handle: ({ value }) => {
    const ev = JSON.parse(value);
    return router.route(ev, Date.now()).map(({ topic, alert }) => ({ topic: topic === 'critical' ? T.critical : T.ops, key: ev.vehicleId, value: alert }));
  },
});
