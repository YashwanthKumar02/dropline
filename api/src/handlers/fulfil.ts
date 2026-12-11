import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from '../db';
import { receiptKey } from '../keys';

// SQS delivers at least once, so the same order can arrive twice. A RECEIPT marker item makes it idempotent.
// Check, send, then mark: a crash between send and mark sends a duplicate receipt rather than none, which is
// the better failure for a receipt. (Two copies processed at the exact same moment could both send; same trade.)
export async function fulfil(body: string): Promise<'sent' | 'skipped'> {
  const msg = JSON.parse(body);
  if (typeof msg.orderId !== 'string' || typeof msg.userId !== 'string' || typeof msg.dropId !== 'string') {
    throw new Error('malformed fulfilment message');
  }
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: receiptKey(msg.orderId), ConsistentRead: true }));
  if (Item) return 'skipped';
  console.log(JSON.stringify({ level: 'info', msg: 'receipt sent', orderId: msg.orderId, userId: msg.userId, dropId: msg.dropId }));
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...receiptKey(msg.orderId), sentAt: new Date().toISOString() } }));
  return 'sent';
}

// Partial batch response: only the failed messages go back to the queue (and to the DLQ after 3 tries),
// instead of the whole batch of 10 being retried because one was bad.
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      await fulfil(record.body);
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'fulfil failed', messageId: record.messageId, err: String(err) }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
