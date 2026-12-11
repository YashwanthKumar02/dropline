import { DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createTable, deleteTable } from './table';

const name = process.env.TABLE_NAME!;
const client = new DynamoDBClient({ endpoint: process.env.DYNAMO_ENDPOINT });

beforeAll(() => createTable(name));
afterAll(() => deleteTable(name));

test('table comes up with the single-table keys, GSI1, streams and TTL', async () => {
  const { Table } = await client.send(new DescribeTableCommand({ TableName: name }));
  expect(Table?.KeySchema?.map((k) => k.AttributeName)).toEqual(['PK', 'SK']);
  expect(Table?.GlobalSecondaryIndexes?.[0]?.IndexName).toBe('GSI1');
  // The restock worker needs OldImage to know the deleted reservation was still HELD.
  expect(Table?.StreamSpecification?.StreamViewType).toBe('NEW_AND_OLD_IMAGES');

  const ttl = await client.send(new DescribeTimeToLiveCommand({ TableName: name }));
  expect(ttl.TimeToLiveDescription?.AttributeName).toBe('expiresAt');
});
