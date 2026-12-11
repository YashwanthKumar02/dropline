# Load test results

Rule for this file: every number comes from a tool's output (`load/report.mjs` for k6, `npm run load:verify` for
the table). Nothing is estimated. Anything not measured says **not measured**.

## Deployed stage (AWS)

**Status: not run yet.** The stack hasn't been deployed; fill this section from a real run.

| Field | Value |
|---|---|
| Date | not measured |
| Region | not measured |
| Stack parameters | not measured (copy `parameter_overrides` from infra/samconfig.toml, incl. ConcurrencyCap) |
| k6 machine and network | not measured (e.g. laptop on home broadband) |
| Command | `DROP_ID=<id> make load` (k6 in Docker: `grafana/k6 run --summary-export ... load/drop.js`, defaults VUS=500, RAMP=1m, HOLD=2m) |

| Endpoint | Requests | p50 | p95 | p99 |
|---|---|---|---|---|
| session | not measured | not measured | not measured | not measured |
| join_queue | not measured | not measured | not measured | not measured |
| queue_me | not measured | not measured | not measured | not measured |
| reserve | not measured | not measured | not measured | not measured |
| checkout | not measured | not measured | not measured | not measured |

| Measure | Value |
|---|---|
| Request rate | not measured |
| Error rate (429, 5xx, network) | not measured |
| Journeys: bought / sold out / never admitted / other | not measured |
| Oversells (`load:verify`) | not measured |
| Invariant checks (`load:verify`) | not measured |
| Oversell alarm state after the run | not measured |

### How to run it and fill this in

```bash
export AWS_REGION=...                       # same as the deploy
DROP_ID=run1 STARTS_IN=60 STOCK=500 make seed
# The admitter only ticks the stack's DropId: set DropId=run1 in infra/samconfig.toml and `make deploy` first
# (each run needs a fresh drop, because the seed script refuses to overwrite one).
DROP_ID=run1 make load                       # ~3.5 min
sleep 10                                     # GSI1 (orders by drop) is eventually consistent
DROP_ID=run1 make verify                     # exit code 1 if any hard invariant fails
node load/report.mjs load/results/summary.json   # paste its tables above
```

What to expect, so a surprise is noticed: API Gateway throttles at 200 rps, and 500 shoppers polling every 2 s
ask for ~250 rps, so **some 429s are expected and intended** (clients back off). Expired holds come back on sale,
so "sold out" journeys can still end in a purchase later. `remaining + HELD + CONFIRMED == totalStock` may show
WARN for a few seconds after the run while a TTL restock is still in the stream; the other three rules must pass.

## Local smoke run (not a performance result)

Purpose: prove the k6 script and the verify script work end to end before spending anything on AWS. **These
latencies are DynamoDB Local + a single Node process on a laptop; they say nothing about AWS performance.**

| Field | Value |
|---|---|
| Date | 2026-12-11 |
| Environment | Windows 11 laptop; `api/scripts/local-server.ts` (Node 26) + DynamoDB Local in Docker; k6 in Docker |
| Drop | `smoke`, 50 units, BATCH_SIZE=100 |
| Command | `docker run grafana/k6 run -e API_URL=http://host.docker.internal:3001 -e DROP_ID=smoke -e VUS=40 -e RAMP=10s -e HOLD=40s -e MAX_WAIT_S=60 --summary-export=... /load/drop.js` |

| Endpoint | Requests | p50 | p95 | p99 |
|---|---|---|---|---|
| session | 842 | 2.7 ms | 15.0 ms | 25.8 ms |
| join_queue | 842 | 26.7 ms | 102.8 ms | 132.7 ms |
| queue_me | 2035 | 10.3 ms | 44.7 ms | 73.8 ms |
| reserve | 842 | 24.3 ms | 74.1 ms | 93.5 ms |
| checkout | 50 | 32.0 ms | 103.8 ms | 137.5 ms |

| Measure | Value |
|---|---|
| Total requests | 4,611 |
| Request rate | 51.9 req/s |
| Error rate (429, 5xx, network) | 0.00% |
| Journeys by outcome | not measured (the per-outcome counters were added after this run) |
| `load:verify` | totalStock 50, remaining 0, HELD 0, CONFIRMED 50, orders 50, **oversells 0**; all 4 rules PASS |

Note: DynamoDB Local runs transactions one at a time, so this run had no `TransactionConflict` contention on the
META item. That (the interesting part) only shows up against real DynamoDB.
