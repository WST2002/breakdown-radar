// Stage 0 (ingestion): simulated telematics from two vendors -> br.raw
import { loadEnv, makeKafka, topics } from '../lib/kafka.js';
import { FleetSim } from '../lib/sim.js';
import { serveHealth } from '../lib/health.js';

loadEnv();
const TICK_MS = Number(process.env.TICK_MS || 2000);
const producer = makeKafka('breakdown-radar-sim').producer({ allowAutoTopicCreation: false });
const sim = new FleetSim(Number(process.env.SIM_START_MS || Date.now()));
let sent = 0;

async function connect() {
  for (;;) {
    try { await producer.connect(); return; } catch (e) { console.error('[sim] connect failed, retrying:', e.message); await new Promise((r) => setTimeout(r, 5000)); }
  }
}

serveHealth('sim', () => ({ sent }));
await connect();
console.log(`[sim] producing to ${topics().raw} every ${TICK_MS} ms`);
setInterval(async () => {
  const msgs = sim.tick(Date.now()).map((value) => {
    let key = 'unknown';
    try { const m = JSON.parse(value); key = m.vehicleId || m.vin || 'unknown'; } catch { /* malformed on purpose */ }
    return { key, value };
  });
  try {
    await producer.send({ topic: topics().raw, messages: msgs });
    sent += msgs.length;
  } catch (e) {
    console.error('[sim] send failed:', e.message);
  }
}, TICK_MS);
setInterval(() => console.log(`[sim] sent=${sent}`), 30000);
process.on('SIGTERM', async () => { await producer.disconnect().catch(() => {}); process.exit(0); });
