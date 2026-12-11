// Creates the `dropline` table in DynamoDB Local for `make dev`. Plain JS so it needs no TS runner.
import { readFileSync } from 'node:fs';
import {
  CreateTableCommand, DynamoDBClient, ResourceInUseException, UpdateTimeToLiveCommand, waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';

const definition = JSON.parse(readFileSync(new URL('../test/table.json', import.meta.url), 'utf8'));
const TableName = 'dropline';
const client = new DynamoDBClient({
  endpoint: 'http://localhost:8000',
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

try {
  await client.send(new CreateTableCommand({ ...definition, TableName }));
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName });
  await client.send(new UpdateTimeToLiveCommand({
    TableName, TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
  }));
  console.log(`created ${TableName}`);
} catch (err) {
  if (!(err instanceof ResourceInUseException)) throw err;
  console.log(`${TableName} already exists`);
}
