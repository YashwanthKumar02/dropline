import { marshall } from '@aws-sdk/util-dynamodb';
import { checkoutError, holdError, requestHash } from '../../src/checkout';

describe('requestHash', () => {
  const base = requestHash('u1', 'd1', '{"paymentToken":"tok"}');

  test('is stable for the same request', () => {
    expect(requestHash('u1', 'd1', '{"paymentToken":"tok"}')).toBe(base);
  });

  test.each([
    ['another user', 'u2', 'd1', '{"paymentToken":"tok"}'],
    ['another drop', 'u1', 'd2', '{"paymentToken":"tok"}'],
    ['another body', 'u1', 'd1', '{"paymentToken":"tok2"}'],
    // Without the separator, ("u1","d1x") and ("u1d","1x") could collide.
    ['shifted field boundary', 'u1\nd1', '', '{"paymentToken":"tok"}'],
  ])('changes for %s', (_, user, drop, body) => {
    expect(requestHash(user, drop, body)).not.toBe(base);
  });
});

describe('holdError', () => {
  const now = 1000;
  test('valid HELD hold -> null', () => expect(holdError({ status: 'HELD', expiresAt: 1001 }, now)).toBeNull());
  test('missing -> NO_RESERVATION', () => expect(holdError(undefined, now)?.code).toBe('NO_RESERVATION'));
  test('CONFIRMED -> ALREADY_PURCHASED', () =>
    expect(holdError({ status: 'CONFIRMED', expiresAt: 9999 }, now)?.code).toBe('ALREADY_PURCHASED'));
  test('expired but not yet deleted by TTL -> HOLD_EXPIRED (410)', () => {
    const err = holdError({ status: 'HELD', expiresAt: 1000 }, now);
    expect([err?.status, err?.code]).toEqual([410, 'HOLD_EXPIRED']);
  });
});

describe('checkoutError', () => {
  const ok = { Code: 'None' };
  const ccf = (item?: object) => ({ Code: 'ConditionalCheckFailed', ...(item && { Item: marshall(item) }) });

  test('IDEM put failed -> null (re-read the saved response), even if RES failed too', () => {
    expect(checkoutError([ccf({ status: 'CONFIRMED', expiresAt: 9999 }), ok, ccf()], 1000)).toBeNull();
  });
  test('RES failed alone -> mapped from its old image', () => {
    expect(checkoutError([ccf({ status: 'HELD', expiresAt: 10 }), ok, ok], 1000)?.code).toBe('HOLD_EXPIRED');
    expect(checkoutError([ccf(), ok, ok], 1000)?.code).toBe('NO_RESERVATION');
  });
  test('TransactionConflict -> null (retry)', () => {
    expect(checkoutError([{ Code: 'TransactionConflict' }, ok, ok], 1000)).toBeNull();
  });
});
