import { marshall } from '@aws-sdk/util-dynamodb';
import { reserveError } from '../../src/reserve';

const ok = { Code: 'None' };
const failedMeta = (drop: object) => ({ Code: 'ConditionalCheckFailed', Item: marshall(drop) });
const live = { status: 'LIVE', remaining: 5, admittedUpTo: 100 };

const code = (reasons: object[], ticketNo = 1) => reserveError(reasons, ticketNo)?.code ?? null;

test('RES already exists -> ALREADY_RESERVED, even if META also failed', () => {
  expect(code([ok, { Code: 'ConditionalCheckFailed' }])).toBe('ALREADY_RESERVED');
  expect(code([failedMeta({ ...live, remaining: 0 }), { Code: 'ConditionalCheckFailed' }])).toBe('ALREADY_RESERVED');
});

test('remaining 0 -> SOLD_OUT (409)', () => {
  const err = reserveError([failedMeta({ ...live, remaining: 0 }), ok], 1);
  expect([err?.status, err?.code]).toEqual([409, 'SOLD_OUT']);
});

test('ticket beyond admittedUpTo -> NOT_ADMITTED (403)', () => {
  const err = reserveError([failedMeta(live), ok], 101);
  expect([err?.status, err?.code]).toEqual([403, 'NOT_ADMITTED']);
});

test('drop not LIVE -> DROP_NOT_LIVE', () => {
  expect(code([failedMeta({ ...live, status: 'SCHEDULED' }), ok])).toBe('DROP_NOT_LIVE');
});

test('META condition failed with no item -> DROP_NOT_FOUND', () => {
  expect(code([{ Code: 'ConditionalCheckFailed' }, ok])).toBe('DROP_NOT_FOUND');
});

test('TransactionConflict is not mapped, so the caller retries', () => {
  expect(code([{ Code: 'TransactionConflict' }, ok])).toBeNull();
  expect(code([])).toBeNull();
});
