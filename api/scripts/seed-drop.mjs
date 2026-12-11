// Creates a drop in a deployed table (or DynamoDB Local if DYNAMO_ENDPOINT is set). Refuses to overwrite one.
// Usage: TABLE_NAME=... DROP_ID=demo STARTS_IN=120 STOCK=500 node api/scripts/seed-drop.mjs
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const { TABLE_NAME, DROP_ID = 'demo', STARTS_IN = '120', STOCK = '500', DYNAMO_ENDPOINT } = process.env;
if (!TABLE_NAME) throw new Error('TABLE_NAME is required (see the TableName stack output)');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint: DYNAMO_ENDPOINT }));
const startsAt = Math.floor(Date.now() / 1000) + Number(STARTS_IN);

try {
  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: `DROP#${DROP_ID}`, SK: 'META', name: 'Curbside 500 Chalk', priceCents: 16000,
      totalStock: Number(STOCK), remaining: Number(STOCK), startsAt, status: 'SCHEDULED', nextTicket: 0, admittedUpTo: 0,
    },
    // Never overwrite a drop: resetting a live one would silently break its stock accounting.
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
  console.log(`drop "${DROP_ID}" created: ${STOCK} units, opens ${new Date(startsAt * 1000).toISOString()}`);
} catch (err) {
  if (!(err instanceof ConditionalCheckFailedException)) throw err;
  console.error(`drop "${DROP_ID}" already exists; pick another DROP_ID (and set the DropId stack parameter)`);
  process.exit(1);
}
