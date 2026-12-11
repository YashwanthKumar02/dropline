import { useEffect, useRef, useState } from 'react';
import { call, type Drop, type Order } from './api';

const money = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);

export function Orders() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
    call<{ orders: Order[] }>('/me/orders').then(
      (r) => {
        setOrders(r.orders);
        for (const id of new Set(r.orders.map((o) => o.dropId))) {
          // A missing name only hides the item column; the order itself is already shown.
          call<Drop>(`/drops/${id}`).then((d) => setNames((n) => ({ ...n, [id]: d.name })), () => {});
        }
      },
      () => setError('Could not load your orders. Reload the page to try again.'),
    );
  }, []);

  return (
    <section className="stage">
      <h2 ref={heading} tabIndex={-1}>My orders</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {orders === null && !error && <p>Loading your orders…</p>}
      {orders?.length === 0 && <p>No orders yet. When you buy something, it shows up here.</p>}
      {orders && orders.length > 0 && (
        <ul className="orders">
          {orders.map((o) => (
            <li key={o.orderId}>
              <span className="item">{names[o.dropId] ?? o.dropId}</span>
              <span className="mono-id">{o.orderId.slice(0, 8)}</span>
              <span>{new Date(o.createdAt).toLocaleString()}</span>
              <span>{money(o.priceCents)}</span>
              <span>{o.status === 'CONFIRMED' ? 'Confirmed' : o.status}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
