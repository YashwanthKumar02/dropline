# DropLine architecture

A store that sells a fixed number of units of one item, starting at a fixed time, to far more people than there
are units. Four guarantees, each enforced by the database rather than by application timing:

| Guarantee | Enforced by | Proven by |
|---|---|---|
| Never oversell | One `TransactWriteItems`: decrement on `remaining > 0` + put the reservation | `reserve.test.ts` 1,000 users race for 500 units |
| Fair order | Atomic ticket counter; admission line moves one batch per 10 s window | `queue.test.ts` 200 concurrent joins, end-to-end admission |
| Safe to retry | Idempotency record written in the same transaction as the order | `checkout.test.ts` same key 20× at once → 1 order |
| Stock comes back | Conditional reclaim of expired holds, plus a TTL/Stream backstop | `expiry.test.ts` duplicate events, racing sweeps |

## Components

```mermaid
flowchart LR
  user([Browser: React app]) -->|HTTPS, Bearer token| api[API Gateway HTTP API<br/>throttle 200 rps]
  api --> fns[7 Lambda functions<br/>one per route]
  fns -->|Get / Query / TransactWrite| table[(DynamoDB table<br/>single-table, on-demand)]
  fns -->|GetParameter once per cold start| ssm[SSM SecureString<br/>token secret]
  fns -->|checkout: SendMessage| q[SQS fulfilment queue]
  q --> fulfil[Fulfil Lambda<br/>receipt, idempotent]
  q -->|after 3 tries| dlq[DLQ]
  sched[EventBridge<br/>every minute] --> admitter[Admitter Lambda<br/>6 ticks, 10 s apart]
  admitter -->|go live, admit batch, reclaim expired| table
  table -->|Stream, filtered| restock[Restock Lambda<br/>TTL backstop + oversell detector]
  restock --> table
  restock -->|gave up| dlq
  restock -.->|EMF metric| cw[CloudWatch<br/>Oversell alarm, DLQ alarm]
  dlq -.-> cw
```

## Request flow: reserve then checkout

```mermaid
sequenceDiagram
  participant C as Client
  participant R as Reserve λ
  participant K as Checkout λ
  participant D as DynamoDB
  participant P as Payment (mock)
  participant Q as SQS
  C->>R: POST /drops/:id/reserve
  R->>D: GetItem TICKET (strong)
  R->>D: TransactWrite [META remaining-1 IF remaining>0 AND LIVE AND admittedUpTo>=ticket, PUT RES IF not exists]
  D-->>R: ok / cancelled (reason + old item → SOLD_OUT / ALREADY_RESERVED / NOT_ADMITTED)
  R-->>C: 201 {expiresAt}
  C->>K: POST /checkout, Idempotency-Key: k
  K->>D: GetItem IDEM#k (strong) — exists? return saved bytes
  K->>D: GetItem RES (strong) — expired / bought? fail before charging
  K->>P: charge(idempotencyKey = k)
  K->>D: TransactWrite [RES HELD→CONFIRMED IF expiresAt>now, PUT ORDER, PUT IDEM#k IF not exists]
  K->>Q: SendMessage {orderId}
  K-->>C: 201 order (same bytes on every retry with k)
```

## Data model (table `dropline-dev-Table-*`, keys `PK`/`SK`, index `GSI1` = `GSI1PK`/`GSI1SK`)

| Item | PK | SK | Notable attributes | TTL (`expiresAt`) |
|---|---|---|---|---|
| Drop | `DROP#<dropId>` | `META` | totalStock, remaining, status, startsAt, nextTicket, admittedUpTo, lastAdmitTick | – |
| Queue ticket | `DROP#<dropId>` | `TICKET#<userId>` | ticketNo, createdAt | – |
| Reservation | `DROP#<dropId>` | `RES#<userId>` | status HELD/CONFIRMED, orderId | now+300 while HELD; **removed on confirm** |
| Restock marker | `DROP#<dropId>` | `RESTOCK#<userId>#<expiresAt>` | – | now+2 days |
| Order | `USER#<userId>` | `ORDER#<isoTs>#<orderId>` | dropId, priceCents, status, paymentId; GSI1PK=`DROP#<dropId>`, GSI1SK=`ORDER#<isoTs>` | – |
| Idempotency record | `IDEM#<key>` | `IDEM` | userId, requestHash, response (exact JSON string) | now+24 h |
| Receipt marker | `RECEIPT#<orderId>` | `RECEIPT` | sentAt | – |

