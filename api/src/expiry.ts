import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from './db';
import { dropKey, reservationKey, restockKey } from './keys';
import { metric } from './log';

// Long enough to outlive the stream's 24 h retention, so no duplicate delivery can arrive after the marker is gone.
const RESTOCK_MARKER_SECONDS = 2 * 24 * 3600;

// How a unit gets back on sale, and why it's never counted twice:
// - reclaim(): we delete an expired HELD reservation ourselves and add 1 to stock, in one transaction. The delete is
//   conditional on that exact hold, so it can succeed only once, however many sweeps or reserves race for it.
// - restockAfterTtl(): TTL got there first (TTL can lag ~48 h, so it's the backstop, not the main path). The item is
//   already gone, so a RESTOCK marker written with the increment makes duplicate stream deliveries harmless.
// A given hold is deleted either by us or by TTL, never both, so the two paths can't double-count each other.

/** Hands an expired hold's unit back. Returns false if it was already reclaimed, bought, deleted, or contended. */
export async function reclaim(dropId: string, userId: string, expiresAt: number, now: number): Promise<boolean> {
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        {
          Delete: {
            TableName: TABLE,
            Key: reservationKey(dropId, userId),
            // Matching the exact expiresAt means we only ever remove the hold we looked at, never a newer one.
            ConditionExpression: '#status = :held AND expiresAt = :exp AND expiresAt <= :now',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':held': 'HELD', ':exp': expiresAt, ':now': now },
          },
        },
        {
          Update: {
            TableName: TABLE,
            Key: dropKey(dropId),
            UpdateExpression: 'SET remaining = remaining + :one',
            ConditionExpression: 'attribute_exists(PK)', // never create a half-empty META item
            ExpressionAttributeValues: { ':one': 1 },
          },
        },
      ],
    }));
    metric('StockRestored', { dropId, userId, via: 'reclaim' });
    return true;
  } catch (err) {
    // Condition failed (someone else handled it) or a TransactionConflict: the next sweep tick will look again.
    if (err instanceof TransactionCanceledException) return false;
    throw err;
  }
}

/** The sweep: reclaim every expired HELD reservation of a drop. Returns how many units went back on sale. */
export async function reclaimExpired(dropId: string, now = Math.floor(Date.now() / 1000)): Promise<number> {
  let restored = 0;
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    // shortcut: the filter runs after the read, so this reads every RES item of the drop (500 small items, ~13 RCU).
    // Upgrade at scale: a sparse GSI keyed HELD#<dropId> / expiresAt that checkout removes on confirm.
    const page = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :res)',
      FilterExpression: '#status = :held AND expiresAt <= :now',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':pk': `DROP#${dropId}`, ':res': 'RES#', ':held': 'HELD', ':now': now },
      ExclusiveStartKey,
    }));
    const results = await Promise.all(
      (page.Items ?? []).map((r) => reclaim(dropId, (r.SK as string).slice('RES#'.length), r.expiresAt, now)),
    );
    restored += results.filter(Boolean).length;
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return restored;
}

/** Stream path: TTL already deleted this HELD reservation. Returns false for a duplicate delivery. */
export async function restockAfterTtl(dropId: string, userId: string, expiresAt: number, now: number): Promise<boolean> {
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: { ...restockKey(dropId, userId, expiresAt), expiresAt: now + RESTOCK_MARKER_SECONDS },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        {
          Update: {
            TableName: TABLE,
            Key: dropKey(dropId),
            UpdateExpression: 'SET remaining = remaining + :one',
            ConditionExpression: 'attribute_exists(PK)',
            ExpressionAttributeValues: { ':one': 1 },
          },
        },
      ],
    }));
    metric('StockRestored', { dropId, userId, via: 'ttl' });
    return true;
  } catch (err) {
    const [marker, meta] = err instanceof TransactionCanceledException ? err.CancellationReasons ?? [] : [];
    if (marker?.Code === 'ConditionalCheckFailed') return false; // duplicate delivery: already restocked
    // The drop itself is gone: nothing to restock. Skipping beats retrying a record that can never succeed,
    // which would block this stream shard for up to 24 h.
    if (meta?.Code === 'ConditionalCheckFailed') return false;
    // Anything else (conflict, throttling) is thrown so the stream batch is retried from this record.
    throw err;
  }
}
