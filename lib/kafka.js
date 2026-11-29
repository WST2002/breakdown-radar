import { Kafka, logLevel } from 'kafkajs';

process.env.KAFKAJS_NO_PARTITIONER_WARNING = '1';
import fs from 'node:fs';
import { serveHealth } from './health.js';

export function loadEnv(file = '.env') {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

export function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}: set it in the Condense app environment or in .env`);
  return v;
}

export function topics() {
  const p = process.env.TOPIC_PREFIX || 'wageesha-tripathi_';
  return {
    raw: `${p}br.raw`,
    clean: `${p}br.clean`,
    events: `${p}br.events`,
    critical: `${p}br.alerts.critical`,
    ops: `${p}br.alerts.ops`,
    dlq: `${p}br.dlq`,
  };
}

export function groupId(name) {
  return `${process.env.TOPIC_PREFIX || 'wageesha-tripathi_'}br.${name}`;
}

export function makeKafka(clientId) {
  return new Kafka({
    clientId,
    brokers: requireEnv('KAFKA_BROKERS').split(','),
    ssl: process.env.KAFKA_SSL === 'true',
    sasl: {
      mechanism: 'scram-sha-512',
      username: requireEnv('KAFKA_USERNAME'),
      password: requireEnv('KAFKA_PASSWORD'),
    },
    connectionTimeout: 10000,
    requestTimeout: 30000,
    retry: { initialRetryTime: 500, retries: 20, maxRetryTime: 30000 },
    logLevel: logLevel.WARN,
  });
}

// Runs a consume -> transform -> produce stage and keeps it alive across broker drops.
export async function runStage({ name, input, handle }) {
  const kafka = makeKafka(`breakdown-radar-${name}`);
  const producer = kafka.producer({ allowAutoTopicCreation: false });
  const consumer = kafka.consumer({ groupId: groupId(name), sessionTimeout: 30000 });
  let stats = { in: 0, out: 0, errors: 0 };

  const send = async (messages) => {
    const byTopic = new Map();
    for (const m of messages) {
      if (!byTopic.has(m.topic)) byTopic.set(m.topic, []);
      byTopic.get(m.topic).push({ key: m.key, value: JSON.stringify(m.value) });
    }
    if (byTopic.size === 0) return;
    await producer.sendBatch({ topicMessages: [...byTopic].map(([topic, msgs]) => ({ topic, messages: msgs })) });
    stats.out += messages.length;
  };

  const start = async () => {
    await producer.connect();
    await consumer.connect();
    await consumer.subscribe({ topics: [].concat(input), fromBeginning: false });
    await consumer.run({
      eachMessage: async ({ topic, message }) => {
        stats.in++;
        try {
          const out = await handle({ topic, key: message.key?.toString(), value: message.value?.toString() });
          if (out?.length) await send(out);
        } catch (err) {
          stats.errors++;
          console.error(`[${name}] handle failed:`, err.message);
          // Keep the message instead of dropping it: park it on the dead-letter topic with the reason.
          await send([{ topic: topics().dlq, key: message.key?.toString() || 'unknown', value: { error: `${name}: ${err.message}`, raw: String(message.value).slice(0, 500), at: Date.now() } }]).catch((e) => console.error(`[${name}] dlq failed:`, e.message));
        }
      },
    });
    console.log(`[${name}] running: ${[].concat(input).join(', ')}`);
  };

  // kafkajs retries and rejoins by itself after retriable errors; for anything else exit so the
  // platform restarts the container with a clean client.
  consumer.on(consumer.events.CRASH, ({ payload }) => {
    console.error(`[${name}] consumer crashed: ${payload.error?.message} (restart by client: ${payload.restart})`);
    if (!payload.restart) process.exit(1);
  });

  setInterval(() => console.log(`[${name}] in=${stats.in} out=${stats.out} errors=${stats.errors}`), 30000).unref();

  const stop = async () => {
    await consumer.disconnect().catch(() => {});
    await producer.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  serveHealth(name, () => stats);
  await start();
  return { send };
}
