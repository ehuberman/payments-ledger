import { Inject, Injectable } from '@nestjs/common';
import { Kysely, Selectable, Transaction } from 'kysely';
import { DB } from '../database/database.module';
import { Database, PaymentsTable } from '../database/schema';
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
    amount,
    fee,
  }: {
    merchantId: string;
    amount: bigint;
    fee: bigint;
  }): Promise<Payment> {
    const newPayment = await this.db
      .insertInto('payments')
      .values({ merchant_id: merchantId, amount, fee })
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
}
