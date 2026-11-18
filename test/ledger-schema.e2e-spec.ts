import { randomUUID } from 'crypto';
import { Kysely, sql } from 'kysely';
import { createDb } from '../src/database/create-db';
import { Database } from '../src/database/schema';

/**
 * Proves the ledger invariants (design doc section 4) are enforced by the
 * DATABASE itself, by trying to break each one with direct inserts and SQL.
 *
 * Tests don't clean up; every account code and event key is unique per run.
 */
describe('ledger schema invariants', () => {
  let db: Kysely<Database>;
  let receivable: string;
  let merchant: string;
  let fees: string;

  const uniq = () => randomUUID().slice(0, 8);

  async function createAccount(
    code: string,
    type: 'asset' | 'liability' | 'revenue',
  ): Promise<string> {
    const row = await db
      .insertInto('accounts')
      .values({ code: `${code}:${uniq()}`, type })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** Posts one journal transaction with the given [accountId, cents] entries. */
  function post(entries: Array<[string, bigint]>, eventKey = `test:${uniq()}`) {
    return db.transaction().execute(async (trx) => {
      const tx = await trx
        .insertInto('journal_transactions')
        .values({ event_key: eventKey })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (entries.length > 0) {
        await trx
          .insertInto('entries')
          .values(
            entries.map(([account_id, amount]) => ({
              transaction_id: tx.id,
              account_id,
              amount,
            })),
          )
          .execute();
      }
      return tx.id;
    });
  }

  /** The $100 charge with a $3 fee from design doc section 3. */
  const charge = (): Array<[string, bigint]> => [
    [receivable, 10000n],
    [merchant, -9700n],
    [fees, -300n],
  ];

  async function balanceOf(accountId: string): Promise<bigint> {
    const row = await db
      .selectFrom('account_balances')
      .select('balance')
      .where('account_id', '=', accountId)
      .executeTakeFirstOrThrow();
    return row.balance;
  }

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    receivable = await createAccount('card_network_receivable', 'asset');
    merchant = await createAccount('merchant_balance:acme', 'liability');
    fees = await createAccount('platform_fee_revenue', 'revenue');
  });

  afterAll(async () => {
    await db.destroy();
  });

  it('commits a balanced transaction and derives balances from entries', async () => {
    await post(charge());

    expect(await balanceOf(receivable)).toBe(10000n);
    expect(await balanceOf(merchant)).toBe(-9700n);
    expect(await balanceOf(fees)).toBe(-300n);
  });

  it('rejects an unbalanced transaction at commit, leaving nothing behind', async () => {
    const eventKey = `test:${uniq()}`;
    await expect(
      post(
        [
          [receivable, 10000n],
          [merchant, -9700n],
        ],
        eventKey,
      ),
    ).rejects.toThrow(/unbalanced: entries sum to 300/);

    const leftover = await db
      .selectFrom('journal_transactions')
      .select('id')
      .where('event_key', '=', eventKey)
      .executeTakeFirst();
    expect(leftover).toBeUndefined();
  });

  it('rejects a transaction with no entries', async () => {
    await expect(post([])).rejects.toThrow(/has 0 entries/);
  });

  it('rejects a zero-amount entry', async () => {
    await expect(
      post([
        [receivable, 0n],
        [merchant, 0n],
      ]),
    ).rejects.toThrow(/check constraint/);
  });

  it('rejects posting the same business event twice', async () => {
    const eventKey = `charge:${randomUUID()}:succeeded`;
    await post(charge(), eventKey);

    await expect(post(charge(), eventKey)).rejects.toThrow(
      /duplicate key value violates unique constraint/,
    );
  });

  it('rejects updating or deleting entries, even with raw SQL', async () => {
    const txId = await post(charge());

    await expect(
      sql`UPDATE entries SET amount = amount * 2 WHERE transaction_id = ${txId}`.execute(
        db,
      ),
    ).rejects.toThrow(/entries is append-only: UPDATE is not allowed/);

    await expect(
      sql`DELETE FROM entries WHERE transaction_id = ${txId}`.execute(db),
    ).rejects.toThrow(/entries is append-only: DELETE is not allowed/);

    await expect(
      sql`DELETE FROM journal_transactions WHERE id = ${txId}`.execute(db),
    ).rejects.toThrow(/journal_transactions is append-only/);
  });

  it('rejects non-USD accounts', async () => {
    await expect(
      db
        .insertInto('accounts')
        .values({
          code: `eur:${uniq()}`,
          type: 'asset',
          currency: 'EUR' as 'USD',
        })
        .execute(),
    ).rejects.toThrow(/check constraint/);
  });

  it('keeps the whole ledger summing to zero', async () => {
    const row = await sql<{
      total: string;
    }>`SELECT coalesce(sum(amount), 0)::text AS total FROM entries`.execute(db);
    expect(row.rows[0].total).toBe('0');
  });
});
