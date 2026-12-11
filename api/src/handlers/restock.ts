import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';
import { restockAfterTtl } from '../expiry';
import { metric } from '../log';

const image = (img: unknown) => (img ? unmarshall(img as Record<string, AttributeValue>) : undefined);

// Consumer of the table's Stream. Two jobs:
// 1. Restock when TTL deletes a reservation that was still HELD.
// 2. An independent oversell detector: any META change that leaves remaining < 0 emits Oversell (alarmed in M6).
export const handler = async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
  const now = Math.floor(Date.now() / 1000);
  for (const record of event.Records) {
    try {
      const oldImage = image(record.dynamodb?.OldImage);
      const newImage = image(record.dynamodb?.NewImage);
      // Only TTL deletes carry this identity. Our own deletes (reclaim) already restocked in their transaction.
      const byTtl = record.userIdentity?.type === 'Service' && record.userIdentity?.principalId === 'dynamodb.amazonaws.com';

      if (record.eventName === 'REMOVE' && byTtl && oldImage?.status === 'HELD' && String(oldImage.SK).startsWith('RES#')) {
        const dropId = String(oldImage.PK).slice('DROP#'.length);
        const userId = String(oldImage.SK).slice('RES#'.length);
        await restockAfterTtl(dropId, userId, oldImage.expiresAt, now);
      }

      if (newImage?.SK === 'META' && newImage.remaining < 0) {
        metric('Oversell', { dropId: String(newImage.PK).slice('DROP#'.length), remaining: newImage.remaining });
      }
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'restock failed', seq: record.dynamodb?.SequenceNumber, err: String(err) }));
      // Stream order matters, so stop here: Lambda retries from this record and everything after it.
      return { batchItemFailures: [{ itemIdentifier: record.dynamodb!.SequenceNumber! }] };
    }
  }
  return { batchItemFailures: [] };
};
