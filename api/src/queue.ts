import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from './db';
import { AppError } from './http';
import { dropKey, ticketKey } from './keys';

// position = how many tickets are still ahead of you. 0 and admitted once the line has reached your ticket.
export function queuePosition(ticketNo: number, admittedUpTo: number) {
  return { ticketNo, position: Math.max(0, ticketNo - admittedUpTo), admitted: ticketNo <= admittedUpTo };
}

const readTicket = async (dropId: string, userId: string) =>
  (await ddb.send(new GetCommand({ TableName: TABLE, Key: ticketKey(dropId, userId), ConsistentRead: true }))).Item;

export async function joinQueue(dropId: string, userId: string, now = Math.floor(Date.now() / 1000)) {
  // Rejoining (refresh, second tab) returns the existing ticket without touching the counter.
  const existing = await readTicket(dropId, userId);
  if (existing) return { ticketNo: existing.ticketNo as number };

  let ticketNo: number;
  try {
    // ADD is atomic on the server, so concurrent joins always get distinct numbers in arrival order.
    const { Attributes } = await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: dropKey(dropId),
      UpdateExpression: 'ADD nextTicket :one',
      // attribute_exists: without it, ADD on a missing drop would create a stray META item.
      ConditionExpression: 'attribute_exists(PK) AND #status <> :ended',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':one': 1, ':ended': 'ENDED' },
      ReturnValues: 'UPDATED_NEW',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    }));
    ticketNo = Attributes!.nextTicket as number;
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
    if (!err.Item) throw new AppError(404, 'DROP_NOT_FOUND', 'No such drop');
    throw new AppError(409, 'DROP_ENDED', 'This drop has ended');
  }

  try {
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: { ...ticketKey(dropId, userId), ticketNo, createdAt: now },
      ConditionExpression: 'attribute_not_exists(SK)', // one ticket per user per drop
    }));
    return { ticketNo };
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
    // The same user joined twice at the same instant and the other request saved first. Return that ticket.
    // The number we drew becomes a gap in the sequence: harmless, a batch just admits one fewer real user.
    return { ticketNo: (await readTicket(dropId, userId))!.ticketNo as number };
  }
}

export async function myPosition(dropId: string, userId: string) {
  const ticket = await readTicket(dropId, userId);
  if (!ticket) throw new AppError(404, 'NOT_IN_QUEUE', 'Join the queue first');
  // Eventually consistent: this is polled every 2 s and only displayed. Reserve re-checks admission itself.
  const { Item: drop } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(dropId) }));
  return queuePosition(ticket.ticketNo as number, (drop?.admittedUpTo as number) ?? 0);
}
