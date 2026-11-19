import { Inject, Injectable } from '@nestjs/common';
import { Kysely, Transaction } from 'kysely';
import { DB } from '../database/database.module';
import { Database } from '../database/schema';
import {
  AccountRef,
  LedgerEvent,
  Posting,
  accountCode,
  postingFor,
} from './posting-rules';

export interface PostResult {
  transactionId: string;
  /** false when this event had already been posted (a retry or duplicate). */
  created: boolean;
}

/**
 * The same event key arrived with different contents. That's a bug upstream
 * (or two events sharing an id), never a retry, so it must not be swallowed.
 */
export class LedgerConflictError extends Error {}

@Injectable()
export class LedgerService {
  constructor(@Inject(DB) private readonly db: Kysely<Database>) {}

  /**
   * Posts one business event to the ledger. Idempotent: posting the same event
   * again returns the original transaction with `created: false`.
   *
   * Pass `trx` to post inside the caller's DB transaction (e.g. a refund that
   * holds a lock on the payment row); otherwise this opens its own.
   */
  async post(
    event: LedgerEvent,
    trx?: Transaction<Database>,
  ): Promise<PostResult> {
    const posting = postingFor(event);
    return trx
      ? this.write(trx, posting)
      : this.db.transaction().execute((t) => this.write(t, posting));
  }

  /** Current balance in cents, derived from entries. 0 for an unknown account. */
  async balance(account: AccountRef): Promise<bigint> {
    const row = await this.db
      .selectFrom('account_balances')
      .select('balance')
      .where('code', '=', accountCode(account))
      .executeTakeFirst();
    return row?.balance ?? 0n;
  }

  private async write(
    trx: Transaction<Database>,
    posting: Posting,
  ): Promise<PostResult> {
    // ON CONFLICT DO NOTHING rather than catching the unique violation: an
    // error would abort the caller's whole Postgres transaction.
    const inserted = await trx
      .insertInto('journal_transactions')
      .values({
        event_key: posting.eventKey,
        payment_id: posting.paymentId,
        description: posting.description,
      })
      .onConflict((oc) => oc.column('event_key').doNothing())
      .returning('id')
      .executeTakeFirst();

    if (!inserted) {
      return {
        transactionId: await this.assertSameAsExisting(trx, posting),
        created: false,
      };
    }

    const accountIds = await this.resolveAccounts(trx, posting);
    await trx
      .insertInto('entries')
      .values(
        posting.lines.map((line) => ({
          transaction_id: inserted.id,
          account_id: accountIds.get(accountCode(line.account))!,
          amount: line.amount,
        })),
      )
      .execute();

    return { transactionId: inserted.id, created: true };
  }

  /** Maps each account code in the posting to its id, creating merchant accounts on first use. */
  private async resolveAccounts(
    trx: Transaction<Database>,
    posting: Posting,
  ): Promise<Map<string, string>> {
    const merchantIds = [
      ...new Set(
        posting.lines.flatMap(({ account }) =>
          typeof account === 'string' ? [] : [account.merchantId],
        ),
      ),
    ];
    if (merchantIds.length > 0) {
      await trx
        .insertInto('accounts')
        .values(
          merchantIds.map((merchantId) => ({
            code: accountCode({ merchantId }),
            type: 'liability' as const,
            merchant_id: merchantId,
          })),
        )
        .onConflict((oc) => oc.column('code').doNothing())
        .execute();
    }

    const codes = [
      ...new Set(posting.lines.map((l) => accountCode(l.account))),
    ];
    const rows = await trx
      .selectFrom('accounts')
      .select(['id', 'code'])
      .where('code', 'in', codes)
      .execute();
    const ids = new Map(rows.map((r) => [r.code, r.id]));

    const missing = codes.filter((c) => !ids.has(c));
    if (missing.length > 0) {
      // Only platform accounts can be missing; they're seeded by migration 0002.
      throw new Error(`ledger accounts not found: ${missing.join(', ')}`);
    }
    return ids;
  }

  private async assertSameAsExisting(
    trx: Transaction<Database>,
    posting: Posting,
  ): Promise<string> {
    const existing = await trx
      .selectFrom('journal_transactions as t')
      .innerJoin('entries as e', 'e.transaction_id', 't.id')
      .innerJoin('accounts as a', 'a.id', 'e.account_id')
      .select(['t.id', 't.payment_id', 'a.code', 'e.amount'])
      .where('t.event_key', '=', posting.eventKey)
      .execute();

    const fingerprint = (lines: Array<{ code: string; amount: bigint }>) =>
      lines
        .map((l) => `${l.code}=${l.amount}`)
        .sort()
        .join(',');
    const expected = fingerprint(
      posting.lines.map((l) => ({
        code: accountCode(l.account),
        amount: l.amount,
      })),
    );

    if (
      existing.length === 0 ||
      existing[0].payment_id !== posting.paymentId ||
      fingerprint(existing) !== expected
    ) {
      throw new LedgerConflictError(
        `event ${posting.eventKey} was already posted with different contents`,
      );
    }
    return existing[0].id;
  }
}
