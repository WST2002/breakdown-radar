// Fleet manager view: reads the pipeline's output topics and streams them to the browser (Server-Sent Events).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, makeKafka, topics, groupId } from '../lib/kafka.js';
import { ROUTES, STOPS, stopPosition } from '../lib/geo.js';

loadEnv();
const T = topics();
const PORT = Number(process.env.PORT || 8080);
const here = path.dirname(fileURLToPath(import.meta.url));
const page = fs.readFileSync(path.join(here, '..', 'dashboard', 'index.html'));

const kafka = makeKafka('breakdown-radar-dashboard');
const vehicles = new Map();
const lastRaw = new Map(); // vehicleId -> latest raw device message (string), for the Raw -> Clean view
const alerts = [];
const deadLetters = [];
const clients = new Set();
let throughput = {};

function broadcast(type, data) {
  const line = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(line);
}

async function startConsumer() {
  const consumer = kafka.consumer({ groupId: groupId(`dashboard-${process.pid}-${Date.now()}`) });
  await consumer.connect();
  // Topics keep 30 minutes, so replaying from the start shows recent alerts as soon as the page opens.
  await consumer.subscribe({ topics: [T.raw, T.clean, T.critical, T.ops, T.dlq], fromBeginning: true });
  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      if (topic === T.raw) {
        const key = message.key?.toString();
        if (key) lastRaw.set(key, message.value.toString());
        return;
      }
      const v = JSON.parse(message.value.toString());
      if (topic === T.clean) {
        vehicles.set(v.vehicleId, v);
      } else if (topic === T.dlq) {
        deadLetters.unshift(v);
        deadLetters.length = Math.min(deadLetters.length, 20);
        broadcast('dlq', v);
      } else {
        const a = { ...v, channel: topic === T.critical ? 'critical' : 'ops' };
        alerts.unshift(a);
        alerts.length = Math.min(alerts.length, 80);
        broadcast('alert', a);
      }
    },
  });
  consumer.on(consumer.events.CRASH, () => setTimeout(() => startConsumer().catch(console.error), 5000));
}

// Messages per topic, from Kafka offsets, so the page shows the pipeline moving stage by stage.
async function pollThroughput() {
  const admin = kafka.admin();
  await admin.connect();
  let prev = {};
  let prevAt = Date.now();
  setInterval(async () => {
    try {
      const now = Date.now();
      const cur = {};
      for (const [name, t] of Object.entries(T)) {
        cur[name] = (await admin.fetchTopicOffsets(t)).reduce((a, o) => a + Number(o.high), 0);
      }
      const secs = (now - prevAt) / 1000;
      throughput = Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, { total: v, perSec: prev[k] === undefined ? 0 : +((v - prev[k]) / secs).toFixed(1) }]));
      prev = cur;
      prevAt = now;
      broadcast('throughput', throughput);
    } catch (e) {
      console.error('[dashboard] offsets failed:', e.message);
    }
  }, 5000);
}

setInterval(() => broadcast('vehicles', [...vehicles.values()]), 2000);
setInterval(() => broadcast('pairs', Object.fromEntries([...lastRaw].filter(([k]) => vehicles.has(k)).map(([k, raw]) => [k, { raw, clean: vehicles.get(k) }]))), 2000);

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.endsWith('/stream')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: init\ndata: ${JSON.stringify({
      routes: Object.fromEntries(Object.entries(ROUTES).map(([k, r]) => [k, { name: r.name, path: r.path }])),
      stops: STOPS.map((s) => ({ ...s, pos: stopPosition(s) })),
      alerts, deadLetters, vehicles: [...vehicles.values()], throughput, topics: T,
    })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.endsWith('/health')) { res.writeHead(200); res.end('ok'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
});

await startConsumer();
await pollThroughput();
server.listen(PORT, () => console.log(`[dashboard] http://localhost:${PORT}`));
