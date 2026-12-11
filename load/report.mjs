// Prints the docs/RESULTS.md tables from a k6 --summary-export file, so no number is ever typed in by hand.
// Usage: node load/report.mjs load/results/summary.json
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'load/results/summary.json';
const m = JSON.parse(readFileSync(file, 'utf8')).metrics;
const ms = (v) => (v === undefined ? 'not measured' : `${v.toFixed(1)} ms`);
const count = (name) => m[name]?.count ?? 0;

console.log('| Endpoint | Requests | p50 | p95 | p99 |');
console.log('|---|---|---|---|---|');
for (const e of ['session', 'join_queue', 'queue_me', 'reserve', 'checkout']) {
  const d = m[`http_req_duration{name:${e}}`];
  console.log(`| ${e} | ${d?.count ?? 0} | ${ms(d?.['p(50)'])} | ${ms(d?.['p(95)'])} | ${ms(d?.['p(99)'])} |`);
}
console.log();
console.log('| Measure | Value |');
console.log('|---|---|');
console.log(`| Total requests | ${count('http_reqs')} |`);
console.log(`| Request rate | ${m.http_reqs.rate.toFixed(1)} req/s |`);
console.log(`| Error rate (429, 5xx, network; 409 counts as success) | ${(m.http_req_failed.value * 100).toFixed(2)}% |`);
console.log(`| Peak virtual users | ${m.vus_max?.max ?? m.vus_max?.value} |`);
console.log(`| Journeys: bought | ${count('journey_bought')} |`);
console.log(`| Journeys: sold out | ${count('journey_sold_out')} |`);
console.log(`| Journeys: never admitted in time | ${count('journey_never_admitted')} |`);
console.log(`| Journeys: other failure | ${count('journey_failed')} |`);
