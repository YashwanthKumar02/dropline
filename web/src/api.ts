// Thin fetch wrapper: adds the session token, turns {error: {code, message}} into ApiError, and keeps the
// retry rules in one place. VITE_API_URL is the deployed API Gateway URL; in dev, Vite proxies /api.
const BASE = import.meta.env.VITE_API_URL ?? '/api';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export type Drop = {
  dropId: string;
  name: string;
  priceCents: number;
  totalStock: number;
  remaining: number;
  startsAt: number;
  status: 'SCHEDULED' | 'LIVE' | 'ENDED';
};
export type Position = { ticketNo: number; position: number; admitted: boolean };
export type Order = { orderId: string; dropId: string; priceCents: number; status: string; createdAt: string };

// localStorage, not sessionStorage: a refresh or a new tab keeps the same user, and so the same place in line.
const TOKEN_KEY = 'dropline.token';

let pending: Promise<string> | null = null;

// Shared promise: the page's first few requests start together, and without this each would create its own user.
function newSession(): Promise<string> {
  pending ??= fetch(`${BASE}/session`, { method: 'POST' })
    .then(async (res) => {
      if (!res.ok) throw new ApiError(res.status, 'SESSION_FAILED', 'Could not start a session');
      const { token } = await res.json();
      localStorage.setItem(TOKEN_KEY, token);
      return token as string;
    })
    .finally(() => (pending = null));
  return pending;
}

type Init = { method?: string; body?: string; headers?: Record<string, string> };

export async function call<T>(path: string, init: Init = {}, retried = false): Promise<T> {
  const token = localStorage.getItem(TOKEN_KEY) ?? (await newSession());
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method: init.method ?? 'GET',
      body: init.body,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...init.headers },
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'No connection. Check your network and try again.');
  }
  if (res.status === 401) {
    // Token expired (24 h): start a fresh session once. The old place in line belonged to the old user.
    localStorage.removeItem(TOKEN_KEY);
    if (!retried) return call(path, init, true);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? `HTTP_${res.status}`, data?.error?.message ?? res.statusText);
  return data as T;
}

// Worth retrying: the request may not have arrived, or the server asked us to slow down / try again.
export const isRetryable = (err: unknown) =>
  err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500);

// Polling delay: 2 s normally, doubling up to 30 s while the API says 429 (API Gateway throttling).
export const nextPollDelay = (current: number, err: unknown) =>
  err instanceof ApiError && err.status === 429 ? Math.min(current * 2, 30_000) : 2_000;

/**
 * One idempotency key per checkout attempt (per click), reused on every retry of that attempt. However many times
 * the request is resent after a timeout, the server creates one order and returns the same response.
 */
export async function checkout(dropId: string): Promise<Order> {
  const key = crypto.randomUUID();
  for (let attempt = 1; ; attempt++) {
    try {
      return await call<Order>(`/drops/${dropId}/checkout`, {
        method: 'POST',
        body: JSON.stringify({ paymentToken: 'tok_mock' }), // identical bytes every retry, or the server returns 422
        headers: { 'idempotency-key': key },
      });
    } catch (err) {
      if (!isRetryable(err) || attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}
