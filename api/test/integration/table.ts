import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import definition from '../table.json';

const client = new DynamoDBClient({ endpoint: process.env.DYNAMO_ENDPOINT });

export async function createTable(name: string): Promise<void> {
  await client.send(new CreateTableCommand({ ...(definition as object), TableName: name } as never));
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: name });
  // One TTL attribute per table is a DynamoDB limit, so RES and IDEM both use expiresAt.
  await client.send(new UpdateTimeToLiveCommand({
    TableName: name,
    TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
  }));
}

export async function deleteTable(name: string): Promise<void> {
  await client.send(new DeleteTableCommand({ TableName: name }));
}
