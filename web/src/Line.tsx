// The queue as a track: the filled part is everyone let in so far, and you're the marker at the end.
export function Line({ ticketNo, position }: { ticketNo: number; position: number | null }) {
  // position = ticketNo - admittedUpTo counts you too, so the people ahead of you are one fewer.
  const others = position === null ? null : Math.max(0, position - 1);
  const admittedShare = others === null ? 0 : (ticketNo - others) / ticketNo;
  const ahead =
    others === null ? 'Finding your place…'
    : others === 0 ? "You're next"
    : `${others.toLocaleString()} ${others === 1 ? 'person' : 'people'} ahead of you`;

  return (
    <div className="line">
      <div className="track" aria-hidden="true">
        {/* no fill until the place is known, so it never animates from a stale width */}
        {others !== null && <div className="fill" style={{ width: `${Math.min(100, admittedShare * 100)}%` }} />}
        <span className="you">You</span>
      </div>
      {/* polite: the position changes every 10 s batch; it's read out without interrupting anything else */}
      <p className="ahead" aria-live="polite">{ahead}</p>
      <p className="ticket">Your number in line is {ticketNo.toLocaleString()}.</p>
    </div>
  );
}
