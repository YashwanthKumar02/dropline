// k6 load test: each virtual user (VU) is one shopper doing the whole journey:
// session -> join queue -> poll position until admitted -> reserve -> checkout.
// When an iteration ends, the VU starts again as a brand-new shopper (new session), like a stream of arrivals.
//
// Run (see Makefile `load`):  k6 run -e API_URL=https://... -e DROP_ID=demo load/drop.js
import http from 'k6/http';
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';

const API = __ENV.API_URL;
const DROP = __ENV.DROP_ID || 'demo';
const VUS = Number(__ENV.VUS || 500);
const RAMP = __ENV.RAMP || '1m';
const HOLD = __ENV.HOLD || '2m';
const MAX_WAIT_S = Number(__ENV.MAX_WAIT_S || 240); // give up waiting in line after this long
if (!API) throw new Error('set API_URL (the ApiUrl stack output)');

const ENDPOINTS = ['session', 'join_queue', 'queue_me', 'reserve', 'checkout'];

export const options = {
  scenarios: {
    shoppers: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: RAMP, target: VUS },
        { duration: HOLD, target: VUS },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max', 'count'],
  // One (deliberately loose) threshold per endpoint makes k6 report each endpoint's latency separately.
  // These are not SLOs; the real numbers go in docs/RESULTS.md.
  thresholds: Object.fromEntries(ENDPOINTS.map((e) => [`http_req_duration{name:${e}}`, ['p(99)<10000']])),
};

// 409 (sold out / already reserved) is a correct answer under load, not a failure. 429 (throttled) and 5xx are.
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 299 }, 409));

// One counter per outcome: tag-split sub-metrics only reach the exported summary if they have thresholds.
const bought = new Counter('journey_bought');
const soldOut = new Counter('journey_sold_out');
const neverAdmitted = new Counter('journey_never_admitted');
const failed = new Counter('journey_failed'); // anything else; tagged with the reason

const code = (res) => {
  try {
    return res.json('error.code') || `HTTP_${res.status}`;
  } catch {
    return `HTTP_${res.status}`;
  }
};

export default function () {
  const session = http.post(`${API}/session`, null, { tags: { name: 'session' } });
  if (session.status !== 201) return end(`session_${code(session)}`);
  const headers = { authorization: `Bearer ${session.json('token')}`, 'content-type': 'application/json' };
  const req = (name, extra = {}) => ({ headers: { ...headers, ...extra }, tags: { name } });

  const join = http.post(`${API}/drops/${DROP}/queue`, null, req('join_queue'));
  if (join.status !== 200) return end(`queue_${code(join)}`);

  // Poll like the web app: every 2 s, doubling up to 30 s while throttled (429).
  let delay = 2;
  let admitted = false;
  const giveUpAt = Date.now() + MAX_WAIT_S * 1000;
  while (Date.now() < giveUpAt) {
    const me = http.get(`${API}/drops/${DROP}/queue/me`, req('queue_me'));
    if (me.status === 200 && me.json('admitted')) {
      admitted = true;
      break;
    }
    delay = me.status === 429 ? Math.min(delay * 2, 30) : 2;
    sleep(delay);
  }
  if (!admitted) return end('never_admitted');

  const reserve = http.post(`${API}/drops/${DROP}/reserve`, null, req('reserve'));
  if (reserve.status !== 201) return end(`reserve_${code(reserve)}`); // SOLD_OUT expected once stock is gone

  sleep(1 + Math.random() * 2); // a person reads the hold screen before paying

  // One idempotency key for this attempt, reused on retries, exactly like the web app.
  const key = `k6-${__VU}-${__ITER}-${Date.now()}`;
  const body = JSON.stringify({ paymentToken: 'tok_k6' });
  let checkout;
  for (let attempt = 0; attempt < 3; attempt++) {
    checkout = http.post(`${API}/drops/${DROP}/checkout`, body, req('checkout', { 'idempotency-key': key }));
    if (checkout.status !== 429 && checkout.status < 500) break;
    sleep(0.5 * 2 ** attempt);
  }
  return end(checkout.status === 201 ? 'bought' : `checkout_${code(checkout)}`);
}

function end(result) {
  if (result === 'bought') bought.add(1);
  else if (result === 'reserve_SOLD_OUT') soldOut.add(1);
  else if (result === 'never_admitted') neverAdmitted.add(1);
  else failed.add(1, { result });
  if (result.startsWith('session_') || result.startsWith('queue_')) sleep(1); // don't spin on a broken API
}
