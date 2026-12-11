import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE } from './db';
import { reclaimExpired } from './expiry';
import { dropKey } from './keys';

export const TICK_SECONDS = 10;

// Runs an update whose condition may legitimately fail (already done this tick, or wrong status). Returns whether it ran.
async function updateIf(params: ConstructorParameters<typeof UpdateCommand>[0]): Promise<boolean> {
  try {
    await ddb.send(new UpdateCommand(params));
    return true;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return false;
    throw err;
  }
}

/** One admitter tick. Safe to run twice for the same 10 s window: the second run changes nothing. */
export async function tick(dropId: string, batchSize: number, now = Math.floor(Date.now() / 1000)) {
  const { Item: drop } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(dropId), ConsistentRead: true }));
  if (!drop || drop.status === 'ENDED') return { status: drop?.status ?? 'MISSING', startsAt: 0, admitted: false, reclaimed: 0 };
  const startsAt = drop.startsAt as number;

  // 1. Go live once the start time has passed. Conditional, so two ticks can't both "start" the drop.
  let status = drop.status as string;
  if (status === 'SCHEDULED' && startsAt <= now) {
    await updateIf({
      TableName: TABLE,
      Key: dropKey(dropId),
      UpdateExpression: 'SET #status = :live',
      ConditionExpression: '#status = :scheduled AND startsAt <= :now',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':live': 'LIVE', ':scheduled': 'SCHEDULED', ':now': now },
    });
    status = 'LIVE';
  }
  if (status !== 'LIVE') return { status, startsAt, admitted: false, reclaimed: 0 };

  // 2. Admit the next batch, at most once per 10 s window. Overlapping invocations compute the same window number,
  // so only the first one's update passes the condition: no double admission, no lost batch.
  const window = Math.floor(now / TICK_SECONDS);
  const admitted = await updateIf({
    TableName: TABLE,
    Key: dropKey(dropId),
    UpdateExpression: 'SET admittedUpTo = admittedUpTo + :batch, lastAdmitTick = :window',
    ConditionExpression: '#status = :live AND (attribute_not_exists(lastAdmitTick) OR lastAdmitTick < :window)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':batch': batchSize, ':window': window, ':live': 'LIVE' },
  });

  // 3. Put expired holds back on sale now, instead of waiting up to ~48 h for TTL.
  const reclaimed = await reclaimExpired(dropId, now);
  return { status, startsAt, admitted, reclaimed };
}
