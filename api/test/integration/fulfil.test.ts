import type { SQSEvent } from 'aws-lambda';
import { fulfil, handler } from '../../src/handlers/fulfil';
import { createTable, deleteTable } from './table';

const table = process.env.TABLE_NAME!;
beforeAll(() => createTable(table));
afterAll(() => deleteTable(table));

const msg = (orderId: string) => JSON.stringify({ orderId, userId: 'u1', dropId: 'd1' });

test('the same order delivered twice sends one receipt', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});

  expect(await fulfil(msg('o-dup'))).toBe('sent');
  expect(await fulfil(msg('o-dup'))).toBe('skipped');
  expect(log.mock.calls.filter(([line]) => String(line).includes('receipt sent'))).toHaveLength(1);
  log.mockRestore();
});

test('a bad record fails alone: partial batch response lists only its messageId', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const event = {
    Records: [
      { messageId: 'm1', body: msg('o-ok-1') },
      { messageId: 'm2', body: 'not json' },
      { messageId: 'm3', body: JSON.stringify({ orderId: 42 }) },
      { messageId: 'm4', body: msg('o-ok-2') },
    ],
  } as unknown as SQSEvent;

  expect(await handler(event)).toEqual({ batchItemFailures: [{ itemIdentifier: 'm2' }, { itemIdentifier: 'm3' }] });
});
