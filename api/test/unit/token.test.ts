import { signToken, verifyToken } from '../../src/token';

const now = 1_700_000_000;

test('a signed token verifies back to its userId', () => {
  expect(verifyToken(signToken('u1', 's', now), 's', now)).toBe('u1');
});

test('a token signed with another secret is rejected', () => {
  expect(verifyToken(signToken('u1', 'other', now), 's', now)).toBeNull();
});

test('changing the userId breaks the signature', () => {
  const [, exp, sig] = signToken('u1', 's', now).split('.');
  expect(verifyToken(`u2.${exp}.${sig}`, 's', now)).toBeNull();
});

test('pushing the expiry forward breaks the signature', () => {
  const [user, exp, sig] = signToken('u1', 's', now).split('.');
  expect(verifyToken(`${user}.${Number(exp) + 999}.${sig}`, 's', now)).toBeNull();
});

test('an expired token is rejected', () => {
  expect(verifyToken(signToken('u1', 's', now), 's', now + 24 * 3600 + 1)).toBeNull();
});

test.each(['', 'abc', 'a.b', 'a.b.c.d'])('malformed token %p is rejected', (t) => {
  expect(verifyToken(t, 's', now)).toBeNull();
});
