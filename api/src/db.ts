import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// Fail at cold start rather than on the first request if the stack forgot to wire the table name.
const tableName = process.env.TABLE_NAME;
if (!tableName) throw new Error('TABLE_NAME is not set');
export const TABLE = tableName;

// DYNAMO_ENDPOINT is only set locally (DynamoDB Local); in Lambda it's undefined and the SDK uses the regional endpoint.
export const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ endpoint: process.env.DYNAMO_ENDPOINT }),
  { marshallOptions: { removeUndefinedValues: true } },
);
