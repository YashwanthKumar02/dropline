# Interview questions

Fifteen questions this project invites, with answers short enough to say out loud. Every claim points at code
or a test you can open. AWS numbers are in docs/RESULTS.md; until a real load test runs, the honest answer to
"how fast is it on AWS?" is "not measured yet".

## 1. What is it, in thirty seconds?

A checkout for a limited release: 500 units, a fixed start time, many more shoppers than units. Shoppers join a
waiting room, get admitted in batches every 10 s, reserve a unit for 5 minutes and pay. It runs on Lambda, API
Gateway, one DynamoDB table, SQS and EventBridge, deployed with SAM. The point is correctness under concurrency:
it can't oversell, retries can't double-charge, and abandoned holds go back on sale.

## 2. How do you guarantee you never oversell?

The decrement and the reservation are one `TransactWriteItems`. The update on the drop's META item has the
condition `remaining > 0 AND status = LIVE AND admittedUpTo >= myTicket`; the reservation put has
`attribute_not_exists(SK)`. DynamoDB evaluates conditions atomically, so the last unit can only go to one caller.
The test `reserve.test.ts` fires 1,000 concurrent reserves at 500 units: exactly 500 succeed, `remaining` is 0,
and there are exactly 500 reservation items.

## 3. Why a transaction and not a plain conditional update?

A conditional `UpdateItem` on `remaining > 0` alone does stop overselling the counter. But two items must change
together: the counter and the reservation. With two separate writes, a crash or a failed put after the decrement
leaks a unit forever, and a duplicate request could decrement twice for one user. The transaction makes it all or
nothing, and its second condition (`attribute_not_exists` on the reservation) gives one hold per user for free.
The cost: a transactional write uses twice the write capacity, and concurrent transactions on the same item fail
with `TransactionConflict`, so reserve retries those with jittered backoff, up to 5 attempts, then returns 503.
`ReturnValuesOnConditionCheckFailure: ALL_OLD` tells me which condition failed, so one failed transaction becomes
SOLD_OUT, NOT_ADMITTED, DROP_NOT_LIVE or ALREADY_RESERVED instead of a generic error.

## 4. Isn't the META item a hot partition? How would you shard it?

Yes. Every join, reserve, admission and restock writes that one item, and one partition handles about 1,000
write units a second, with transactions costing double and conflicting with each other. At 500 units behind a
200 rps API throttle, that's acceptable. Beyond that, I'd split the stock into N counter items (`STOCK#0` to
`STOCK#N-1`), each holding `total / N` units. Reserve picks a random shard and tries the next one when that shard
is empty; the drop is sold out only when every shard is. Writes spread over N items, and conflicts drop roughly
N-fold. The trade-offs: "sold out" needs N reads to confirm, and the near-sold-out tail gets more retries as
shards empty. The ticket counter is the same problem, solved by sharded counters or by ordering on
arrival time plus a tiebreaker instead of one global sequence.

## 5. Why isn't DynamoDB TTL enough to expire holds?

TTL isn't a timer. AWS deletes expired items in the background, within a few days, not at the expiry second. If
the restock depended on the TTL delete, a unit held for 5 minutes could stay off sale for hours or days, and the
drop would look sold out while stock sat in dead holds. So every decision reads `expiresAt <= now` instead of
"does the item exist". Units come back promptly through `reclaim`: a transaction that deletes that exact expired
hold (conditioned on `status = HELD AND expiresAt = :exp`) and adds 1 to `remaining`. The admitter runs it every
10 s, and reserve runs it when a user's own expired hold is in the way. TTL plus the DynamoDB Stream is only the
backstop for a hold that TTL happens to delete first. There's also a trap: TTL would eventually delete a
*confirmed* reservation too, letting the user buy again, so checkout removes `expiresAt` when it confirms.

## 6. Two restock paths: how can one hold not be restocked twice?

A hold is deleted exactly once, either by `reclaim` (a conditional delete) or by TTL, never both, because the
loser's condition or the item itself is gone. The stream handler only acts on deletes made by the TTL service
(`userIdentity.principalId = dynamodb.amazonaws.com`), so `reclaim`'s own deletes are ignored. Streams deliver at
least once, so the restock writes a `RESTOCK#user#expiresAt` marker with `attribute_not_exists` in the same
transaction as `remaining + 1`; a redelivered record fails the marker condition and does nothing. The marker
lives 2 days, longer than the stream's 24 h retention, so no duplicate can arrive after it's gone.
`expiry.test.ts` covers duplicate events and racing sweeps.

## 7. How does checkout idempotency work, and how did you choose the 24-hour window?

The client creates one key per checkout attempt and reuses it on every retry. The server stores an IDEM item,
holding a hash of `userId + dropId + body` and the exact response string, in the same transaction that creates
the order, with `attribute_not_exists`. A retry finds the record and gets the same bytes back. The same key with a
different body, or from a different user, returns 422 instead of someone else's order. If 20 requests with one
key arrive at once, one commits, and the rest fail the IDEM condition, re-read it and replay; the test sends
exactly that and finds one order.

For the window, it has to outlive any honest retry. Clients retry for seconds to minutes, and a hold only lasts
5 minutes, so anything past a few minutes is already safe. I chose 24 h as a wide margin (a phone that went
offline and retried the next morning still gets its receipt), and TTL deletes the records afterwards so they
don't grow forever. The real constraint is the other way round: a window shorter than the client's retry period
is a bug, while a longer one only costs storage.

