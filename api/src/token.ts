import { createHmac, timingSafeEqual } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const TOKEN_TTL_SECONDS = 24 * 3600;

const hmac = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');

// Token = "<userId>.<expEpochSecs>.<hmac>". No JWT library: we sign one claim, and a 10-line HMAC is easy to explain.
export function signToken(userId: string, secret: string, now: number): string {
  const payload = `${userId}.${now + TOKEN_TTL_SECONDS}`;
  return `${payload}.${hmac(secret, payload)}`;
}

export function verifyToken(token: string, secret: string, now: number): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userId, exp, sig] = parts as [string, string, string];
  const expected = Buffer.from(hmac(secret, `${userId}.${exp}`));
  const given = Buffer.from(sig);
  // timingSafeEqual so an attacker can't learn the signature byte by byte from response times.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (Number(exp) < now) return null;
  return userId;
}

let cached: string | undefined;

// Fetched once per cold start and kept in module scope, so SSM is called once per container, not per request.
export async function getSecret(): Promise<string> {
  if (cached) return cached;
  // TOKEN_SECRET is for local runs and tests only; in AWS the secret lives in SSM as a SecureString.
  if (process.env.TOKEN_SECRET) return (cached = process.env.TOKEN_SECRET);
  const out = await new SSMClient({}).send(
    new GetParameterCommand({ Name: process.env.TOKEN_SECRET_PARAM, WithDecryption: true }),
  );
  if (!out.Parameter?.Value) throw new Error('token secret missing in SSM');
  return (cached = out.Parameter.Value);
}
