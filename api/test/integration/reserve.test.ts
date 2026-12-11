import { AppError } from '../../src/http';
import { reserve } from '../../src/reserve';
import { createTable, deleteTable } from './table';
import { countReservations, getRemaining, putDrop, putTicket } from './seed';

const table = process.env.TABLE_NAME!;
beforeAll(() => createTable(table));
afterAll(() => deleteTable(table));

// Resolves to 'OK' or the error code, so results can be counted.
const attempt = (dropId: string, userId: string) =>
  reserve(dropId, userId).then(
    () => 'OK',
    (err) => (err instanceof AppError ? err.code : Promise.reject(err)),
  );

test('oversell: 1,000 users race for 500 units -> exactly 500 sold, never below 0', async () => {
  const users = Array.from({ length: 1000 }, (_, i) => `user-${i}`);
  await putDrop('race', { totalStock: 500, remaining: 500, admittedUpTo: 1000 });
  await Promise.all(users.map((u, i) => putTicket('race', u, i + 1)));

  const results = await Promise.all(users.map((u) => attempt('race', u)));

  const tally = results.reduce<Record<string, number>>((t, r) => ({ ...t, [r]: (t[r] ?? 0) + 1 }), {});
  expect(tally).toEqual({ OK: 500, SOLD_OUT: 500 });
  expect(await getRemaining('race')).toBe(0);
  expect(await countReservations('race')).toBe(500);
}, 120_000);

test('double reserve by one user -> ALREADY_RESERVED, stock drops by 1 only', async () => {
  await putDrop('double', { remaining: 10, admittedUpTo: 1 });
  await putTicket('double', 'u1', 1);

  const results = await Promise.all([attempt('double', 'u1'), attempt('double', 'u1'), attempt('double', 'u1')]);

  expect(results.sort()).toEqual(['ALREADY_RESERVED', 'ALREADY_RESERVED', 'OK']);
  expect(await getRemaining('double')).toBe(9);
});

test('ticket beyond admittedUpTo -> 403 NOT_ADMITTED, stock untouched', async () => {
  await putDrop('wait', { remaining: 10, admittedUpTo: 100 });
  await putTicket('wait', 'late', 101);

  await expect(reserve('wait', 'late')).rejects.toMatchObject({ status: 403, code: 'NOT_ADMITTED' });
  expect(await getRemaining('wait')).toBe(10);
});

test('no ticket at all -> 403 NOT_ADMITTED', async () => {
  await putDrop('noticket', { admittedUpTo: 100 });
  await expect(reserve('noticket', 'stranger')).rejects.toMatchObject({ status: 403, code: 'NOT_ADMITTED' });
});

test('drop not LIVE -> DROP_NOT_LIVE', async () => {
  await putDrop('soon', { status: 'SCHEDULED', admittedUpTo: 100 });
  await putTicket('soon', 'u1', 1);
  await expect(reserve('soon', 'u1')).rejects.toMatchObject({ code: 'DROP_NOT_LIVE' });
});
