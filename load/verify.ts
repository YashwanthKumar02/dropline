// After a load test: read the table and check the stock invariants. Exit code 1 if any hard rule is broken.
// Usage: TABLE_NAME=... DROP_ID=demo npm run load:verify     (add DYNAMO_ENDPOINT=http://localhost:8000 locally)
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, type QueryCommandInput } from '@aws-sdk/lib-dynamodb';

const { TABLE_NAME, DROP_ID = 'demo', DYNAMO_ENDPOINT } = process.env;
if (!TABLE_NAME) throw new Error('TABLE_NAME is required (TableName stack output)');
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint: DYNAMO_ENDPOINT }));

// Pages through a Query. Every read here is a Query or GetItem on a key: no Scan, even in tooling.
async function queryAll(input: QueryCommandInput) {
  const items: Record<string, unknown>[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function main() {
  const { Item: drop } = await ddb.send(new GetCommand({
    TableName: TABLE_NAME, Key: { PK: `DROP#${DROP_ID}`, SK: 'META' }, ConsistentRead: true,
  }));
  if (!drop) throw new Error(`no drop ${DROP_ID} in ${TABLE_NAME}`);

  // Reservations: strongly consistent, from the drop's own partition.
  const reservations = await queryAll({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :res)',
    ExpressionAttributeValues: { ':pk': `DROP#${DROP_ID}`, ':res': 'RES#' },
    ConsistentRead: true,
  });
  const confirmed = reservations.filter((r) => r.status === 'CONFIRMED').length;
  const held = reservations.filter((r) => r.status === 'HELD').length;

  // Orders, through GSI1 (orders by drop). GSIs are eventually consistent, so run this a few seconds after the test.
  const orders = await queryAll({
    TableName: TABLE_NAME,
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :order)',
    ExpressionAttributeValues: { ':pk': `DROP#${DROP_ID}`, ':order': 'ORDER#' },
  });

  const total = drop.totalStock as number;
  const remaining = drop.remaining as number;
  const oversells = Math.max(0, orders.length - total) + (remaining < 0 ? -remaining : 0);
  const rules = [
    { rule: 'confirmed orders <= totalStock', ok: orders.length <= total, hard: true },
    { rule: 'remaining >= 0', ok: remaining >= 0, hard: true },
    { rule: 'one order per CONFIRMED reservation', ok: orders.length === confirmed, hard: true },
    // Every unit is in exactly one place. Can be briefly off while a TTL restock is still in the stream.
    { rule: 'remaining + HELD + CONFIRMED == totalStock', ok: remaining + held + confirmed === total, hard: false },
  ];

  console.log(JSON.stringify({ dropId: DROP_ID, totalStock: total, remaining, held, confirmed, orders: orders.length, oversells }, null, 2));
  for (const r of rules) console.log(`${r.ok ? 'PASS' : r.hard ? 'FAIL' : 'WARN'}  ${r.rule}`);
  if (rules.some((r) => r.hard && !r.ok)) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
