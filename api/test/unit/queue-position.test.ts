import { queuePosition } from '../../src/queue';

test.each([
  // [ticketNo, admittedUpTo, position, admitted]
  [1, 0, 1, false], // first in line, nobody admitted yet
  [150, 100, 50, false],
  [101, 100, 1, false], // next batch
  [100, 100, 0, true], // exactly on the line
  [5, 100, 0, true], // admitted long ago: position never goes negative
])('ticket %i with admittedUpTo %i -> position %i, admitted %p', (ticketNo, admittedUpTo, position, admitted) => {
  expect(queuePosition(ticketNo, admittedUpTo)).toEqual({ ticketNo, position, admitted });
});
