import { randomUUID } from 'crypto';
import { Kysely } from 'kysely';
import { createDb } from '../src/database/create-db';
import { Database } from '../src/database/schema';
import { LedgerService } from '../src/ledger/ledger.service';
import { PaymentsService } from '../src/payments/payments.service';

/**
 * PaymentsService against the real test database.
 * Run just this file with: npm run test:e2e -- payments.e2e
 */
describe('PaymentsService', () => {
  let db: Kysely<Database>;
  let ledger: LedgerService;
  let payments: PaymentsService;

  /** Unique per test: the test DB isn't wiped between runs, so balances accumulate. */
  const newMerchant = () => `m_${randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    ledger = new LedgerService(db);
    payments = new PaymentsService(db, ledger);
  });

  afterAll(async () => {
    await db.destroy();
  });

  it('create: a new payment starts in processing', async () => {
    const payment = await payments.create({
      customerId: 'cus_test',
      merchantId: 'acme',
      amount: 10000n,
      fee: 300n,
    });

    expect(payment).toMatchObject({
      merchant_id: 'acme',
      customer_id: 'cus_test',
      amount: 10000n,
      fee: 300n,
      status: 'processing',
      refunded_amount: 0n,
    });
  });

  it('create: rejects an empty customer id', async () => {
    await expect(
      payments.create({
        customerId: '',
        merchantId: 'acme',
        amount: 10000n,
        fee: 300n,
      }),
    ).rejects.toThrow('cannot be empty');
  });

  it('create: rejects a customer id containing ":"', async () => {
    await expect(
      payments.create({
        customerId: 'cus:1',
        merchantId: 'acme',
        amount: 10000n,
        fee: 300n,
      }),
    ).rejects.toThrow('cannot contain');
  });

  it('markSucceeded: moves processing -> succeeded', async () => {
    const merchantId = newMerchant();
    const payment = await payments.create({
      customerId: 'cus_test',
      merchantId,
      amount: 10000n,
      fee: 300n,
    });

    const succeeded = await payments.markSucceeded(payment.id);

    expect(succeeded.status).toBe('succeeded');
    // The charge was posted: the merchant is owed $97 (credit = negative).
    expect(await ledger.balance({ merchantId })).toBe(-9700n);
  });

  it('markSucceeded: a second "succeeded" is rejected and posts nothing', async () => {
    const merchantId = newMerchant();
    const payment = await payments.create({
      customerId: 'cus_test',
      merchantId,
      amount: 10000n,
      fee: 300n,
    });
    await payments.markSucceeded(payment.id);

    await expect(payments.markSucceeded(payment.id)).rejects.toThrow(
      'status change succeeded -> succeeded is not allowed',
    );
    expect(await ledger.balance({ merchantId })).toBe(-9700n);
  });

  it('markSucceeded: rejects an unknown payment', async () => {
    await expect(
      payments.markSucceeded('00000000-0000-0000-0000-000000000000'),
    ).rejects.toThrow('not found');
  });

  it('markFailed: moves processing -> failed and posts nothing', async () => {
    const merchantId = newMerchant();
    const payment = await payments.create({
      customerId: 'cus_test',
      merchantId,
      amount: 10000n,
      fee: 300n,
    });

    const failed = await payments.markFailed(payment.id);

    expect(failed.status).toBe('failed');
    expect(await ledger.balance({ merchantId })).toBe(0n);
  });

  it('markFailed: failed is final, so a later success is rejected', async () => {
    const merchantId = newMerchant();
    const payment = await payments.create({
      customerId: 'cus_test',
      merchantId,
      amount: 10000n,
      fee: 300n,
    });
    await payments.markFailed(payment.id);

    await expect(payments.markSucceeded(payment.id)).rejects.toThrow(
      'status change failed -> succeeded is not allowed',
    );
    expect(await ledger.balance({ merchantId })).toBe(0n);
  });

  /** A $100 payment ($3 fee) that has succeeded: merchant balance -9700. */
  const succeededPayment = async () => {
    const merchantId = newMerchant();
    const payment = await payments.create({
      customerId: 'cus_test',
      merchantId,
      amount: 10000n,
      fee: 300n,
    });
    await payments.markSucceeded(payment.id);
    return { merchantId, paymentId: payment.id };
  };
  const newRefundId = () => `r_${randomUUID()}`;
  const newDisputeId = () => `d_${randomUUID()}`;

  describe('refund', () => {
    it('the timeline: partial, partial, too much, the rest, then nothing left', async () => {
      const { merchantId, paymentId } = await succeededPayment();

      // Row 1: $30 of $100.
      let p = await payments.refund(paymentId, {
        refundId: newRefundId(),
        amount: 3000n,
      });
      expect(p).toMatchObject({
        status: 'partially_refunded',
        refunded_amount: 3000n,
      });

      // Row 2: $50 more, $80 total.
      p = await payments.refund(paymentId, {
        refundId: newRefundId(),
        amount: 5000n,
      });
      expect(p).toMatchObject({
        status: 'partially_refunded',
        refunded_amount: 8000n,
      });

      // Row 3: $40 asked, only $20 left.
      await expect(
        payments.refund(paymentId, { refundId: newRefundId(), amount: 4000n }),
      ).rejects.toThrow('greater than what is left');

      // Row 4: exactly the $20 left.
      p = await payments.refund(paymentId, {
        refundId: newRefundId(),
        amount: 2000n,
      });
      expect(p).toMatchObject({ status: 'refunded', refunded_amount: 10000n });

      // Row 5: refunded is final.
      await expect(
        payments.refund(paymentId, { refundId: newRefundId(), amount: 100n }),
      ).rejects.toThrow('must be succeeded or partially_refunded');

      // Merchant gave back all $100 but keeps paying the $3 fee: -9700 + 10000.
      expect(await ledger.balance({ merchantId })).toBe(300n);
    });

    it('a rejected refund rolls back its ledger posting', async () => {
      const { merchantId, paymentId } = await succeededPayment();

      await expect(
        payments.refund(paymentId, { refundId: newRefundId(), amount: 20000n }),
      ).rejects.toThrow('greater than what is left');

      // The posting ran first, then the throw undid it.
      expect(await ledger.balance({ merchantId })).toBe(-9700n);
    });

    it('a retry with the same refundId refunds only once', async () => {
      const { merchantId, paymentId } = await succeededPayment();
      const refundId = newRefundId();

      await payments.refund(paymentId, { refundId, amount: 3000n });
      const retried = await payments.refund(paymentId, {
        refundId,
        amount: 3000n,
      });

      expect(retried).toMatchObject({
        status: 'partially_refunded',
        refunded_amount: 3000n,
      });
      expect(await ledger.balance({ merchantId })).toBe(-6700n);
    });

    it('a retry of a full refund returns the payment instead of failing', async () => {
      // Why retry is checked before status: the second call sees "refunded".
      const { paymentId } = await succeededPayment();
      const refundId = newRefundId();

      await payments.refund(paymentId, { refundId, amount: 10000n });
      const retried = await payments.refund(paymentId, {
        refundId,
        amount: 10000n,
      });

      expect(retried.status).toBe('refunded');
    });

    it('two refunds at the same moment cannot both spend the same money', async () => {
      const { merchantId, paymentId } = await succeededPayment();

      // $60 + $60 on a $100 payment: the lock makes one wait, then it sees $40 left.
      const results = await Promise.allSettled([
        payments.refund(paymentId, { refundId: newRefundId(), amount: 6000n }),
        payments.refund(paymentId, { refundId: newRefundId(), amount: 6000n }),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(await ledger.balance({ merchantId })).toBe(-9700n + 6000n);
    });

    it('cannot refund a payment that never succeeded', async () => {
      const payment = await payments.create({
        customerId: 'cus_test',
        merchantId: newMerchant(),
        amount: 10000n,
        fee: 300n,
      });

      await expect(
        payments.refund(payment.id, { refundId: newRefundId(), amount: 1000n }),
      ).rejects.toThrow('must be succeeded or partially_refunded');
    });
  });

  describe('openDispute', () => {
    it('moves to disputed, records the dispute, and pulls the funds from the merchant', async () => {
      const { merchantId, paymentId } = await succeededPayment();

      const p = await payments.openDispute(paymentId, {
        reason: 'fraudulent',
        disputeId: 'd_net_1_' + paymentId,
        amount: 10000n,
      });

      expect(p).toMatchObject({
        status: 'disputed',
        dispute_id: 'd_net_1_' + paymentId,
        disputed_amount: 10000n,
        dispute_reason: 'fraudulent',
      });
      // -9700 from the charge, +10000 taken back: the merchant now owes the $3 fee.
      expect(await ledger.balance({ merchantId })).toBe(300n);
    });

    it('after a partial refund, only what is left can be disputed', async () => {
      const { merchantId, paymentId } = await succeededPayment();
      await payments.refund(paymentId, {
        refundId: newRefundId(),
        amount: 3000n,
      });

      // $100 paid, $30 refunded: disputing the full $100 would take the $30 twice.
      await expect(
        payments.openDispute(paymentId, {
          reason: 'fraudulent',
          disputeId: newDisputeId(),
          amount: 10000n,
        }),
      ).rejects.toThrow('greater than what is left');
      // ...and that rejected attempt's ledger posting was rolled back.
      expect(await ledger.balance({ merchantId })).toBe(-6700n);

      const p = await payments.openDispute(paymentId, {
        reason: 'fraudulent',
        disputeId: newDisputeId(),
        amount: 7000n,
      });
      expect(p).toMatchObject({ status: 'disputed', disputed_amount: 7000n });
      expect(await ledger.balance({ merchantId })).toBe(300n);
    });

    it('a retry with the same disputeId returns the payment and posts once', async () => {
      const { merchantId, paymentId } = await succeededPayment();
      const disputeId = newDisputeId();

      await payments.openDispute(paymentId, {
        disputeId,
        reason: 'fraudulent',
        amount: 10000n,
      });
      const retried = await payments.openDispute(paymentId, {
        reason: 'fraudulent',
        disputeId,
        amount: 10000n,
      });

      expect(retried.status).toBe('disputed');
      expect(await ledger.balance({ merchantId })).toBe(300n);
    });

    it('a second, different dispute on the same payment is rejected', async () => {
      const { paymentId } = await succeededPayment();
      await payments.openDispute(paymentId, {
        reason: 'fraudulent',
        disputeId: newDisputeId(),
        amount: 10000n,
      });

      await expect(
        payments.openDispute(paymentId, {
          reason: 'fraudulent',
          disputeId: newDisputeId(),
          amount: 10000n,
        }),
      ).rejects.toThrow('must be succeeded or partially_refunded');
    });

    it('a disputed payment cannot be refunded', async () => {
      const { paymentId } = await succeededPayment();
      await payments.openDispute(paymentId, {
        reason: 'fraudulent',
        disputeId: newDisputeId(),
        amount: 10000n,
      });

      await expect(
        payments.refund(paymentId, { refundId: newRefundId(), amount: 1000n }),
      ).rejects.toThrow('must be succeeded or partially_refunded');
    });

    it('cannot dispute a payment that never succeeded', async () => {
      const payment = await payments.create({
        customerId: 'cus_test',
        merchantId: newMerchant(),
        amount: 10000n,
        fee: 300n,
      });

      await expect(
        payments.openDispute(payment.id, {
          reason: 'fraudulent',
          disputeId: newDisputeId(),
          amount: 10000n,
        }),
      ).rejects.toThrow('must be succeeded or partially_refunded');
    });

    it.each([0n, -500n])(
      'rejects a non-positive amount (%s) and posts nothing',
      async (amount) => {
        const { merchantId, paymentId } = await succeededPayment();

        await expect(
          payments.openDispute(paymentId, {
            reason: 'fraudulent',
            disputeId: newDisputeId(),
            amount,
          }),
        ).rejects.toThrow('must be positive');
        expect(await ledger.balance({ merchantId })).toBe(-9700n);
      },
    );
  });

  describe('resolveDispute', () => {
    /** A $100 payment with a full $100 dispute open: merchant balance +300. */
    const disputedPayment = async () => {
      const { merchantId, paymentId } = await succeededPayment();
      const disputeId = newDisputeId();
      await payments.openDispute(paymentId, {
        disputeId,
        reason: 'fraudulent',
        amount: 10000n,
      });
      return { merchantId, paymentId, disputeId };
    };

    it('won: moves to dispute_won and returns the funds to the merchant', async () => {
      const { merchantId, paymentId, disputeId } = await disputedPayment();

      const p = await payments.resolveDispute(paymentId, {
        disputeId,
        outcome: 'won',
      });

      expect(p.status).toBe('dispute_won');
      expect(p.dispute_reason).toBe('fraudulent'); // kept for history
      // Back to where the charge left it: the merchant is owed $97.
      expect(await ledger.balance({ merchantId })).toBe(-9700n);
    });

    it('lost: moves to dispute_lost and posts nothing', async () => {
      const { merchantId, paymentId, disputeId } = await disputedPayment();

      const p = await payments.resolveDispute(paymentId, {
        disputeId,
        outcome: 'lost',
      });

      expect(p.status).toBe('dispute_lost');
      // The funds already left when the dispute opened.
      expect(await ledger.balance({ merchantId })).toBe(300n);
    });

    it.each(['won', 'lost'] as const)(
      'a retry of %s returns the payment and posts nothing more',
      async (outcome) => {
        const { merchantId, paymentId, disputeId } = await disputedPayment();

        await payments.resolveDispute(paymentId, { disputeId, outcome });
        const balance = await ledger.balance({ merchantId });
        const retried = await payments.resolveDispute(paymentId, {
          disputeId,
          outcome,
        });

        expect(retried.status).toBe(
          outcome === 'won' ? 'dispute_won' : 'dispute_lost',
        );
        expect(await ledger.balance({ merchantId })).toBe(balance);
      },
    );

    it('a contradicting outcome is rejected: lost, then told won', async () => {
      const { merchantId, paymentId, disputeId } = await disputedPayment();
      await payments.resolveDispute(paymentId, { disputeId, outcome: 'lost' });

      await expect(
        payments.resolveDispute(paymentId, { disputeId, outcome: 'won' }),
      ).rejects.toThrow('cannot resolve a dispute in status dispute_lost');
      // No money was returned.
      expect(await ledger.balance({ merchantId })).toBe(300n);
    });

    it('rejects a disputeId that does not match the payment', async () => {
      const { paymentId } = await disputedPayment();

      await expect(
        payments.resolveDispute(paymentId, {
          disputeId: newDisputeId(),
          outcome: 'won',
        }),
      ).rejects.toThrow('does not match');
    });

    it('rejects a payment with no open dispute', async () => {
      const { paymentId } = await succeededPayment();

      await expect(
        payments.resolveDispute(paymentId, {
          disputeId: newDisputeId(),
          outcome: 'won',
        }),
      ).rejects.toThrow('cannot resolve a dispute in status succeeded');
    });

    it('won after a partial refund returns only the disputed amount', async () => {
      const { merchantId, paymentId } = await succeededPayment();
      await payments.refund(paymentId, {
        refundId: newRefundId(),
        amount: 3000n,
      });
      const disputeId = newDisputeId();
      await payments.openDispute(paymentId, {
        disputeId,
        reason: 'fraudulent',
        amount: 7000n,
      });

      await payments.resolveDispute(paymentId, { disputeId, outcome: 'won' });

      // -9700 charge, +3000 refund, +7000 dispute, -7000 won.
      expect(await ledger.balance({ merchantId })).toBe(-6700n);
    });
  });
});
