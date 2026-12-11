import type { CancellationReason } from '@aws-sdk/client-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { ddb, TABLE } from './db';
import { AppError } from './http';
import { dropKey, reservationKey, ticketKey } from './keys';
import { metric } from './log';
import { reclaim } from './expiry';

export const HOLD_SECONDS = 300;
const MAX_ATTEMPTS = 5;

export async function reserve(dropId: string, userId: string, now = Math.floor(Date.now() / 1000)) {
  // Strong read: a ticket written a moment ago by POST /queue must be visible here.
  const { Item: ticket } = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: ticketKey(dropId, userId), ConsistentRead: true }),
  );
  if (!ticket) throw new AppError(403, 'NOT_ADMITTED', 'Join the queue first');
  const ticketNo = ticket.ticketNo as number;
  const expiresAt = now + HOLD_SECONDS;

  for (let attempt = 1; ; attempt++) {
    try {
      // One transaction, because two items must change together: if the RES put fails, the decrement must not
      // happen, or that unit is lost forever. A plain conditional update can only guard one item.
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: dropKey(dropId),
              UpdateExpression: 'SET remaining = remaining - :one',
              // admittedUpTo only ever grows, so checking it here (not just before) can't wrongly let a user in.
              ConditionExpression: 'remaining > :zero AND #status = :live AND admittedUpTo >= :ticketNo',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':live': 'LIVE', ':ticketNo': ticketNo },
              // Return the item on failure so we can tell sold out from not admitted from not live.
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: { ...reservationKey(dropId, userId), status: 'HELD', expiresAt },
              ConditionExpression: 'attribute_not_exists(SK)', // one reservation per user at a time
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            },
          },
        ],
      }));
      metric('ReservationSucceeded', { dropId, userId });
      return { dropId, status: 'HELD' as const, expiresAt };
    } catch (err) {
      if (!(err instanceof TransactionCanceledException)) throw err;
      const oldRes = err.CancellationReasons?.[1]?.Item;
      const old = oldRes ? unmarshall(oldRes) : undefined;
      if (old?.status === 'HELD' && old.expiresAt <= now) {
        // The user's previous hold expired but TTL hasn't deleted it yet (it can lag ~48 h). Treat it as expired:
        // hand its unit back to stock, then try again like any other user.
        await reclaim(dropId, userId, old.expiresAt, now);
      } else {
        const mapped = reserveError(err.CancellationReasons ?? [], ticketNo);
        if (mapped?.code === 'SOLD_OUT') metric('SoldOut', { dropId, userId });
        if (mapped) throw mapped;
        // Only TransactionConflict is left: another reserve touched META at the same instant.
      }
      // Retry with jitter, bounded, whether after a conflict or after reclaiming an expired hold.
      if (attempt === MAX_ATTEMPTS) throw new AppError(503, 'TRY_AGAIN', 'Busy, please retry');
      await new Promise((r) => setTimeout(r, Math.random() * 20 * 2 ** attempt));
    }
  }
}

// Index 0 is the META update, index 1 the RES put, in the order they were sent.
export function reserveError(reasons: CancellationReason[], ticketNo: number): AppError | null {
  const [meta, res] = reasons;
  // Checked first: if a user already holds one, "already reserved" is more useful than "sold out".
  if (res?.Code === 'ConditionalCheckFailed') {
    return new AppError(409, 'ALREADY_RESERVED', 'You already have a reservation for this drop');
  }
  if (meta?.Code !== 'ConditionalCheckFailed') return null;
  const drop = meta.Item ? unmarshall(meta.Item) : undefined;
  if (!drop) return new AppError(404, 'DROP_NOT_FOUND', 'No such drop');
  if (drop.status !== 'LIVE') return new AppError(409, 'DROP_NOT_LIVE', 'This drop is not on sale');
  if (drop.admittedUpTo < ticketNo) return new AppError(403, 'NOT_ADMITTED', 'Not your turn yet');
  return new AppError(409, 'SOLD_OUT', 'Sold out');
}
