// The interface a real provider would sit behind. idempotencyKey matters: providers dedupe charges on it,
// so 20 concurrent retries of one checkout produce one charge, not 20.
export interface PaymentGateway {
  charge(input: { amountCents: number; paymentToken: string; idempotencyKey: string }): Promise<{ paymentId: string }>;
  refund(paymentId: string): Promise<void>;
}

export const mockPayments: PaymentGateway = {
  async charge({ idempotencyKey }) {
    return { paymentId: `pay_${idempotencyKey}` };
  },
  async refund() {},
};
