import { checkout } from '../checkout';
import { requireUser, route } from '../http';

export const handler = route(async (event) => {
  const userId = await requireUser(event);
  const saved = await checkout({
    dropId: event.pathParameters!.id!,
    userId,
    key: event.headers?.['idempotency-key'], // HTTP API lower-cases header names
    body: event.body ?? '',
  });
  return { statusCode: saved.status, headers: { 'content-type': 'application/json' }, body: saved.body };
});
