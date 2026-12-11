import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { checkout, sqs } from '../../src/checkout';
import { ddb, TABLE } from '../../src/db';
import { AppError } from '../../src/http';
import { listOrders } from '../../src/orders';
import { mockPayments } from '../../src/payments';
import { reservationKey } from '../../src/keys';
import { reserve } from '../../src/reserve';
import { createTable, deleteTable } from './table';
import { putDrop, putTicket } from './seed';

const table = process.env.TABLE_NAME!;
beforeAll(() => createTable(table));
afterAll(() => deleteTable(table));

let sent: jest.SpyInstance;
beforeEach(() => {
  // No SQS emulator in the stack, so capture what would be sent instead.
  sent = jest.spyOn(sqs, 'send').mockResolvedValue({} as never);
});
afterEach(() => jest.restoreAllMocks());

const BODY = '{"paymentToken":"tok_test"}';
let n = 0;

// A fresh drop + an admitted user holding a reservation, ready to check out.
async function holding() {
  const dropId = `d${++n}`;
  const userId = `u${n}`;
  await putDrop(dropId, { remaining: 10, admittedUpTo: 5 });
  await putTicket(dropId, userId, 1);
  await reserve(dropId, userId);
  return { dropId, userId };
}

const codeOf = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e instanceof AppError ? e.code : Promise.reject(e)));

test('happy path: order created, hold CONFIRMED, one SQS message', async () => {
  const { dropId, userId } = await holding();

  const res = await checkout({ dropId, userId, key: 'key-happy-1', body: BODY });

  const order = JSON.parse(res.body);
  expect(res.status).toBe(201);
  expect(order).toMatchObject({ dropId, priceCents: 4999, status: 'CONFIRMED' });
  expect(await listOrders(userId)).toEqual([expect.objectContaining({ orderId: order.orderId })]);
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: reservationKey(dropId, userId), ConsistentRead: true }));
  expect(Item).toMatchObject({ status: 'CONFIRMED', orderId: order.orderId });
  expect(Item!.expiresAt).toBeUndefined(); // TTL must never delete a bought reservation
  expect(sent).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sent.mock.calls[0][0].input.MessageBody)).toEqual({ orderId: order.orderId, userId, dropId });
});

test('idempotency: same key 20x at once -> 1 order, 20 identical responses, 1 message', async () => {
  const { dropId, userId } = await holding();

  const results = await Promise.all(
    Array.from({ length: 20 }, () => checkout({ dropId, userId, key: 'key-race-20', body: BODY })),
  );

  // Compare what the client receives: status code + body bytes.
  expect(new Set(results.map((r) => `${r.status} ${r.body}`)).size).toBe(1);
  expect(await listOrders(userId)).toHaveLength(1);
  expect(sent).toHaveBeenCalledTimes(1);
});

test('same key, different body -> 422', async () => {
  const { dropId, userId } = await holding();
  await checkout({ dropId, userId, key: 'key-body-1', body: BODY });

  await expect(checkout({ dropId, userId, key: 'key-body-1', body: '{"paymentToken":"other"}' }))
    .rejects.toMatchObject({ status: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
});

test("another user replaying someone's key -> 422, never their order", async () => {
  const a = await holding();
  const b = await holding();
  await checkout({ ...a, key: 'key-steal-1', body: BODY });

  await expect(checkout({ ...b, key: 'key-steal-1', body: BODY })).rejects.toMatchObject({ status: 422 });
});

test('two different keys at once (double click without key reuse) -> 1 order, loser refunded', async () => {
  const { dropId, userId } = await holding();
  const refund = jest.spyOn(mockPayments, 'refund');

  const codes = await Promise.all([
    codeOf(checkout({ dropId, userId, key: 'key-dbl-a', body: BODY })),
    codeOf(checkout({ dropId, userId, key: 'key-dbl-b', body: BODY })),
  ]);

  // The loser either fails the pre-check (no charge) or loses the transaction (charge, then refund).
  expect(codes.sort()).toEqual(['ALREADY_PURCHASED', 'OK']);
  expect(await listOrders(userId)).toHaveLength(1);
  expect(refund.mock.calls.length).toBeLessThanOrEqual(1);
});

test('expired HELD reservation (still present, TTL not run yet) -> 410, no charge, no order', async () => {
  const dropId = `d${++n}`;
  const userId = `u${n}`;
  await putDrop(dropId);
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: { ...reservationKey(dropId, userId), status: 'HELD', expiresAt: Math.floor(Date.now() / 1000) - 1 },
  }));
  const charge = jest.spyOn(mockPayments, 'charge');

  await expect(checkout({ dropId, userId, key: 'key-expired', body: BODY })).rejects.toMatchObject({ status: 410 });
  expect(charge).not.toHaveBeenCalled();
  expect(await listOrders(userId)).toHaveLength(0);
});

test('hold expires between pre-check and transaction -> refunded, 410', async () => {
  const { dropId, userId } = await holding();
  const refund = jest.spyOn(mockPayments, 'refund');
  // Simulate the hold running out while the payment call was in flight.
  jest.spyOn(mockPayments, 'charge').mockImplementation(async ({ idempotencyKey }) => {
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...reservationKey(dropId, userId), status: 'HELD', expiresAt: 1 } }));
    return { paymentId: `pay_${idempotencyKey}` };
  });

  await expect(checkout({ dropId, userId, key: 'key-midway', body: BODY })).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
  expect(refund).toHaveBeenCalledWith('pay_key-midway');
});

test('no reservation -> 409 NO_RESERVATION', async () => {
  await putDrop('none');
  await expect(checkout({ dropId: 'none', userId: 'nobody', key: 'key-none-1', body: BODY }))
    .rejects.toMatchObject({ status: 409, code: 'NO_RESERVATION' });
});

test.each([
  ['missing key', undefined, BODY, 'BAD_IDEMPOTENCY_KEY'],
  ['short key', 'abc', BODY, 'BAD_IDEMPOTENCY_KEY'],
  ['key with bad chars', 'key with spaces!', BODY, 'BAD_IDEMPOTENCY_KEY'],
  ['non-JSON body', 'key-valid-1', 'nope', 'BAD_REQUEST'],
  ['no paymentToken', 'key-valid-1', '{}', 'BAD_REQUEST'],
])('%s -> 400', async (_, key, body, code) => {
  await expect(checkout({ dropId: 'x', userId: 'y', key, body })).rejects.toMatchObject({ status: 400, code });
});

test('SQS failure after commit still returns the order (logged, see shortcut in checkout.ts)', async () => {
  const { dropId, userId } = await holding();
  sent.mockRejectedValue(new Error('sqs down'));
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const res = await checkout({ dropId, userId, key: 'key-sqs-down', body: BODY });
  expect(res.status).toBe(201);
  expect(await listOrders(userId)).toHaveLength(1);
});
