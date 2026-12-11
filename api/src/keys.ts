// Every item's key in one place, so the single-table layout can be read top to bottom.
export const dropKey = (dropId: string) => ({ PK: `DROP#${dropId}`, SK: 'META' });
export const ticketKey = (dropId: string, userId: string) => ({ PK: `DROP#${dropId}`, SK: `TICKET#${userId}` });
export const reservationKey = (dropId: string, userId: string) => ({ PK: `DROP#${dropId}`, SK: `RES#${userId}` });
export const idemKey = (key: string) => ({ PK: `IDEM#${key}`, SK: 'IDEM' });
export const receiptKey = (orderId: string) => ({ PK: `RECEIPT#${orderId}`, SK: 'RECEIPT' });
// One marker per hold (userId + its expiresAt), so a duplicate stream delivery can't restock the same hold twice.
export const restockKey = (dropId: string, userId: string, expiresAt: number) =>
  ({ PK: `DROP#${dropId}`, SK: `RESTOCK#${userId}#${expiresAt}` });
