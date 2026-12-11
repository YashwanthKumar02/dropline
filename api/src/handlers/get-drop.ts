import { getDrop } from '../drops';
import { json, requireUser, route } from '../http';

export const handler = route(async (event) => {
  await requireUser(event);
  return json(200, await getDrop(event.pathParameters!.id!));
});