## 8. You charge before the transaction. Why, and what if the transaction then fails?

To charge after committing, I'd have to commit an unpaid order and fix it up when the card is declined. Charging
first means the order only ever exists paid. Before charging, checkout re-reads the hold so an obviously expired
hold fails without touching the card. If the transaction still fails for a terminal reason (the hold expired in
between), the handler refunds. The payment call carries the same idempotency key, so a retried checkout can't
charge twice; the mock gateway dedupes on it, as real ones do. For the same reason a busy 503 doesn't refund: the client retries with the same
key and reuses the charge. The remaining gap: if the Lambda dies between charge and commit and the client never
retries, a charge exists with no order. In production that's closed by reconciling charges against orders.

## 9. Why SQS for fulfilment, and what's the weak spot?

Sending a receipt is slow and can fail, and the customer shouldn't wait for it or lose their order because of
it. Checkout commits, then enqueues the orderId. The fulfil Lambda reports partial batch failures, so one bad
message doesn't redeliver the others; after 3 failed receives a message goes to the DLQ, which has an alarm. It
writes a RECEIPT marker, so redelivery doesn't send twice. The weak spot is the dual write: if the send fails
after the commit, the order stands but gets no receipt (logged, marked `shortcut:` in checkout.ts). The fix is
an outbox: drive fulfilment from the Stream's ORDER inserts so there's only one write.

## 10. How is the waiting room fair, and why does the admitter run six times a minute?

Joining takes the next number from an atomic `ADD nextTicket` on META, so order is arrival order and two users
can't share a number. Your position is just `ticketNo - admittedUpTo`. Every 10 s the admitter moves
`admittedUpTo` forward by BATCH_SIZE, and reserve checks `admittedUpTo >= myTicket` inside the transaction, so
skipping the queue by calling reserve directly gets 403. EventBridge schedules can't fire more often than once
a minute, so each invocation runs six 10 s ticks. Overlapping invocations can't double-admit: a tick only
applies if `lastAdmitTick < floor(now / 10)`, so each 10 s window admits exactly once.

## 11. Why one table? Show me the access patterns.

Every request reads or writes items of one drop, or one user, and those sit under one partition key, so each
request is one Get, one Query or one transaction: no joins, no Scan. The drop's partition holds META, tickets,
reservations and restock markers; the user's partition holds orders, newest first via an ISO timestamp in the
sort key. GSI1 lists orders by drop for verification and reporting. The full list of 18 patterns, each with its
key, consistency and code location, is in docs/ARCHITECTURE.md. The cost is rigidity: a new question, like
"orders by price", needs a new index or a stream into something queryable.

## 12. When do you use strongly consistent reads?

Only where a decision is made from the read: the ticket before reserving, the reservation before charging, the
idempotency record before replaying. A stale "no record" there could create a second order. Everything that's
only displayed, like the drop page, stock count and queue position, reads eventually consistent, which costs
half as much and is seconds stale at most, because the transaction's conditions re-check the truth anyway. GSIs
are eventually consistent by design, so the verify script waits a few seconds before reading orders through one.

## 13. How did you test concurrency, and what can't your tests show?

Integration tests run against DynamoDB Local in Docker, with real conditional writes and transactions: 1,000
reserves racing for 500 units, 20 checkouts with one key, duplicate stream events, racing sweeps, 200
simultaneous queue joins. There are 86 tests in total, and a coverage gate of 85% of lines (currently about 98%).
The gap: DynamoDB Local runs transactions one at a time, so it never produces `TransactionConflict`. The
retry path is unit-tested with a faked conflict, but real contention only shows up in the k6 load test against
AWS, which `load/verify.ts` then checks: orders ≤ stock, `remaining` ≥ 0, one order per confirmed reservation.

## 14. How would you know in production if it oversold?

Two independent ways. The restock stream handler sees every change to META; if a new image ever has
`remaining < 0`, it emits an `Oversell` metric. That metric should always be 0, and a CloudWatch alarm fires on
anything above 0. After a load test, `load/verify.ts` recounts orders against stock from the table itself. Other
metrics (ReservationSucceeded, SoldOut, CheckoutReplayed, StockRestored) are emitted as EMF lines in structured
JSON logs, so they cost no extra API calls, and a second alarm watches the DLQ depth.

## 15. What changes at 100x traffic?

Take 50,000 shoppers instead of 500. The first limit is reads, not writes: everyone polling their position every
2 s is about 25,000 requests a second, against a 200 rps API throttle and Lambda's default 1,000 concurrent
executions per account. So:

- Stop polling per user: publish `admittedUpTo` once, behind a cache with a 1–2 s lifetime. A client knows its
  own ticket and can compute its position itself.
- Cache META in Lambda memory for a second, so 25,000 reads don't hit one item.
- Shard the stock counter and the ticket counter (question 4).
- Raise the throttle, the reserved concurrency and the account limits, and pre-warm the API with a ramp.
- Size BATCH_SIZE from measured checkout throughput, not a guess.
- Replace the sweep's filter with a sparse index of active holds.
- Replace the SQS dual write with an outbox.
- Paginate orders.

Most importantly, re-run the load test at each step, because which of these bites first is an empirical
question, and I haven't measured it.
