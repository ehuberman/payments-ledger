import { Inject, Injectable } from '@nestjs/common';
import { Kysely, Selectable, Transaction } from 'kysely';
import { DB } from '../database/database.module';
import { Database, PaymentsTable, DisputeReason } from '../database/schema';
import { LedgerService } from '../ledger/ledger.service';

/** A payment row as read from the database. */
export type Payment = Selectable<PaymentsTable>;

/**
 * Moves payments through the section 6 state machine and posts the matching
 * ledger entries (section 3).
 */
@Injectable()
export class PaymentsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    private readonly ledger: LedgerService,
  ) {}

  async create({
    merchantId,
    customerId,
    amount,
    fee,
  }: {
    merchantId: string;
    customerId: string;
    amount: bigint;
    fee: bigint;
  }): Promise<Payment> {
    if (customerId.length === 0) {
      throw new Error('customer id cannot be empty');
    }
    if (customerId.includes(':')) {
      throw new Error('CustomerID cannot contain a :');
    }
    const newPayment = await this.db
      .insertInto('payments')
      .values({ merchant_id: merchantId, customer_id: customerId, amount, fee })
      .returningAll()
      .executeTakeFirstOrThrow();
    return newPayment;
  }

  /** The card network approved the charge: post it and move to succeeded. */
  markSucceeded(paymentId: string): Promise<Payment> {
    return this.withLockedPayment(paymentId, async (trx, payment) => {
      if (payment.status !== 'processing') {
        throw new Error(
          `payment ${paymentId}: status change ${payment.status} -> succeeded is not allowed`,
        );
      }

      // Pass trx: the posting and the status change commit or roll back together.
      await this.ledger.post(
        {
          type: 'charge_succeeded',
          paymentId: payment.id,
          merchantId: payment.merchant_id,
          amount: payment.amount,
          fee: payment.fee,
        },
        trx,
      );

      return trx
        .updateTable('payments')
        .set({ status: 'succeeded' })
        .where('id', '=', paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  /** The card network declined the charge. No money moved, so nothing posts. */
  markFailed(paymentId: string): Promise<Payment> {
    return this.withLockedPayment(paymentId, async (trx, payment) => {
      if (payment.status !== 'processing') {
        throw new Error(
          `payment ${paymentId}: status change ${payment.status} -> failed is not allowed`,
        );
      }

      return trx
        .updateTable('payments')
        .set({ status: 'failed' })
        .where('id', '=', paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  /**
   * Runs `fn` in a DB transaction with the payment row locked
   * (SELECT … FOR UPDATE), so concurrent changes to one payment happen one at
   * a time. Throws if the payment doesn't exist.
   */
  private withLockedPayment<T>(
    paymentId: string,
    fn: (trx: Transaction<Database>, payment: Payment) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', paymentId)
        .forUpdate()
        .executeTakeFirst();

      if (payment === undefined) {
        throw new Error(`payment ${paymentId} not found`);
      }

      return fn(trx, payment);
    });
  }

  refund(
    paymentId: string,
    { refundId, amount }: { refundId: string; amount: bigint },
  ): Promise<Payment> {
    return this.withLockedPayment(paymentId, async (trx, payment) => {
      // 1. Post first, with trx, so it rolls back if anything below throws.
      const posted = await this.ledger.post(
        {
          type: 'refund',
          refundId,
          paymentId: payment.id,
          merchantId: payment.merchant_id,
          amount,
        },
        trx,
      );

      // 2. This refundId was posted before, so this is a retry. Return as-is.
      if (!posted.created) {
        return payment;
      }

      // 3. Only a succeeded or partially refunded payment can be refunded.
      if (
        payment.status !== 'succeeded' &&
        payment.status !== 'partially_refunded'
      ) {
        throw new Error(
          'payment status must be succeeded or partially_refunded',
        );
      }

      // 4. Can't give back more than is left.
      if (amount > payment.amount - payment.refunded_amount) {
        throw new Error('amount cannot be greater than what is left to refund');
      }

      // 5. New running total; fully refunded once it reaches the payment amount.
      const newRefunded = payment.refunded_amount + amount;
      const newStatus =
        newRefunded === payment.amount ? 'refunded' : 'partially_refunded';

      // 6. Save both changes to this payment only.
      return trx
        .updateTable('payments')
        .set({ refunded_amount: newRefunded, status: newStatus })
        .where('id', '=', paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  /** The card network opened a dispute: pull the funds from the merchant and move to disputed. */
  async openDispute(
    paymentId: string,
    {
      disputeId,
      reason,
      amount,
    }: { disputeId: string; reason: DisputeReason; amount: bigint },
  ): Promise<Payment> {
    // Input-only check: reject before locking anything or posting to the ledger.
    // (async, so this throw becomes a rejected promise like every other error.)
    if (amount <= 0n) {
      throw new Error(`dispute amount must be positive, got ${amount}`);
    }

    return this.withLockedPayment(paymentId, async (trx, payment) => {
      // 1. Post first, with trx, so it rolls back if anything below throws.
      const posted = await this.ledger.post(
        {
          type: 'dispute_opened',
          disputeId,
          paymentId: payment.id,
          merchantId: payment.merchant_id,
          amount,
        },
        trx,
      );

      // 2. This disputeId was posted before, so this is a retry. Return as-is.
      if (!posted.created) {
        return payment;
      }

      // 3. Only a succeeded or partially refunded payment can be disputed.
      if (
        payment.status !== 'succeeded' &&
        payment.status !== 'partially_refunded'
      ) {
        throw new Error(
          'payment status must be succeeded or partially_refunded',
        );
      }

      // 4. Money already refunded can't be disputed too.
      if (amount > payment.amount - payment.refunded_amount) {
        throw new Error(
          'dispute amount cannot be greater than what is left on the payment',
        );
      }

      // 5. One dispute per payment: record it and move to disputed.
      return trx
        .updateTable('payments')
        .set({
          status: 'disputed',
          dispute_id: disputeId,
          disputed_amount: amount,
          dispute_reason: reason,
        })
        .where('id', '=', paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  /**
   * The card network decided the dispute. Won: the funds go back to the
   * merchant. Lost: they stay with the customer, so nothing posts (section 3).
   */
  async resolveDispute(
    paymentId: string,
    { disputeId, outcome }: { disputeId: string; outcome: 'won' | 'lost' },
  ): Promise<Payment> {
    return this.withLockedPayment(paymentId, async (trx, payment) => {
      const newStatus = outcome === 'won' ? 'dispute_won' : 'dispute_lost';

      // 1. Retry: already resolved this same way. "Lost" posts nothing to the
      //    ledger, so the payment's status is the record of what happened.
      if (payment.status === newStatus && payment.dispute_id === disputeId) {
        return payment;
      }

      // 2. Only an open dispute can be resolved. This also rejects a conflict:
      //    already lost, now told won (or the reverse).
      if (payment.status !== 'disputed') {
        throw new Error(
          `payment ${paymentId}: cannot resolve a dispute in status ${payment.status}`,
        );
      }

      // 3. It must be this payment's dispute.
      if (disputeId !== payment.dispute_id) {
        throw new Error(
          `dispute ${disputeId} does not match the payment's dispute ${payment.dispute_id}`,
        );
      }

      // 4. Won: return the funds to the merchant, with trx so it commits with
      //    the status change. Status is disputed, so disputed_amount is set.
      if (outcome === 'won') {
        await this.ledger.post(
          {
            type: 'dispute_won',
            disputeId,
            paymentId: payment.id,
            merchantId: payment.merchant_id,
            amount: payment.disputed_amount as bigint,
          },
          trx,
        );
      }

      // 5. One update for both outcomes.
      return trx
        .updateTable('payments')
        .set({ status: newStatus })
        .where('id', '=', paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
}
