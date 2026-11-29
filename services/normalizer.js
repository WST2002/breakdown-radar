// Stage 1 (transformation): validate, convert vendor B units, enrich with fleet data -> br.clean, bad input -> br.dlq
import { loadEnv, runStage, topics } from '../lib/kafka.js';
import { normalize } from '../lib/normalize.js';
import { FLEET } from '../lib/fleet.js';

loadEnv();
const T = topics();
await runStage({
  name: 'normalizer',
  input: T.raw,
  handle: ({ key, value }) => {
    const n = normalize(value, FLEET);
    if (n.error) return [{ topic: T.dlq, key: key || 'unknown', value: { error: n.error, raw: String(value).slice(0, 500), at: Date.now() } }];
    return [{ topic: T.clean, key: n.record.vehicleId, value: n.record }];
  },
});
