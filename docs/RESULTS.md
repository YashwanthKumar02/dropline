# Load test results

Rule for this file: every number comes from a tool's output (`load/report.mjs` for k6, `npm run load:verify` for
the table). Nothing is estimated. Anything not measured says **not measured**.

## Deployed stage (AWS)

**Status: run 1 done (2026-12-12).** Every number below is copied from `load/report.mjs`, `npm run load:verify` or
CloudWatch for the run window. Nothing is estimated.

| Field | Value |
|---|---|
| Date | 2026-12-12 |
| Region | ap-southeast-2 (Sydney) |
| Stack parameters | Stage=dev DropId=demo BatchSize=100 ConcurrencyCap=0 (no reserved concurrency) |
| Account Lambda concurrency limit | **10** (new-account default; `aws lambda get-account-settings`) |
| k6 machine and network | Windows 11 laptop in Hyderabad, home broadband, k6 in Docker (India to Sydney adds ~250 ms per request) |
| Command | `docker run grafana/k6 run -e API_URL=<ApiUrl> -e DROP_ID=demo --summary-export=... /load/drop.js` (defaults: VUS=500, RAMP=1m, HOLD=2m) |

| Endpoint | Requests | p50 | p95 | p99 |
|---|---|---|---|---|
| session | 42612 | 258.3 ms | 271.4 ms | 286.8 ms |
| join_queue | 8380 | 262.0 ms | 313.1 ms | 357.5 ms |
| queue_me | 8618 | 261.4 ms | 295.1 ms | 346.6 ms |
| reserve | 2436 | 262.9 ms | 314.0 ms | 600.7 ms |
| checkout | 969 | 264.1 ms | 392.7 ms | 1269.4 ms |

Latencies include every response (throttled ones too) and the ~250 ms India-to-Sydney round trip.

| Measure | Value |
|---|---|
| Total requests | 63015 in ~3.6 min |
| Request rate | 290.5 req/s |
| Peak virtual users | 500 |
| Error rate (429, 5xx, network; 409 counts as success) | 77.06% (see "Why so many errors") |
| Journeys: bought / sold out / never admitted / other | 383 / 315 / 0 / 41910 |
| Oversells (`load:verify`) | **0** |
| Invariant checks (`load:verify`) | all 4 PASS: totalStock 500, remaining 0, HELD 117, CONFIRMED 383, orders 383 |
| Lambda (CloudWatch, run window) | 14882 invocations, **0 errors**, 25465 throttles, max 10 concurrent |
| API Gateway (CloudWatch, run window) | 62292 requests, 23290 4xx, 24957 5xx |
| Oversell alarm state after the run | not measured |

### Why so many errors

The account allows only 10 concurrent Lambda executions, so Lambda throttled 25,465 invocations (returned as 5xx),
and API Gateway's 200 rps limit returned 429s on purpose. Failed shoppers retried at once, which is why "other
failure" journeys are so many. The point of the run held: **under heavy throttling, stock stayed exact (0 oversells,
every invariant passed) and no Lambda errored.** The 117 HELD units are holds whose checkout was throttled; they
expire and go back on sale through the TTL + Streams restock.

Next run: ask AWS Service Quotas to raise Lambda concurrent executions (1,000 is the usual default), set
ConcurrencyCap back to 20 or more, seed a fresh drop, and rerun to measure throughput without the account cap.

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
