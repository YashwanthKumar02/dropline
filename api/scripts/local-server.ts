// Local stand-in for API Gateway + EventBridge + SQS, so the React app can run against the real handlers.
// Not deployed. Bundled with esbuild (`npm run dev -w api`). Needs DynamoDB Local (`make dev`).
import './local-env'; // must come first: db.ts reads TABLE_NAME when it's imported
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { tick } from '../src/admitter';
import { sqs } from '../src/checkout';
import { ddb, TABLE } from '../src/db';
import { handler as checkout } from '../src/handlers/checkout';
import { fulfil } from '../src/handlers/fulfil';
import { handler as getDrop } from '../src/handlers/get-drop';
import { handler as joinQueue } from '../src/handlers/join-queue';
import { handler as myOrders } from '../src/handlers/my-orders';
import { handler as queueMe } from '../src/handlers/queue-me';
import { handler as reserve } from '../src/handlers/reserve';
import { handler as session } from '../src/handlers/session';
import { dropKey } from '../src/keys';

type Handler = (e: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;
const routes: [string, RegExp, Handler][] = [
  ['POST', /^\/session$/, session],
  ['GET', /^\/drops\/([^/]+)$/, getDrop],
  ['POST', /^\/drops\/([^/]+)\/queue$/, joinQueue],
  ['GET', /^\/drops\/([^/]+)\/queue\/me$/, queueMe],
  ['POST', /^\/drops\/([^/]+)\/reserve$/, reserve],
  ['POST', /^\/drops\/([^/]+)\/checkout$/, checkout],
  ['GET', /^\/me\/orders$/, myOrders],
];

const DROP_ID = process.env.DROP_ID!;
const BATCH = Number(process.env.BATCH_SIZE);

// Locally there's no queue: hand the message straight to the fulfilment worker.
sqs.send = (async (cmd: { input: { MessageBody: string } }) => {
  await fulfil(cmd.input.MessageBody);
  return {};
}) as never;

async function seed() {
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: dropKey(DROP_ID) }));
  if (Item) return;
  const startsAt = Math.floor(Date.now() / 1000) + 60; // one minute away, so the countdown is visible
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      ...dropKey(DROP_ID), name: 'Curbside 500 Chalk', priceCents: 16000, totalStock: 500, remaining: 500,
      startsAt, status: 'SCHEDULED', nextTicket: 0, admittedUpTo: 0,
    },
  }));
  console.log(`seeded drop "${DROP_ID}", opens at ${new Date(startsAt * 1000).toLocaleTimeString()}`);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://local');
  const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
  let body = '';
  for await (const chunk of req) body += chunk;
  const result = route
    ? await route[2]({
        rawPath: url.pathname,
        pathParameters: { id: url.pathname.match(route[1])![1] },
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)])),
        body,
        requestContext: { requestId: randomUUID() },
      } as unknown as APIGatewayProxyEventV2)
    : { statusCode: 404, body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No such route' } }) };
  res.writeHead(result.statusCode ?? 200, { 'content-type': 'application/json' });
  res.end(result.body);
}).listen(3001, async () => {
  await seed();
  console.log('local API on http://localhost:3001');
  const run = () => tick(DROP_ID, BATCH).catch((err) => console.error('tick failed', err));
  void run();
  setInterval(run, 10_000);
});
