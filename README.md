# Breakdown Radar

**Catch slow tyre leaks, overheating engines and fuel theft while the truck is still moving, and tell the fleet manager what to do before it stops on the highway.**

Built for Configure 2026 (Condense × Bosch Mobility). The whole pipeline runs on Condense.

**Live dashboard (running on Condense):** https://app.condense.io/40a959b5-4029-4597-94df-1589b7a6890c

![Breakdown Radar dashboard](docs/dashboard.png)

## The problem

A loaded truck on the Delhi to Jaipur highway has a slow puncture on an inner rear tyre. Nobody sees it. Forty minutes later the tyre fails, the truck is stuck on the shoulder, the cargo is late and the repair costs several times what a stop at the next service bay would have cost. The same story repeats with an engine that heats up a little more every minute, and with diesel that disappears from a parked truck at night. The demo uses three Indian freight corridors; the same pattern applies to any long-haul route.

Fleet managers already get telematics data. What they get is raw numbers from different devices in different units, and threshold alarms that fire only when the tyre is already flat. They need to know **which truck, what is going wrong, how much time is left, and where the driver should stop**, early enough to act.

## What Breakdown Radar does

- **Slow tyre leak:** follows the pressure trend of each of the six tyres, ignores up to two bad readings in a row, and estimates the minutes until the tyre goes below the safe limit (85 psi).
- **Engine heating up:** follows the coolant temperature trend and warns before it reaches 110 °C, with the time left.
- **Fuel theft or leak:** compares the fuel that disappeared with the fuel the distance driven explains. A drop while parked with the ignition off is flagged as possible theft; a drop the distance does not explain while driving or idling is flagged as a possible leak; a refuel is recorded, not raised as an alarm.
- **Rapid deflation:** a fast pressure drop (measured in psi per minute over the last minute, as in a blowout) goes straight to the critical channel.
- **Alerts a person can act on:** every alert says what, why (the numbers), the time left where it applies, and the next step, for example *"Call driver: reduce speed and stop at SB-MP-2, 8.2 km ahead (~8 min) to fix the tyre."* Alerts are de-duplicated, re-sent when the time left drops sharply or the problem changes (escalation), and cleared only when enough fresh readings show the condition is gone; missing sensor data never clears an alert.
- **Two telematics vendors, one view:** vendor A sends °C, psi and litres; vendor B sends °F, kPa and fuel percent. The pipeline converts both into one format. Messages that cannot be read go to a dead-letter topic and are shown in the dashboard's *Rejected* tab, so one broken device never stops the pipeline.

## How it uses Condense

All five stages are Condense applications built from this repository (one image, `breakdown-radar`, published as a Transform; the `STAGE` variable picks the stage). They talk only through Kafka topics on the Condense-managed cluster.

![Architecture](docs/architecture.png)

| Stage (Condense app) | Reads | Writes | What it does |
|---|---|---|---|
| `fleet-sim` | – | `br.raw` | 12 simulated trucks on 3 highway corridors, two vendor formats, faults on a fixed 20-minute cycle |
| `normalizer` | `br.raw` | `br.clean`, `br.dlq` | validation, unit conversion, enrichment with route, driver and tank size |
| `detector` | `br.clean` | `br.events` | per-truck rolling windows (8 min), median filter, least-squares trend, time to unsafe, fuel vs distance |
| `router` | `br.events` | `br.alerts.critical`, `br.alerts.ops` | de-duplication, escalation, plain-language action, nearest service stop ahead |
| `fleet-dashboard` | `br.clean`, `br.alerts.*`, `br.dlq` | – | live map, alert feed, fleet table, rejected messages, messages per second per topic; served through Condense HTTPS ingress |

**Why custom applications, not library connectors:** the source is a simulated fleet (no real device API to connect to), and every stage keeps per-truck state (rolling windows, open alerts), which needs custom code. So each stage is its own Condense application, built and published on Condense, deployed with its own environment, logs and metrics, and connected only through Condense-managed Kafka topics. Condense lists every deployed application node as a connector; the workspace uses 6 of the 10 allowed (the 5 stages plus the environment-check simulator from 27 Nov, which is not part of the pipeline).

All topics use the team prefix `wageesha-tripathi_`. Every stage reconnects to Kafka on its own and serves a `/health` status endpoint (the dashboard serves the web page on the same port).