**One TTL attribute.** DynamoDB allows one TTL attribute per table, so RES, IDEM and RESTOCK all use `expiresAt`.
A bought reservation has `expiresAt` removed: if TTL deleted it, `attribute_not_exists` would let the user buy again.

## Access patterns

Every read and write the code performs. Nothing uses Scan (checked with grep over `api/src`, `api/scripts`, `load`).

| # | Pattern | Operation and key | Consistency | Code |
|---|---|---|---|---|
| 1 | Show a drop | GetItem `DROP#id` / `META` | eventual (display only) | drops.ts `getDrop` |
| 2 | Join the queue: existing ticket? | GetItem `DROP#id` / `TICKET#user` | strong | queue.ts `joinQueue` |
| 3 | Join the queue: take a number | UpdateItem META `ADD nextTicket 1` IF exists AND not ENDED | – | queue.ts |
| 4 | Join the queue: save the ticket | PutItem TICKET IF not exists | – | queue.ts |
| 5 | My position | GetItem TICKET (strong) + GetItem META (eventual) | mixed | queue.ts `myPosition` |
| 6 | Reserve | GetItem TICKET; TransactWrite [Update META, Put RES] | strong | reserve.ts |
| 7 | Reclaim an expired hold | TransactWrite [Delete RES IF HELD AND expiresAt = :exp ≤ now, Update META +1] | – | expiry.ts `reclaim` |
| 8 | Checkout: replay? | GetItem `IDEM#key` / `IDEM` | strong | checkout.ts |
| 9 | Checkout: pre-check hold, price | GetItem RES (strong), GetItem META (eventual) | mixed | checkout.ts |
| 10 | Checkout: commit | TransactWrite [Update RES, Put ORDER, Put IDEM] | – | checkout.ts |
| 11 | My orders | Query `PK = USER#user AND begins_with(SK, ORDER#)`, newest first, limit 50 | eventual | orders.ts |
| 12 | Orders of a drop | Query GSI1 `GSI1PK = DROP#id AND begins_with(GSI1SK, ORDER#)` | eventual (GSI) | load/verify.ts |
| 13 | Admitter: read drop | GetItem META | strong | admitter.ts `tick` |
| 14 | Admitter: go live / admit batch | UpdateItem META with conditions (status, `lastAdmitTick < window`) | – | admitter.ts |
| 15 | Sweep expired holds | Query `PK = DROP#id AND begins_with(SK, RES#)` + filter HELD AND expiresAt ≤ now | eventual | expiry.ts `reclaimExpired` |
| 16 | TTL restock (stream) | TransactWrite [Put RESTOCK marker IF not exists, Update META +1] | – | expiry.ts `restockAfterTtl` |
| 17 | Receipt sent? | GetItem / PutItem `RECEIPT#order` | strong | handlers/fulfil.ts |
| 18 | Verify after load test | GetItem META; Query RES# (strong); pattern 12 | mixed | load/verify.ts |

## Consistency choices

| Read | Choice | Why |
|---|---|---|
| Drop details, stock count | eventual | Display only; half the cost of a strong read; ≤ ~1 s stale. The transaction's condition guards stock. |
| Queue position (META part) | eventual | Polled every 2 s by every waiting user, so it's the hottest read. Reserve re-checks admission strongly. |
| Ticket, reservation, idempotency record | strong | A decision is made from them; reading a stale "no record" would let a retry create a second order. |
| Price at checkout | eventual | Price never changes after a drop is created. |
| Orders by drop (GSI1) | eventual (only option) | GSIs can't be read strongly; used only by the verify tool, which waits a few seconds. |

## Concurrency, in one paragraph each

**Oversell.** Decrement and reservation are one transaction; the decrement's condition is `remaining > 0`. Two
items must change together, which a single conditional update can't do: if the RES put failed after a successful
decrement, a unit would be lost for good. Under contention, real DynamoDB cancels concurrent transactions on the
same item with `TransactionConflict`; reserve retries those with jittered backoff (5 attempts, then 503).

