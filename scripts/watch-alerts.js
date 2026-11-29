// Live check: listens to the alert topics on Kafka for N minutes and reports what each truck raised.
// usage: node scripts/watch-alerts.js [minutes]
import { loadEnv, makeKafka, topics, groupId } from '../lib/kafka.js';

loadEnv();
const minutes = Number(process.argv[2] || 21);
const T = topics();
const EXPECTED = {
  'TRK-02': ['SLOW_LEAK'],
  'TRK-05': ['OVERHEAT_RISK', 'OVERHEAT'],
  'TRK-07': ['FUEL_THEFT'],
  'TRK-10': ['REFUEL'],
  'TRK-11': ['RAPID_DEFLATION', 'TYRE_UNSAFE', 'SLOW_LEAK'],
};
const seen = new Map();
const consumer = makeKafka('breakdown-radar-watch').consumer({ groupId: groupId(`watch-${Date.now()}`) });
await consumer.connect();
await consumer.subscribe({ topics: [T.critical, T.ops], fromBeginning: false });
const t0 = Date.now();
await consumer.run({
  eachMessage: async ({ topic, message }) => {
    const a = JSON.parse(message.value.toString());
    const k = `${a.vehicleId} ${a.type} ${a.kind}`;
    seen.set(k, (seen.get(k) || 0) + 1);
    console.log(((Date.now() - t0) / 60000).toFixed(1).padStart(5), topic.endsWith('critical') ? 'CRIT' : 'ops ', a.title, '|', a.why);
  },
});
setTimeout(async () => {
  await consumer.disconnect();
  const problems = [];
  for (const k of seen.keys()) {
    const [vid, type, kind] = k.split(' ');
    if (kind !== 'resolved' && !(EXPECTED[vid] || []).includes(type)) problems.push(`unexpected: ${k}`);
  }
  for (const [vid, types] of Object.entries(EXPECTED)) if (![...seen.keys()].some((k) => k.startsWith(vid + ' ') && types.includes(k.split(' ')[1]))) problems.push(`missing: ${vid} ${types.join('/')}`);
  console.log('\nSUMMARY', JSON.stringify(Object.fromEntries(seen), null, 1));
  console.log(problems.length ? 'PROBLEMS\n' + problems.join('\n') : 'ALL EXPECTED ALERTS SEEN, NO UNEXPECTED ALERTS');
  process.exit(problems.length ? 1 : 0);
}, minutes * 60000);
