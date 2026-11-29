// Creates the pipeline topics (idempotent) and prints offsets for every topic under our prefix.
import { loadEnv, makeKafka, topics } from '../lib/kafka.js';

loadEnv();
const admin = makeKafka('breakdown-radar-setup').admin();
await admin.connect();

const want = Object.values(topics());
const existing = new Set(await admin.listTopics());
const missing = want.filter((t) => !existing.has(t));
if (missing.length) {
  await admin.createTopics({
    waitForLeaders: true,
    topics: missing.map((topic) => ({
      topic,
      numPartitions: 2,
      replicationFactor: 1,
      configEntries: [{ name: 'retention.ms', value: String(6 * 60 * 60 * 1000) }],
    })),
  });
  console.log('created', missing);
}

const prefix = process.env.TOPIC_PREFIX;
for (const t of (await admin.listTopics()).filter((x) => x.startsWith(prefix)).sort()) {
  const offs = await admin.fetchTopicOffsets(t);
  console.log(t, offs.map((o) => `p${o.partition}:${o.high}`).join(' '));
}
await admin.disconnect();
