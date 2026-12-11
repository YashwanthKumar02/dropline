import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { tick } from '../../src/admitter';
import { ddb, TABLE } from '../../src/db';
import { handler as admitterHandler } from '../../src/handlers/admitter';
import { AppError } from '../../src/http';
import { dropKey, reservationKey } from '../../src/keys';
import { joinQueue, myPosition } from '../../src/queue';
import { reserve } from '../../src/reserve';
import { createTable, deleteTable } from './table';
import { getRemaining, putDrop } from './seed';

const table = process.env.TABLE_NAME!;
beforeAll(() => createTable(table));
afterAll(() => deleteTable(table));
afterEach(() => jest.restoreAllMocks());

const meta = async (dropId: string) =>
  (await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(dropId), ConsistentRead: true }))).Item!;
const now = () => Math.floor(Date.now() / 1000);

describe('joinQueue', () => {
  test('200 users join at once -> 200 distinct tickets, no number shared', async () => {
    await putDrop('q1');
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => joinQueue('q1', `u${i}`)));

    const numbers = results.map((r) => r.ticketNo);
    // The guarantee is uniqueness, not contiguity: ADD isn't idempotent, so an SDK retry of an update that had
    // already applied moves the counter twice and leaves a gap. Gaps are harmless (see queue.ts).
    expect(new Set(numbers).size).toBe(200);
    expect(Math.min(...numbers)).toBeGreaterThanOrEqual(1);
    expect((await meta('q1')).nextTicket).toBeGreaterThanOrEqual(Math.max(...numbers));
  });

  test('rejoining returns the same ticket and does not touch the counter', async () => {
    await putDrop('q2');
    const first = await joinQueue('q2', 'u1');
    const again = await joinQueue('q2', 'u1');
    expect(again).toEqual(first);
    expect((await meta('q2')).nextTicket).toBe(1);
  });

  test('one user joining 10x at the same instant still holds one ticket', async () => {
    await putDrop('q3');
    const results = await Promise.all(Array.from({ length: 10 }, () => joinQueue('q3', 'u1')));
    expect(new Set(results.map((r) => r.ticketNo)).size).toBe(1);
    // Losers of that race may have drawn numbers that became gaps; that's the documented trade-off.
    expect((await meta('q3')).nextTicket).toBeGreaterThanOrEqual(1);
  });

  test('can join while SCHEDULED (the waiting room opens before the start)', async () => {
    await putDrop('q4', { status: 'SCHEDULED' });
    await expect(joinQueue('q4', 'u1')).resolves.toEqual({ ticketNo: 1 });
  });

  test('ENDED drop -> 409; unknown drop -> 404 and no stray META item created', async () => {
    await putDrop('q5', { status: 'ENDED' });
    await expect(joinQueue('q5', 'u1')).rejects.toMatchObject({ status: 409, code: 'DROP_ENDED' });
    await expect(joinQueue('nope', 'u1')).rejects.toMatchObject({ status: 404, code: 'DROP_NOT_FOUND' });
    const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey('nope'), ConsistentRead: true }));
    expect(Item).toBeUndefined();
  });

  test('myPosition: 404 before joining, then tracks admittedUpTo', async () => {
    await putDrop('q6', { admittedUpTo: 0 });
    await expect(myPosition('q6', 'u1')).rejects.toMatchObject({ status: 404, code: 'NOT_IN_QUEUE' });
    for (let i = 0; i < 3; i++) await joinQueue('q6', `u${i}`); // u2 gets ticket 3
    expect(await myPosition('q6', 'u2')).toEqual({ ticketNo: 3, position: 3, admitted: false });
  });
});

describe('admitter tick', () => {
  test('SCHEDULED: nothing before startsAt; goes LIVE and admits the first batch after it', async () => {
    const t = now();
    await putDrop('a1', { status: 'SCHEDULED', startsAt: t + 30 });

    expect(await tick('a1', 100, t)).toMatchObject({ status: 'SCHEDULED', admitted: false });
    expect((await meta('a1')).admittedUpTo).toBe(0);

    expect(await tick('a1', 100, t + 30)).toMatchObject({ status: 'LIVE', admitted: true });
    expect(await meta('a1')).toMatchObject({ status: 'LIVE', admittedUpTo: 100 });
  });

  test('two ticks in the same 10 s window (overlapping invocations) admit once; the next window admits again', async () => {
    await putDrop('a2');
    const t = Math.floor(now() / 10) * 10; // start of a window

    const [x, y] = await Promise.all([tick('a2', 100, t), tick('a2', 100, t + 5)]);
    expect([x.admitted, y.admitted].sort()).toEqual([false, true]);
    expect((await meta('a2')).admittedUpTo).toBe(100);

    await tick('a2', 100, t + 10);
    expect((await meta('a2')).admittedUpTo).toBe(200);
  });

  test('each tick also runs the expiry sweep', async () => {
    await putDrop('a5', { remaining: 0 });
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: { ...reservationKey('a5', 'late'), status: 'HELD', expiresAt: now() - 1 },
    }));
    expect(await tick('a5', 100)).toMatchObject({ reclaimed: 1 });
    expect(await getRemaining('a5')).toBe(1);
  });

  test('ENDED or missing drop: tick does nothing', async () => {
    await putDrop('a3', { status: 'ENDED', admittedUpTo: 7 });
    expect(await tick('a3', 100)).toMatchObject({ status: 'ENDED', admitted: false });
    expect((await meta('a3')).admittedUpTo).toBe(7);
    expect(await tick('missing', 100)).toMatchObject({ status: 'MISSING' });
  });

  test('handler: one tick per invocation step, config validated', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    await putDrop('a4');
    Object.assign(process.env, { DROP_ID: 'a4', BATCH_SIZE: '50', ADMITTER_TICKS: '1' });
    await admitterHandler();
    expect((await meta('a4')).admittedUpTo).toBe(50);

    process.env.BATCH_SIZE = '0';
    await expect(admitterHandler()).rejects.toThrow('BATCH_SIZE');
    delete process.env.DROP_ID;
    delete process.env.BATCH_SIZE;
    delete process.env.ADMITTER_TICKS;
  });
});

test('end to end: join -> admitter lets in a batch -> only admitted users can reserve', async () => {
  await putDrop('e2e', { remaining: 500, admittedUpTo: 0 });
  const t = Math.floor(now() / 10) * 10;
  for (let i = 1; i <= 150; i++) await joinQueue('e2e', `u${i}`); // u1..u150 get tickets 1..150

  await tick('e2e', 100, t);
  const tryReserve = (u: string) =>
    reserve('e2e', u).then(() => 'OK', (e) => (e instanceof AppError ? e.code : Promise.reject(e)));
  expect(await tryReserve('u100')).toBe('OK');
  expect(await tryReserve('u101')).toBe('NOT_ADMITTED');
  expect(await myPosition('e2e', 'u101')).toEqual({ ticketNo: 101, position: 1, admitted: false });

  await tick('e2e', 100, t + 10);
  expect(await tryReserve('u101')).toBe('OK');
  expect(await getRemaining('e2e')).toBe(498);
});
