// Defaults for running the API locally against DynamoDB Local. Matches .env.example; real values come from SAM.
process.env.TABLE_NAME ??= 'dropline';
process.env.DYNAMO_ENDPOINT ??= 'http://localhost:8000';
process.env.AWS_REGION ??= 'us-east-1';
process.env.AWS_ACCESS_KEY_ID ??= 'local';
process.env.AWS_SECRET_ACCESS_KEY ??= 'local';
process.env.TOKEN_SECRET ??= 'local-dev-secret';
process.env.DROP_ID ??= 'demo';
// Small batches locally so you can watch the line move with a few browser tabs.
process.env.BATCH_SIZE ??= '2';
