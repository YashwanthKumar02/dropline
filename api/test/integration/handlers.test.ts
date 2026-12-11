import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { sqs } from '../../src/checkout';
import { handler as checkout } from '../../src/handlers/checkout';
import { handler as getDrop } from '../../src/handlers/get-drop';
import { handler as joinQueue } from '../../src/handlers/join-queue';
import { handler as queueMe } from '../../src/handlers/queue-me';
import { handler as myOrders } from '../../src/handlers/my-orders';
import { handler as reserve } from '../../src/handlers/reserve';
import { handler as session } from '../../src/handlers/session';
import { createTable, deleteTable } from './table';
import { putDrop, putTicket } from './seed';

const table = process.env.TABLE_NAME!;
beforeAll(() => createTable(table));
afterAll(() => deleteTable(table));

// Only the fields our handlers read; the rest of the API Gateway event is irrelevant here.
const event = (id: string, token?: string) =>
  ({
    pathParameters: { id },
    headers: token ? { authorization: `Bearer ${token}` } : {},
    requestContext: { requestId: 'test' },
  }) as unknown as APIGatewayProxyEventV2;

const body = (res: { body?: string }) => JSON.parse(res.body!);

test('session -> get drop -> reserve, over the HTTP handlers', async () => {
  const s = await session(event(''));
  expect(s.statusCode).toBe(201);
  const { userId, token } = body(s);

  await putDrop('h1', { remaining: 3, admittedUpTo: 1 });
  await putTicket('h1', userId, 1);

  const d = await getDrop(event('h1', token));
  expect(d.statusCode).toBe(200);
  expect(body(d)).toMatchObject({ dropId: 'h1', remaining: 3, status: 'LIVE' });

  const r = await reserve(event('h1', token));
  expect(r.statusCode).toBe(201);
  expect(body(r).status).toBe('HELD');

  const again = await reserve(event('h1', token));
  expect([again.statusCode, body(again).error.code]).toEqual([409, 'ALREADY_RESERVED']);
});

test('no token -> 401 in the error format', async () => {
  const res = await reserve(event('h1'));
  expect(res.statusCode).toBe(401);
  expect(body(res)).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
});

test('unknown drop -> 404', async () => {
  const { token } = body(await session(event('')));
  const res = await getDrop(event('nope', token));
  expect([res.statusCode, body(res).error.code]).toEqual([404, 'DROP_NOT_FOUND']);
});

test('checkout + my orders over HTTP: Idempotency-Key header, replay returns the same body', async () => {
  jest.spyOn(sqs, 'send').mockResolvedValue({} as never);
  const { userId, token } = body(await session(event('')));
  await putDrop('h2', { remaining: 3, admittedUpTo: 1 });
  await putTicket('h2', userId, 1);
  await reserve(event('h2', token));

  const pay = { ...event('h2', token), body: '{"paymentToken":"tok"}' };
  pay.headers = { ...pay.headers, 'idempotency-key': 'http-key-0001' };
  const first = await checkout(pay);
  const replay = await checkout(pay);
  expect(first.statusCode).toBe(201);
  expect(replay).toEqual(first);

  const orders = await myOrders(event('', token));
  expect(body(orders).orders).toEqual([expect.objectContaining({ orderId: body(first).orderId })]);
  jest.restoreAllMocks();
});

test('queue over HTTP: join, rejoin returns the same ticket, position', async () => {
  const { token } = body(await session(event('')));
  await putDrop('h3', { admittedUpTo: 0 });

  const join = await joinQueue(event('h3', token));
  expect([join.statusCode, body(join)]).toEqual([200, { ticketNo: 1 }]);
  expect(body(await joinQueue(event('h3', token)))).toEqual({ ticketNo: 1 });

  const me = await queueMe(event('h3', token));
  expect(body(me)).toEqual({ ticketNo: 1, position: 1, admitted: false });
});
