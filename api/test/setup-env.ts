// Runs before each test file: a fresh table name per file so integration files never share state.
process.env.TABLE_NAME = `dropline-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
process.env.DYNAMO_ENDPOINT ??= 'http://localhost:8000';
// DynamoDB Local accepts any credentials, but the SDK refuses to sign without some.
process.env.AWS_REGION ??= 'us-east-1';
process.env.AWS_ACCESS_KEY_ID ??= 'local';
process.env.AWS_SECRET_ACCESS_KEY ??= 'local';
process.env.TOKEN_SECRET ??= 'test-secret';
process.env.QUEUE_URL ??= 'http://localhost/queue/test';
