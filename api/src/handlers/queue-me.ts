import { json, requireUser, route } from '../http';
import { myPosition } from '../queue';

export const handler = route(async (event) => {
  const userId = await requireUser(event);
  return json(200, await myPosition(event.pathParameters!.id!, userId));
});
