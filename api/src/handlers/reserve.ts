import { json, requireUser, route } from '../http';
import { reserve } from '../reserve';

export const handler = route(async (event) => {
  const userId = await requireUser(event);
  return json(201, await reserve(event.pathParameters!.id!, userId));
});