**Judge access:** the pipeline runs in the Condense workspace **"Wageesha Tripathi"** (organisation *Configure*, Sandbox environment). The organisers' accounts are already members of this workspace. Pipelines → list view shows the services `fleet-sim`, `normalizer`, `detector`, `router` and `fleet-dashboard` with their logs and observability. The dashboard link above is public.

**Deployed versions on Condense (application `breakdown-radar`):** fleet-sim, router and fleet-dashboard run 1.0.7 (built from commit 32ef249); normalizer and detector run 1.0.6, whose stage code is identical to that commit.

## What the user sees

- **Map:** the three corridors, every truck as a dot (green = fine, amber = warning, red = critical) with a label on trucks that have an alert. Buttons zoom to each corridor; clicking an alert flies the map to that truck.
- **Pipeline strip:** each Condense stage and topic with live messages per second and totals, read from Kafka offsets.
- **Alerts:** critical and ops channels, escalations and clearances, newest first.
- **Fleet:** speed, engine temperature, lowest tyre pressure, fuel and vendor for all 12 trucks.
- **Raw → Clean:** one truck's latest device message from `br.raw` next to its normalised record from `br.clean`, with the converted fields highlighted.
- **Rejected:** what the dead-letter topic received and why.

## Simulated data (what is real and what is not)

The truck data is **simulated** by `fleet-sim` (no real vehicles, no personal data). Routes follow the approximate shape of real highways; stop IDs such as `SB-MP-2` (service bay) and `FS-DJ-1` (fuel station) are generic markers, not real businesses. The fault plan repeats every 20 minutes so that anyone opening the dashboard sees every scenario within one cycle:

| Truck | Scenario | Minute in cycle |
|---|---|---|
| TRK-02 | slow leak, rear-left outer tyre, speeds up at minute 7, fixed at 16 | 1–16 |
| TRK-05 | engine overheating, driver stops at minute 13 | 3–13 |
| TRK-07 | fuel theft while parked at night (6 L/min for 5 min) | 6–11 |
| TRK-10 | refuel at a fuel station (must **not** alert) | 9–12 |
| TRK-04 | one bad tyre reading of 0 psi from vendor B (must **not** alert) | 4 |
| TRK-11 | blowout, rear-right outer tyre | 12–19 |
| TRK-07, TRK-10 | parked trucks' devices are asleep for the first 5.5 minutes of each cycle | 0–5.5 |
| all | about one malformed device message every 90 s (goes to `br.dlq`) | – |

## Measured results

`npm test` runs the simulator through the real normaliser, detector and router code (no Kafka, same logic as the deployed stages), once for one 20-minute cycle and once for three cycles in a row, and checks the outcome. Current result: **18 of 18 checks pass**:

- the slow leak is caught in under 8 minutes (at the first alert the pressure trend projected about 52 minutes to the unsafe limit), escalates to critical and clears after the fix;
- the overheating warning comes before 110 °C;
- fuel theft reaches the critical channel;
- the refuel and the single bad reading raise no alert;
- the blowout is critical;
- a parked truck losing fuel with the engine running is reported as a leak, not theft;
- the seven trucks without a real fault (TRK-04 included) raise no alert at all;
- over three cycles, every fault is caught again in every cycle, nothing at the cycle boundaries looks like a fault, and the healthy trucks stay quiet;
- edge cases: two bad tyre readings in a row raise nothing, a single fuel-sensor jump raises nothing, a tyre sensor that stops reporting does not clear an open alert, a just-repaired tyre is not reported as leaking, and a change from theft to leak on the same truck is sent as a new alert;
- malformed messages reach the dead-letter path;
- alert text names the tyre, the time left and a service stop.

On Condense the pipeline carries about 5 to 6 messages per second end to end (12 trucks every 2 seconds, fewer while the parked trucks are offline at the start of each cycle, plus the bad messages).

## Submission references

- Repository: https://github.com/WST2002/breakdown-radar (MIT licence)
- The exact commit judged is the full SHA given in the submission form.
- Submission zip (architecture + Condense pipeline images): [submission/Wageesha-Tripathi.zip](submission/Wageesha-Tripathi.zip)

## Run it yourself

