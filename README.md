# DropLine

A serverless checkout for a limited release: 500 pairs of one sneaker, on sale from a fixed time, to far more
people than there are pairs. Shoppers wait in a line, get let in in batches, hold a pair for 5 minutes and pay.

The interesting part is the backend, which holds four guarantees under concurrency:

- **Never oversells.** The stock decrement and the reservation are one DynamoDB transaction.
- **Fair line.** Tickets come from an atomic counter; a scheduled admitter lets in one batch every 10 s.
- **Safe to retry.** Checkout takes an `Idempotency-Key`; retries get the same order, never a second charge.
- **Stock comes back.** Expired holds are reclaimed promptly, with DynamoDB TTL + Streams as a backstop.

Each one has an integration test that races real requests against DynamoDB Local (for example, 1,000 shoppers
for 500 pairs).

## Stack

- **API:** Node 22 + TypeScript Lambdas behind API Gateway (HTTP API), AWS SDK v3
- **Data:** one DynamoDB table (single-table design, on-demand, TTL, Streams)
- **Async:** SQS with a dead-letter queue for fulfilment; EventBridge for the admitter
- **Web:** React 18 + Vite + TypeScript, plain CSS
- **Infra and CI:** AWS SAM; GitHub Actions deploying through OIDC (no stored AWS keys)
- **Tests:** Jest (unit + integration against DynamoDB Local), k6 for load

## Run it locally

Needs Node 22 and Docker.

```bash
make install
make dev        # DynamoDB Local in Docker + the table
make dev-api    # local API on :3001 (seeds a drop that opens in a minute)
make dev-web    # web app on :5173
```

Payments are mocked.

## Tests

```bash
make test       # unit tests
make test-int   # integration tests against DynamoDB Local (coverage gate: 85% of lines)
```

## Docs

- [Architecture](docs/ARCHITECTURE.md): diagrams, data model, access patterns, trade-offs
- [Deploying](docs/DEPLOY.md): AWS setup, OIDC roles, budget alarm, teardown
- [Load test results](docs/RESULTS.md)
- [Interview notes](docs/INTERVIEW.md): design questions and answers

## Credits

Fonts: [Big Shoulders Display](https://fonts.google.com/specimen/Big+Shoulders+Display) and
[Archivo](https://fonts.google.com/specimen/Archivo), both under the SIL Open Font License. The product and
brand are invented.
