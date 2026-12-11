import { randomUUID } from 'node:crypto';
import { json, route } from '../http';
import { getSecret, signToken } from '../token';

// Anonymous users: the id is random and the token proves we issued it, so nobody can act as another userId.
export const handler = route(async () => {
  const userId = randomUUID();
  const token = signToken(userId, await getSecret(), Math.floor(Date.now() / 1000));
  return json(201, { userId, token });
});
