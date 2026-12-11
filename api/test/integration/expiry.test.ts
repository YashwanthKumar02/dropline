import { marshall } from '@aws-sdk/util-dynamodb';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { ddb, TABLE } from '../../src/db';
import { reclaimExpired } from '../../src/expiry';
import { handler as restock } from '../../src/handlers/restock';
import { reservationKey } from '../../src/keys';
import { reserve } from '../../src/reserve';
import { createTable, deleteTable } from './table';
import { getRemaining, putDrop, putTicket } from './seed';

const table = process.env.TABLE_NAME!;
beforeAll(() => createTable(table));
afterAll(() => deleteTable(table));
afterEach(() => jest.restoreAllMocks());

const now = () => Math.floor(Date.now() / 1000);
let seq = 0;

// A stream record shaped like the real thing. TTL deletes carry the dynamodb.amazonaws.com service identity.
function removed(oldImage: Record<string, unknown>, byTtl = true) {
  return {
    eventName: 'REMOVE',
    ...(byTtl && { userIdentity: { type: 'Service', principalId: 'dynamodb.amazonaws.com' } }),
    dynamodb: { SequenceNumber: String(++seq), OldImage: marshall(oldImage) },
  };
}
const events = (...records: object[]) => ({ Records: records }) as unknown as DynamoDBStreamEvent;
const heldRes = (dropId: string, userId: string, expiresAt = now() - 10) =>
  ({ ...reservationKey(dropId, userId), status: 'HELD', expiresAt });

async function putRes(item: Record<string, unknown>) {
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
}
async function resExists(dropId: string, userId: string) {
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: reservationKey(dropId, userId), ConsistentRead: true }));
  return Boolean(Item);
}

describe('stream restock (TTL backstop)', () => {
  test('TTL deletes a HELD hold: stock +1 exactly once, even when the event is delivered twice', async () => {
    await putDrop('ttl', { remaining: 0 });
    const record = removed(heldRes('ttl', 'u1'));

    // Same record twice in one batch, then again in a later batch (a Lambda retry).
    expect(await restock(events(record, record))).toEqual({ batchItemFailures: [] });
    expect(await restock(events(record))).toEqual({ batchItemFailures: [] });

    expect(await getRemaining('ttl')).toBe(1);
  });

  test('two different holds of the same user are two units', async () => {
    await putDrop('ttl2', { remaining: 0 });
    await restock(events(removed(heldRes('ttl2', 'u1', 100)), removed(heldRes('ttl2', 'u1', 200))));
    expect(await getRemaining('ttl2')).toBe(2);
  });

  test.each([
    ['a CONFIRMED reservation (it was bought)', { ...reservationKey('ign', 'u1'), status: 'CONFIRMED' }, true],
    ['a delete we made ourselves (reclaim already restocked)', heldRes('ign', 'u2'), false],
    ['an IDEM record expiring', { PK: 'IDEM#k', SK: 'IDEM', expiresAt: 1 }, true],
    ['a RESTOCK marker expiring', { PK: 'DROP#ign', SK: 'RESTOCK#u1#1', expiresAt: 1 }, true],
  ])('ignores %s', async (_, image, byTtl) => {
    await putDrop('ign', { remaining: 5 });
    await restock(events(removed(image, byTtl)));
    expect(await getRemaining('ign')).toBe(5);
  });

  test('drop no longer exists: skipped, not retried forever', async () => {
    expect(await restock(events(removed(heldRes('ghost', 'u1'))))).toEqual({ batchItemFailures: [] });
  });

  test('a failure reports that record, so Lambda retries from it', async () => {
    await putDrop('boom');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(ddb, 'send').mockRejectedValue(new Error('throttled') as never);
    const first = removed(heldRes('boom', 'u1'));
    const res = await restock(events(first, removed(heldRes('boom', 'u2'))));
    expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: first.dynamodb.SequenceNumber }] });
  });

  test('oversell detector: a META change leaving remaining < 0 emits the Oversell metric', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const meta = (remaining: number) => ({
      eventName: 'MODIFY',
      dynamodb: { SequenceNumber: String(++seq), NewImage: marshall({ PK: 'DROP#x', SK: 'META', remaining }) },
    });

    await restock(events(meta(0), meta(-1)));

    const emitted = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.Oversell === 1);
    expect(emitted).toEqual([expect.objectContaining({ dropId: 'x', remaining: -1 })]);
  });
});

describe('reclaim (the prompt path)', () => {
  test('sweep returns only expired HELD holds to stock, once, even with two sweeps racing', async () => {
    await putDrop('sweep', { remaining: 0 });
    await putRes(heldRes('sweep', 'expired'));
    await putRes(heldRes('sweep', 'fresh', now() + 300));
    await putRes({ ...reservationKey('sweep', 'bought'), status: 'CONFIRMED' }); // no expiresAt after checkout

    const [a, b] = await Promise.all([reclaimExpired('sweep'), reclaimExpired('sweep')]);

    expect(a + b).toBe(1);
    expect(await getRemaining('sweep')).toBe(1);
    expect(await resExists('sweep', 'expired')).toBe(false);
    expect(await resExists('sweep', 'fresh')).toBe(true);
    expect(await resExists('sweep', 'bought')).toBe(true);
  });

  test('sweep and TTL never both count one hold: TTL deleted it first, so the sweep finds nothing', async () => {
    await putDrop('both', { remaining: 0 });
    const hold = heldRes('both', 'u1');
    await putRes(hold);
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: reservationKey('both', 'u1') })); // TTL deletes it
    await restock(events(removed(hold)));

    expect(await reclaimExpired('both')).toBe(0);
    expect(await getRemaining('both')).toBe(1);
  });

  test('a user whose hold expired (not yet deleted) can reserve again; stock stays exact', async () => {
    await putDrop('again', { remaining: 10, admittedUpTo: 1 });
    await putTicket('again', 'u1', 1);
    const t0 = now();
    await reserve('again', 'u1', t0);
    expect(await getRemaining('again')).toBe(9);

    // 10 minutes later the hold is long expired but still in the table.
    const second = await reserve('again', 'u1', t0 + 600);

    expect(second.expiresAt).toBe(t0 + 600 + 300);
    expect(await getRemaining('again')).toBe(9); // +1 reclaimed, -1 re-reserved
  });

  test('a live (unexpired) hold still blocks a second reservation', async () => {
    await putDrop('live', { remaining: 10, admittedUpTo: 1 });
    await putTicket('live', 'u1', 1);
    await reserve('live', 'u1');
    await expect(reserve('live', 'u1')).rejects.toMatchObject({ code: 'ALREADY_RESERVED' });
  });
});
