import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../src/db';
import { reserve } from '../../src/reserve';

// DynamoDB Local runs transactions one at a time, so it never raises TransactionConflict; real DynamoDB does
// under contention on META. This fakes the conflict to prove the retry path works.
const conflict = () =>
  new TransactionCanceledException({
    message: 'conflict',
    $metadata: {},
    CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'None' }],
  });

function fakeDdb(conflictsBeforeSuccess: number) {
  let txCalls = 0;
  jest.spyOn(ddb, 'send').mockImplementation((async (cmd: unknown) => {
    if (cmd instanceof GetCommand) return { Item: { ticketNo: 1 } };
    txCalls++;
    if (txCalls <= conflictsBeforeSuccess) throw conflict();
    return {};
  }) as never);
  return () => txCalls;
}

afterEach(() => jest.restoreAllMocks());

test('retries a TransactionConflict and then succeeds', async () => {
  const calls = fakeDdb(2);
  await expect(reserve('d', 'u', 1000)).resolves.toEqual({ dropId: 'd', status: 'HELD', expiresAt: 1300 });
  expect(calls()).toBe(3);
});

test('gives up after 5 attempts with 503 TRY_AGAIN', async () => {
  const calls = fakeDdb(99);
  await expect(reserve('d', 'u')).rejects.toMatchObject({ status: 503, code: 'TRY_AGAIN' });
  expect(calls()).toBe(5);
});
