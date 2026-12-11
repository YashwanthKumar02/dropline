import { tick, TICK_SECONDS } from '../admitter';

// EventBridge rules can't fire more often than once a minute, so each invocation runs several 10 s ticks.
// With no live drop a tick returns in milliseconds, so the idle cost is ~43k tiny invocations a month.
// shortcut: one drop at a time, named by DROP_ID. Upgrade: keep an item listing live drops and tick each one.
export const handler = async (): Promise<void> => {
  const dropId = process.env.DROP_ID;
  const batchSize = Number(process.env.BATCH_SIZE ?? 100);
  const ticks = Number(process.env.ADMITTER_TICKS ?? 6);
  if (!dropId || !Number.isInteger(batchSize) || batchSize < 1) throw new Error('DROP_ID and a positive BATCH_SIZE are required');

  for (let i = 0; i < ticks; i++) {
    const startedAt = Date.now();
    const result = await tick(dropId, batchSize);
    console.log(JSON.stringify({ level: 'info', msg: 'tick', dropId, ...result }));
    // Keep ticking only while live or about to start; otherwise the next minute's invocation checks again.
    const startsSoon = result.status === 'SCHEDULED' && result.startsAt - Date.now() / 1000 < 60;
    if (result.status !== 'LIVE' && !startsSoon) return;
    if (i < ticks - 1) await new Promise((r) => setTimeout(r, Math.max(0, TICK_SECONDS * 1000 - (Date.now() - startedAt))));
  }
};
