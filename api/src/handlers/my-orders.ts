import { json, requireUser, route } from '../http';
import { listOrders } from '../orders';

export const handler = route(async (event) => {
  const userId = await requireUser(event);
  return json(200, { orders: await listOrders(userId) });
});
