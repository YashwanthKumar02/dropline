import { createHash, randomUUID } from 'node:crypto';
import type { CancellationReason } from '@aws-sdk/client-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { ddb, TABLE } from './db';
import { AppError } from './http';
import { dropKey, idemKey, reservationKey } from './keys';
import { metric } from './log';
import { mockPayments, type PaymentGateway } from './payments';

export const sqs = new SQSClient({});

// 24 h: comfortably longer than any client's retry window (the hold itself only lasts 5 min), short enough
// that the table doesn't keep one record per checkout forever. TTL deletes it via the shared expiresAt attribute.
const IDEM_SECONDS = 24 * 3600;
const MAX_ATTEMPTS = 5;
const KEY_FORMAT = /^[A-Za-z0-9_-]{8,100}$/;

// userId is in the hash, so a key replayed by a different user is a mismatch (422), never someone else's order.
// The body is hashed as raw bytes: a retry is expected to resend exactly the same request.
export function requestHash(userId: string, dropId: string, body: string): string {
  return createHash('sha256').update(`${userId}\n${dropId}\n${body}`).digest('hex');
}

// null means the hold can be bought. Treats an expired hold as gone even if TTL hasn't deleted it yet.
export function holdError(res: Record<string, unknown> | undefined, now: number): AppError | null {
  if (!res) return new AppError(409, 'NO_RESERVATION', 'Reserve a unit first');
  if (res.status === 'CONFIRMED') return new AppError(409, 'ALREADY_PURCHASED', 'You already bought this item');
  if ((res.expiresAt as number) <= now) return new AppError(410, 'HOLD_EXPIRED', 'Your hold expired');
  return null;
}

// Order of TransactItems: 0 = RES update, 1 = ORDER put, 2 = IDEM put. null means "retry from the top".
export function checkoutError(reasons: CancellationReason[], now: number): AppError | null {
  const [res, , idem] = reasons;
  // The same key already committed (a concurrent retry won). Going round again returns its saved response.
  if (idem?.Code === 'ConditionalCheckFailed') return null;
  if (res?.Code === 'ConditionalCheckFailed') return holdError(res.Item ? unmarshall(res.Item) : undefined, now);
  return null; // TransactionConflict
}

// body is the exact JSON string sent the first time. Stored as a string, not a map, because DynamoDB maps don't
// keep key order: a map would replay the same data with different bytes.
type Saved = { status: number; body: string };

async function savedResponse(key: string, hash: string): Promise<Saved | null> {
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: idemKey(key), ConsistentRead: true }));
  if (!Item) return null;
  if (Item.requestHash !== hash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request');
  }
  return Item.response as Saved;
}

export async function checkout(input: {
  dropId: string;
  userId: string;
  key: string | undefined;
  body: string;
  now?: number;
  payments?: PaymentGateway;
}): Promise<Saved> {
  const { dropId, userId, key, body, now = Math.floor(Date.now() / 1000), payments = mockPayments } = input;
  if (!key || !KEY_FORMAT.test(key)) {
    throw new AppError(400, 'BAD_IDEMPOTENCY_KEY', 'Idempotency-Key header must be 8-100 chars of [A-Za-z0-9_-]');
  }
  let paymentToken: unknown;
  try {
    paymentToken = JSON.parse(body).paymentToken;
  } catch {
    // falls through to the check below
  }
  if (typeof paymentToken !== 'string' || !paymentToken) {
    throw new AppError(400, 'BAD_REQUEST', 'Body must be JSON with a paymentToken string');
  }
  const hash = requestHash(userId, dropId, body);

  const replay = async () => {
    const saved = await savedResponse(key, hash);
    if (saved) metric('CheckoutReplayed', { dropId, userId });
    return saved;
  };

  let order: Record<string, unknown> | undefined;
  for (let attempt = 1; ; attempt++) {
    const saved = await replay();
    if (saved) return saved;

    if (!order) {
      // Pre-check before charging, so an expired or missing hold never touches the payment provider.
      const { Item: res } = await ddb.send(
        new GetCommand({ TableName: TABLE, Key: reservationKey(dropId, userId), ConsistentRead: true }),
      );
      const err = holdError(res, now);
      if (err?.code === 'ALREADY_PURCHASED') {
        // A retry with this same key may have committed between our IDEM read and this RES read. RES and IDEM are
        // written in one transaction, so if it was this key, the IDEM record is visible now.
        const late = await replay();
        if (late) return late;
      }
      if (err) throw err;
      // Eventually consistent is fine: price never changes once a drop exists.
      const { Item: drop } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(dropId) }));
      const priceCents = drop!.priceCents as number;
      const { paymentId } = await payments.charge({ amountCents: priceCents, paymentToken, idempotencyKey: key });
      const createdAt = new Date(now * 1000).toISOString();
      order = { orderId: randomUUID(), dropId, priceCents, status: 'CONFIRMED', createdAt, paymentId };
    }

    const response: Saved = { status: 201, body: JSON.stringify(order) };
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: reservationKey(dropId, userId),
              // REMOVE expiresAt: TTL must never delete a bought reservation, or the user could reserve (and buy) again.
              UpdateExpression: 'SET #status = :confirmed, orderId = :orderId REMOVE expiresAt',
              // expiresAt > now here, not only in the pre-check: the hold may expire while we were charging.
              ConditionExpression: '#status = :held AND expiresAt > :now',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':confirmed': 'CONFIRMED', ':held': 'HELD', ':now': now, ':orderId': order.orderId },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: {
                PK: `USER#${userId}`,
                SK: `ORDER#${order.createdAt}#${order.orderId}`,
                GSI1PK: `DROP#${dropId}`,
                GSI1SK: `ORDER#${order.createdAt}`,
                ...order,
              },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: { ...idemKey(key), userId, requestHash: hash, response, expiresAt: now + IDEM_SECONDS },
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
        ],
      }));
    } catch (err) {
      if (!(err instanceof TransactionCanceledException)) throw err;
      const mapped = checkoutError(err.CancellationReasons ?? [], now);
      if (mapped) {
        // We charged but can't sell: the hold expired mid-checkout, or another key bought it first.
        await payments.refund(order.paymentId as string);
        throw mapped;
      }
      // No refund on 503: the client retries with the same key, and the provider dedupes the charge on it.
      if (attempt === MAX_ATTEMPTS) throw new AppError(503, 'TRY_AGAIN', 'Busy, please retry');
      await new Promise((r) => setTimeout(r, Math.random() * 20 * 2 ** attempt));
      continue;
    }

    try {
      await sqs.send(new SendMessageCommand({
        QueueUrl: process.env.QUEUE_URL,
        MessageBody: JSON.stringify({ orderId: order.orderId, userId, dropId }),
      }));
    } catch (err) {
      // shortcut: dual write. If this send fails the order stands but gets no receipt (logged, not retried).
      // Upgrade: drive fulfilment from the table's Stream on ORDER inserts (outbox pattern) instead of this call.
      console.error(JSON.stringify({ level: 'error', msg: 'enqueue failed', orderId: order.orderId, err: String(err) }));
    }
    return response;
  }
}
