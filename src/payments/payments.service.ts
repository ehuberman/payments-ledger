import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { DB } from '../database/database.module';
import { Database } from '../database/schema';
import { LedgerService } from '../ledger/ledger.service';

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
  }) {
    const newPayment = await this.db
      .insertInto('payments')
      .values({ merchant_id: merchantId, amount, fee })
      .returningAll()
      .executeTakeFirstOrThrow();
    return newPayment;
  }

  /** The card network approved the charge: post it and move to succeeded. */
  async markSucceeded(paymentId: string) {
    return this.db.transaction().execute(async (trx) => {
      // Lock the row so concurrent changes to this payment wait their turn.
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', paymentId)
        .forUpdate()
        .executeTakeFirst();

      if (payment === undefined) {
        throw new Error(`payment ${paymentId} not found`);
      }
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
  async markFailed(paymentId: string){
    return this.db.transaction().execute(async (trx) => {
      // Lock the row so concurrent changes to this payment wait their turn.
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', paymentId)
        .forUpdate()
        .executeTakeFirst();

      if (payment === undefined) {
        throw new Error(`payment ${paymentId} not found`);
      }
      if (payment.status !== 'processing') {
        throw new Error(
          `payment ${paymentId}: status change ${payment.status} -> failed is not allowed`,
        );
      }

      // Pass trx: the posting and the status change commit or roll back together
      return trx
        .updateTable('payments')
        .set({ status: 'failed' })
        .where('id', '=', paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
}