Requirements: Node.js 20+, access to a Kafka cluster (the Condense sandbox cluster or any Kafka with SCRAM-SHA-512).

```bash
npm ci
npm test                      # full-cycle logic test, no Kafka needed
cp .env.example .env          # fill in your Kafka values
```

Create the six topics `<prefix>br.raw`, `br.clean`, `br.events`, `br.alerts.critical`, `br.alerts.ops`, `br.dlq` (on the Condense sandbox use the Kafka dashboard's *Bulk create*; elsewhere `npm run topics` creates them if your user may create topics). Then start each stage in its own terminal:

```bash
npm run sim
npm run normalizer
npm run detector
npm run router
PORT=8091 npm run dashboard   # open http://localhost:8091
```

### On Condense

1. Applications → Create Application (JavaScript) → put this repository in the workspace → Publish as **Transform** (image `breakdown-radar`), with *Expose HTTPs Server* on.
2. Pipelines → Add → Transform → `breakdown-radar` → deploy it five times, once per stage, with `STAGE` = `sim`, `normalizer`, `detector`, `router`, `dashboard`.
3. The dashboard deployment gets an HTTPS ingress link (HTTPS port 8080).

### Configuration

| Variable | Required | Meaning |
|---|---|---|
| `STAGE` | yes (in the container) | `sim`, `normalizer`, `detector`, `router` or `dashboard` |
| `KAFKA_BROKERS` | yes | bootstrap servers, comma separated |
| `KAFKA_USERNAME` | yes | SCRAM-SHA-512 user |
| `KAFKA_PASSWORD` | yes | SCRAM-SHA-512 password (on Condense: Kafka dashboard → Monitoring → Connection details; it is not the portal login password) |
| `TOPIC_PREFIX` | yes | team prefix for topics and consumer groups |
| `KAFKA_SSL` | no | `true` for SASL_SSL clusters (default plain, as on the Condense sandbox) |
| `TICK_MS` | no | simulator tick, default 2000 |
| `PORT` | no | HTTP port for the dashboard and the status endpoints, default 8080 |

## Tech stack

Node.js 20 (ES modules), kafkajs, Node's built-in test runner, plain HTML + Leaflet for the dashboard with OpenStreetMap tiles, Docker (node:20-alpine), Condense applications, Condense-managed Kafka and Condense HTTPS ingress.

## Challenges

- The Kafka SCRAM password is different from the Condense portal password; the first simulator connected but produced nothing until the right password was used.
- The sandbox ACL lets a team read and write its topics but not create them from a client, so topics are created in the Kafka dashboard.
- The Condense ingress serves the app under a path prefix, so the dashboard builds its stream URL from the page path instead of assuming the site root.
- Telling theft from a refuel and from normal burn needed the distance driven, not only the fuel level.

## Limitations

- The data is simulated; thresholds (85 psi, 110 °C, 0.36 L/km) are typical values for a loaded heavy truck, not tuned on a real fleet.
- Detector state lives in memory per stage; after a restart each truck needs about three minutes of data before trends are reported.
- Processing errors inside a stage are parked on `br.dlq` with the reason; there is no automatic replay from the dead-letter topic yet.
- Alerts are shown on the dashboard; sending them to the driver's phone (SMS or WhatsApp) is not built.

## Next steps

- Read real devices through a Condense input connector instead of the simulator.
- Send critical alerts to the driver and the fleet supervisor on their phones, with an acknowledge button.
- Learn per-truck baselines (load, season, tyre brand) instead of fixed thresholds.
- Keep detector state in a compacted Kafka topic so restarts lose nothing.

## Declarations

- **Reused code or assets:** none for the backend or pipeline; everything was written during the build window (see the commit history). Libraries: kafkajs (MIT), Leaflet (BSD-2-Clause, from cdnjs), map tiles © OpenStreetMap contributors (ODbL).
- **AI tools:** an AI coding assistant helped write code, tests and documentation; every change was run and checked with the 18-test suite and on the live Condense pipeline.
- **Outside help:** none.

## Licence

MIT, see [LICENSE](LICENSE).

---

Made by **Wageesha Tripathi** · [LinkedIn](https://www.linkedin.com/in/wst2002/) · [Email](mailto:tripathiwageesha2002@gmail.com) · [GitHub](https://github.com/WST2002)
