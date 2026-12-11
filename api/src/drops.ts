import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from './db';
import { AppError } from './http';
import { dropKey } from './keys';

export async function getDrop(dropId: string) {
  // Eventually consistent on purpose: this is display only, costs half a strong read, and is stale by ~1 s at most.
  // Nothing is decided from this number; the reserve transaction's condition is what actually guards stock.
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(dropId) }));
  if (!Item) throw new AppError(404, 'DROP_NOT_FOUND', 'No such drop');
  return {
    dropId,
    name: Item.name,
    priceCents: Item.priceCents,
    totalStock: Item.totalStock,
    remaining: Item.remaining,
    startsAt: Item.startsAt,
    status: Item.status,
  };
}
