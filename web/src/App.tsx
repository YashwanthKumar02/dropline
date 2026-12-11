import { useEffect, useRef, useState } from 'react';
import { ApiError, call, checkout, isRetryable, nextPollDelay, type Drop, type Order, type Position } from './api';
import { Line } from './Line';
import { Orders } from './Orders';
import { Shoe } from './Shoe';

const DROP_ID = import.meta.env.VITE_DROP_ID ?? 'demo';

type Step =
  | { name: 'start' }
  | { name: 'queued'; pos: Position | null; ticketNo: number }
  | { name: 'admitted' }
  | { name: 'held'; expiresAt: number | null }
  | { name: 'expired' }
  | { name: 'soldOut' }
  | { name: 'done'; order: Order };

const STEPS = ['Join the line', 'Reserve', 'Pay', 'Done'];
const stepIndex: Record<Step['name'], number> = { start: 0, queued: 0, admitted: 1, expired: 1, soldOut: 1, held: 2, done: 3 };

// Remembers progress per drop, so a refresh resumes instead of starting over.
const memory = {
  get: (k: string) => localStorage.getItem(`dropline.${DROP_ID}.${k}`),
  set: (k: string, v: string) => localStorage.setItem(`dropline.${DROP_ID}.${k}`, v),
  del: (k: string) => localStorage.removeItem(`dropline.${DROP_ID}.${k}`),
};

const money = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
const clock = (secs: number) => `${Math.floor(secs / 60)}:${String(Math.max(0, secs) % 60).padStart(2, '0')}`;

function message(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Reload the page to continue.';
  if (err.code === 'NETWORK') return err.message;
  if (err.status === 429) return 'Lots of people are here right now. Retrying more slowly.';
  if (err.status >= 500) return 'The store is busy. Try again in a moment.';
  return err.message;
}

function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

