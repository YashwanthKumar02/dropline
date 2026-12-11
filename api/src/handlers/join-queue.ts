import { json, requireUser, route } from '../http';
import { joinQueue } from '../queue';

export const handler = route(async (event) => {
  const userId = await requireUser(event);
  return json(200, await joinQueue(event.pathParameters!.id!, userId));
});
