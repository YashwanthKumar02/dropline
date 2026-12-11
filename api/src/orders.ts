import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from './db';

export async function listOrders(userId: string) {
  const { Items = [] } = await ddb.send(new QueryCommand({
    TableName: TABLE,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :order)',
    ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':order': 'ORDER#' },
    ScanIndexForward: false, // newest first: the SK starts with the ISO timestamp
    Limit: 50, // shortcut: no pagination; a user gets at most one order per drop. Upgrade: return LastEvaluatedKey as a cursor.
  }));
  return Items.map(({ orderId, dropId, priceCents, status, createdAt }) => ({ orderId, dropId, priceCents, status, createdAt }));
}