export function App() {
  const [view, setView] = useState<'drop' | 'orders'>('drop');
  const [drop, setDrop] = useState<Drop | null>(null);
  const [step, setStep] = useState<Step>({ name: 'start' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const paying = useRef(false); // a ref, not state: a double click lands before React re-renders the disabled button
  const heading = useRef<HTMLHeadingElement>(null);
  const now = useNow();

  // Drop details every 5 s: picks up SCHEDULED -> LIVE and the remaining count.
  useEffect(() => {
    let stopped = false;
    const load = () =>
      call<Drop>(`/drops/${DROP_ID}`).then((d) => !stopped && setDrop(d), (err) => !stopped && setError(message(err)));
    void load();
    const id = setInterval(load, 5000);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, []);

  // Resume after a refresh: a live hold first, else rejoin the line (joining again returns the same ticket).
  useEffect(() => {
    const expiresAt = Number(memory.get('holdExpiresAt'));
    if (expiresAt > Date.now() / 1000) setStep({ name: 'held', expiresAt });
    else if (memory.get('joined')) void join(); // runs once on load
  }, []);

  // Each new step moves focus to its heading, so keyboard and screen reader users land on what changed.
  useEffect(() => {
    if (view === 'drop') heading.current?.focus();
  }, [step.name, view]);

  // Poll the queue position every 2 s while in line, backing off on 429.
  useEffect(() => {
    if (step.name !== 'queued') return;
    let stopped = false;
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const pos = await call<Position>(`/drops/${DROP_ID}/queue/me`);
        if (stopped) return;
        delay = nextPollDelay(delay, null);
        setError(null);
        if (pos.admitted) {
          setAnnouncement("It's your turn. You can reserve now.");
          setStep({ name: 'admitted' });
          return;
        }
        setStep({ name: 'queued', pos, ticketNo: pos.ticketNo });
      } catch (err) {
        delay = nextPollDelay(delay, err);
        if (!stopped) setError(message(err));
      }
      if (!stopped) timer = setTimeout(poll, delay);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [step.name]);

  // The hold timer: warn once at one minute, and end the hold at zero.
  const holdLeft = step.name === 'held' && step.expiresAt ? step.expiresAt - now : null;
  useEffect(() => {
    if (holdLeft === 60) setAnnouncement('One minute left to pay.');
    if (holdLeft !== null && holdLeft <= 0) {
      memory.del('holdExpiresAt');
      setAnnouncement('Your hold ran out.');
      setStep({ name: 'expired' });
    }
  }, [holdLeft]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const join = () =>
    run(async () => {
      const { ticketNo } = await call<{ ticketNo: number }>(`/drops/${DROP_ID}/queue`, { method: 'POST' });
      memory.set('joined', '1');
      setStep({ name: 'queued', pos: null, ticketNo });
    });

  const reserve = () =>
    run(async () => {
      try {
        const res = await call<{ expiresAt: number }>(`/drops/${DROP_ID}/reserve`, { method: 'POST' });
        memory.set('holdExpiresAt', String(res.expiresAt));
        setStep({ name: 'held', expiresAt: res.expiresAt });
      } catch (err) {
        const code = err instanceof ApiError ? err.code : '';
        if (code === 'SOLD_OUT') return setStep({ name: 'soldOut' });
        // A hold from another tab: show it, with a timer only if this browser knows when it ends.
        if (code === 'ALREADY_RESERVED') return setStep({ name: 'held', expiresAt: Number(memory.get('holdExpiresAt')) || null });
        if (code === 'NOT_ADMITTED') return void join();
        throw err;
      }
    });

  const pay = () => {
    if (paying.current) return; // second click of a double click: ignored, the first one is already paying
    paying.current = true;
    void run(async () => {
      try {
        const order = await checkout(DROP_ID);
        memory.del('holdExpiresAt');
        setAnnouncement('Order confirmed.');
        setStep({ name: 'done', order });
      } catch (err) {
        const code = err instanceof ApiError ? err.code : '';
        if (code === 'HOLD_EXPIRED' || code === 'NO_RESERVATION') {
          memory.del('holdExpiresAt');
          return setStep({ name: 'expired' });
        }
        if (code === 'ALREADY_PURCHASED') return setView('orders');
        if (!isRetryable(err)) memory.del('holdExpiresAt');
        throw err;
      } finally {
        paying.current = false;
      }
    });
  };

  const soldOut = drop !== null && drop.remaining <= 0;

  const soldOutStage = () => (
        <>
          <h2 ref={heading} tabIndex={-1}>Sold out</h2>
          <p>Every one is sold or on hold. Holds that run out go back on sale, so check again in a few minutes.</p>
          <button className="secondary" onClick={reserve} disabled={busy}>
            {busy ? 'Checking…' : 'Check again'}
          </button>
        </>
  );

  function stage() {
    if (!drop) return <h2 ref={heading} tabIndex={-1}>Loading the drop</h2>;
    // Admitted but nothing left: say so, rather than "It's your turn" over a disabled button.
    if (soldOut && step.name === 'admitted') return soldOutStage();
    switch (step.name) {
      case 'start':
        if (drop.status === 'ENDED') return <h2 ref={heading} tabIndex={-1}>This drop has ended</h2>;
        return (
          <>
            {drop.status === 'SCHEDULED' ? (
              <h2 ref={heading} tabIndex={-1}>
                Opens in <span className="countdown">{clock(Math.max(0, drop.startsAt - now))}</span>
              </h2>
            ) : (
              <h2 ref={heading} tabIndex={-1}>On sale now</h2>
            )}
            <p>Places are given out in the order people join. Joining early doesn't cost anything.</p>
            <button className="primary" onClick={join} disabled={busy}>
              {busy ? 'Joining…' : 'Join the line'}
            </button>
          </>
        );
      case 'queued':
        return (
          <>
            <h2 ref={heading} tabIndex={-1}>You're in line</h2>
            {/* Before the sale opens, the clock is the news; your place comes second. */}
            {drop.status === 'SCHEDULED' && (
              <p className="opens">Sale opens in <span className="countdown">{clock(Math.max(0, drop.startsAt - now))}</span></p>
            )}
            <Line ticketNo={step.ticketNo} position={step.pos?.position ?? null} />
            <p>Keep this page open. When it's your turn, you'll be able to reserve.</p>
          </>
        );
      case 'admitted':
        return (
          <>
            <h2 ref={heading} tabIndex={-1}>It's your turn</h2>
            <p>Reserving holds one for you for 5 minutes while you pay.</p>
            <button className="primary" onClick={reserve} disabled={busy || soldOut}>
              {busy ? 'Reserving…' : 'Reserve one'}
            </button>
          </>
        );
      case 'held':
        return (
          <>
            <h2 ref={heading} tabIndex={-1}>Held for you</h2>
            {holdLeft !== null && (
              <p className={holdLeft <= 60 ? 'countdown hold urgent' : 'countdown hold'} role="timer">
                {clock(holdLeft)}
                <span className="visually-hidden"> left to pay</span>
              </p>
            )}
            <p>Pay before the timer runs out, or it goes back on sale for someone else.</p>
            <button className="primary" onClick={pay} disabled={busy} aria-busy={busy}>
              {busy ? 'Paying…' : `Pay ${money(drop.priceCents)}`}
            </button>
          </>
        );
      case 'expired':
        return (
          <>
            <h2 ref={heading} tabIndex={-1}>Your hold ran out</h2>
            <p>It went back on sale. If any are left, you can reserve again.</p>
            <button className="primary" onClick={reserve} disabled={busy || soldOut}>
              {soldOut ? 'None left right now' : busy ? 'Reserving…' : 'Reserve again'}
            </button>
          </>
        );
      case 'soldOut':
        return soldOutStage();
      case 'done':
        return (
          <>
            <h2 ref={heading} tabIndex={-1}>Order confirmed</h2>
            <dl className="receipt">
              <div className="receipt-no"><dt>Order number</dt><dd>{step.order.orderId.slice(0, 8)}</dd></div>
              <div><dt>Item</dt><dd>{drop.name}</dd></div>
              <div><dt>Paid</dt><dd>{money(step.order.priceCents)}</dd></div>
              <div><dt>Time</dt><dd>{new Date(step.order.createdAt).toLocaleString()}</dd></div>
            </dl>
            <p>A receipt is on its way.</p>
            <button className="secondary" onClick={() => setView('orders')}>See my orders</button>
          </>
        );
    }
  }

  return (
    <>
      <header className="bar">
        <span className="wordmark">DropLine</span>
        <p className="demo">Demo store. Payments are simulated.</p>
        {view === 'drop' ? (
          <button className="nav" onClick={() => setView('orders')}>My orders</button>
        ) : (
          <button className="nav" onClick={() => setView('drop')}>Back to the drop</button>
        )}
      </header>
      <main className={view === 'orders' ? 'orders-view' : 'release'}>
        {view === 'orders' ? (
          <Orders />
        ) : (
          <>
            <figure className="shoe-panel">
              <div className="plinth">
                <Shoe />
                <span className="model" aria-hidden="true">Curbside 500</span>
              </div>
            </figure>
            <div className="buy">
              <section className="product" aria-label="Product">
                <h1>{drop?.name ?? 'Loading'}</h1>
                {drop && (
                  <p className="facts">
                    <span>{money(drop.priceCents)}</span>
                    <span>{soldOut ? 'Sold out' : `${drop.remaining} of ${drop.totalStock} left`}</span>
                  </p>
                )}
              </section>

              <ol className="steps" aria-label="Progress">
                {STEPS.map((label, i) => (
                  <li key={label} aria-current={i === stepIndex[step.name] ? 'step' : undefined} className={i < stepIndex[step.name] ? 'past' : undefined}>
                    {label}
                  </li>
                ))}
              </ol>

              <section className="stage" aria-live="off">{stage()}</section>
              {error && <p className="error" role="alert">{error}</p>}
            </div>
          </>
        )}
        <div className="visually-hidden" aria-live="assertive">{announcement}</div>
      </main>
    </>
  );
}
