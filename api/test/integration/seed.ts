import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from '../../src/db';
import { dropKey, ticketKey } from '../../src/keys';

// Tests write items directly: the queue and admitter arrive in M4, and these tests are about reserve alone.
export async function putDrop(dropId: string, overrides: Record<string, unknown> = {}) {
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      ...dropKey(dropId),
      name: 'Test item', priceCents: 4999, totalStock: 500, remaining: 500,
      startsAt: 1_767_225_600 /* 2026-01-01, epoch secs */, status: 'LIVE', nextTicket: 0, admittedUpTo: 0,
      ...overrides,
    },
  }));
}

export async function putTicket(dropId: string, userId: string, ticketNo: number) {
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...ticketKey(dropId, userId), ticketNo, createdAt: 0 } }));
}

export async function getRemaining(dropId: string): Promise<number> {
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(dropId), ConsistentRead: true }));
  return Item!.remaining;
}

// Counts with pagination: a single Query page stops at 1 MB, so one call could undercount.
export async function countReservations(dropId: string): Promise<number> {
  let count = 0;
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :res)',
      ExpressionAttributeValues: { ':pk': `DROP#${dropId}`, ':res': 'RES#' },
      Select: 'COUNT',
      ConsistentRead: true,
      ExclusiveStartKey,
    }));
    count += page.Count ?? 0;
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return count;
}