**Telling failures apart.** `ReturnValuesOnConditionCheckFailure: ALL_OLD` returns the old item with each
cancellation reason, so one failed condition becomes SOLD_OUT, NOT_ADMITTED, DROP_NOT_LIVE or ALREADY_RESERVED.

**Idempotency.** The IDEM record is written in the same transaction as the order, with `attribute_not_exists`.
Of 20 concurrent requests with one key, one commits; the rest fail on the IDEM condition, re-read it and return
the saved response, which is stored as the exact JSON string (DynamoDB maps don't keep key order). The request
hash includes userId, so a stolen key yields 422, never someone else's order.

**Expiry.** Reserve and checkout decide expiry from `expiresAt <= now`, never from whether the item exists,
because TTL deletion can lag ~48 h. Units come back promptly through *reclaim* (a conditional delete of that exact
hold + `remaining + 1`, run by the admitter every 10 s and by a user reserving again). TTL plus the Stream is the
backstop, deduplicated with a RESTOCK marker. A hold is deleted either by reclaim or by TTL, never both, and the
stream ignores deletes without the TTL service identity, so the paths can't double-count.

**Admission.** EventBridge fires at most once a minute, so each invocation runs six 10 s ticks. A tick advances
`admittedUpTo` only if `lastAdmitTick < floor(now / 10)`: overlapping invocations can't admit twice.

## Trade-offs and known limits

Rows 2–5 are also marked `shortcut:` in the code where they live (`grep -rn "shortcut:" api/src`); the others
are design limits explained in comments at the relevant code.

| Limit | Why it's acceptable here | What changes at scale |
|---|---|---|
| **Hot partition on META.** Every join, reserve, admit and restock writes one item; one partition takes ~1,000 WCU/s, and contended transactions conflict. | 500 units, 200 rps API cap. | Write sharding: split stock into N counter items (`META#0..N-1`), reserve picks a random shard with stock; the ticket counter can be replaced by a timestamp + tiebreak. |
| SQS send after the commit is a dual write. | If it fails the order stands; only the receipt is lost, and it's logged. | Outbox: fulfil from the Stream's ORDER inserts (EventBridge Pipes), no second write. |
| The sweep reads every RES item of the drop and filters. | ~500 small items, ~13 RCU per tick. | Sparse GSI keyed `HELD#<dropId>` / expiresAt that checkout removes on confirm. |
| The admitter handles one drop (`DropId` parameter). | One drop at a time is the product. | An item listing live drops; tick each. |
| `GET /me/orders` has no pagination. | At most one order per user per drop. | Return `LastEvaluatedKey` as a cursor. |
| A same-instant double join leaves a gap in ticket numbers. | A batch admits one fewer real user; ordering is unaffected. | Fine as is. |
| The hold timer uses the browser's clock. | The server decides expiry; the timer is a hint. | Return server time with the hold. |
| Receipts are at-least-once. | A duplicate receipt beats a lost one. | Provider-side idempotency on orderId. |

## Cost

Idle cost is ~$0: no VPC, no NAT gateway, no provisioned capacity; the only steady activity is the admitter's one
short invocation a minute (~43k/month, inside Lambda's 1M free requests).

A load test is bounded by the API throttle: 200 rps for the ~3.5 min of `drop.js` is at most ~42,000 requests.
Order of magnitude, from public us-east-1 list prices (check your region's pricing pages; this is an estimate, not
a measurement): HTTP API ~$1 per million requests → ~$0.04; Lambda well inside the free tier's 400,000 GB-s;
on-demand DynamoDB at ~$0.625 per million write units and ~$0.125 per million read units → cents. Expect well
under $1 per run, and the $5 budget alarm (docs/DEPLOY.md) catches anything unexpected.

## Testing strategy

- **Unit (Jest):** pure logic. Token signing, request hashing, position maths, mapping transaction cancellation
  reasons to errors, conflict retry (with a faked `TransactionConflict`, which DynamoDB Local never raises).
- **Integration (Jest + DynamoDB Local, a fresh table per file):** the concurrency guarantees above, through the
  real SDK and real conditional writes, plus the HTTP handlers. Coverage gate: 85% lines on `api/src`.
- **Browser (Playwright, by hand in M5):** keyboard-only flow, double-click, lost network response, expired hold.
- **Load (k6) + verify:** behaviour against real DynamoDB contention; invariants read back from the table.
