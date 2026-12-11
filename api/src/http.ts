import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { getSecret, verifyToken } from './token';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return { statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

// Every handler goes through this so errors always come out as {error: {code, message}} and are logged once.
export function route(fn: (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const requestId = event.requestContext?.requestId;
    try {
      return await fn(event);
    } catch (err) {
      if (err instanceof AppError) return json(err.status, { error: { code: err.code, message: err.message } });
      console.error(JSON.stringify({ level: 'error', requestId, msg: 'unhandled', err: String(err) }));
      return json(500, { error: { code: 'INTERNAL', message: 'Something went wrong' } });
    }
  };
}

export async function requireUser(event: APIGatewayProxyEventV2): Promise<string> {
  const token = event.headers?.authorization?.replace(/^Bearer /, '') ?? '';
  const userId = verifyToken(token, await getSecret(), Math.floor(Date.now() / 1000));
  if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid session token');
  return userId;
}
