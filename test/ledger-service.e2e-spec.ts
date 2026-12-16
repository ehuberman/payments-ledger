import { randomUUID } from 'crypto';
import { Kysely } from 'kysely';
import { createDb } from '../src/database/create-db';
import { Database } from '../src/database/schema';
import {
  LedgerConflictError,
  LedgerService,
} from '../src/ledger/ledger.service';
import { PlatformAccount } from '../src/ledger/posting-rules';

/**
 * LedgerService against the real test database.
 *
 * Platform accounts are shared and tests don't clean up, so assertions on them
 * compare balances before and after. Merchants are unique per test.
 */
describe('LedgerService', () => {
  let db: Kysely<Database>;
  let ledger: LedgerService;

  const PLATFORM: PlatformAccount[] = [
    'card_network_receivable',
    'platform_cash',
    'platform_fee_revenue',
  ];

  async function platformBalances(): Promise<Record<PlatformAccount, bigint>> {
    const entries = await Promise.all(
      PLATFORM.map(async (a) => [a, await ledger.balance(a)] as const),
    );
    return Object.fromEntries(entries) as Record<PlatformAccount, bigint>;
  }

  async function platformChangeSince(
    before: Record<PlatformAccount, bigint>,
  ): Promise<Record<PlatformAccount, bigint>> {
    const after = await platformBalances();
    return Object.fromEntries(
      PLATFORM.map((a) => [a, after[a] - before[a]]),
    ) as Record<PlatformAccount, bigint>;
  }

  /**
   * Postings about a payment must reference a real one (FK from migration 0003).
   * Inserted directly: these tests exercise the ledger, not payment states.
   */
  async function newPayment(merchantId: string): Promise<string> {
    const row = await db
      .insertInto('payments')
      .values({
        merchant_id: merchantId,
        customer_id: 'cus_test',
        amount: 10000n,
        fee: 300n,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** The $100 charge with a $3 fee from design doc section 3. */
  const charge = (merchantId: string, paymentId: string) => ({
    type: 'charge_succeeded' as const,
    paymentId,
    merchantId,
    amount: 10000n,
    fee: 300n,
  });

  const newMerchant = () => `m_${randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    ledger = new LedgerService(db);
  });

  afterAll(async () => {
    await db.destroy();
  });

  it('charge, settle, payout: merchant ends at zero, we keep the fee', async () => {
    const merchantId = newMerchant();
    const before = await platformBalances();

    await ledger.post(charge(merchantId, await newPayment(merchantId)));
    expect(await ledger.balance({ merchantId })).toBe(-9700n);

    await ledger.post({
      type: 'settlement',
      settlementId: randomUUID(),
      amount: 10000n,
    });
    await ledger.post({
      type: 'payout',
      payoutId: randomUUID(),
      merchantId,
      amount: 9700n,
    });

    expect(await ledger.balance({ merchantId })).toBe(0n);
    expect(await platformChangeSince(before)).toEqual({
      card_network_receivable: 0n,
      platform_cash: 300n,
      platform_fee_revenue: -300n,
    });
  });

  it('full refund leaves the merchant owing the fee', async () => {
    const merchantId = newMerchant();
    const paymentId = await newPayment(merchantId);
    await ledger.post(charge(merchantId, paymentId));
    await ledger.post({
      type: 'refund',
      refundId: randomUUID(),
      paymentId,
      merchantId,
      amount: 10000n,
    });

    expect(await ledger.balance({ merchantId })).toBe(300n);
  });

  it('two partial refunds on one payment both post', async () => {
    const merchantId = newMerchant();
    const paymentId = await newPayment(merchantId);
    await ledger.post(charge(merchantId, paymentId));
    for (const amount of [2500n, 1500n]) {
      const result = await ledger.post({
        type: 'refund',
        refundId: randomUUID(),
        paymentId,
        merchantId,
        amount,
      });
      expect(result.created).toBe(true);
    }

    expect(await ledger.balance({ merchantId })).toBe(-9700n + 4000n);
  });

  it('dispute opened then won restores the merchant balance', async () => {
    const merchantId = newMerchant();
    const paymentId = await newPayment(merchantId);
    const disputeId = randomUUID();
    const dispute = { disputeId, paymentId, merchantId, amount: 10000n };
    await ledger.post(charge(merchantId, paymentId));

    await ledger.post({ type: 'dispute_opened', ...dispute });
    expect(await ledger.balance({ merchantId })).toBe(300n);

    await ledger.post({ type: 'dispute_won', ...dispute });
    expect(await ledger.balance({ merchantId })).toBe(-9700n);
  });

  it('creates a merchant account on first use', async () => {
    const merchantId = newMerchant();
    await ledger.post(charge(merchantId, await newPayment(merchantId)));

    const account = await db
      .selectFrom('accounts')
      .select(['code', 'type', 'merchant_id'])
      .where('merchant_id', '=', merchantId)
      .executeTakeFirstOrThrow();
    expect(account).toEqual({
      code: `merchant_balance:${merchantId}`,
      type: 'liability',
      merchant_id: merchantId,
    });
  });

  it('posting the same event again is a no-op that returns the original', async () => {
    const merchantId = newMerchant();
    const event = charge(merchantId, await newPayment(merchantId));

    const first = await ledger.post(event);
    const second = await ledger.post(event);

    expect(first.created).toBe(true);
    expect(second).toEqual({
      transactionId: first.transactionId,
      created: false,
    });
    expect(await ledger.balance({ merchantId })).toBe(-9700n);
  });

  it('concurrent duplicates post exactly once', async () => {
    const merchantId = newMerchant();
    const event = charge(merchantId, await newPayment(merchantId));

    const results = await Promise.all([
      ledger.post(event),
      ledger.post(event),
      ledger.post(event),
    ]);

    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(await ledger.balance({ merchantId })).toBe(-9700n);
  });

  it('rejects the same event key with different contents', async () => {
    const merchantId = newMerchant();
    const event = charge(merchantId, await newPayment(merchantId));
    await ledger.post(event);

    await expect(ledger.post({ ...event, fee: 500n })).rejects.toThrow(
      LedgerConflictError,
    );
    expect(await ledger.balance({ merchantId })).toBe(-9700n);
  });

  it("posts inside the caller's transaction and rolls back with it", async () => {
    const merchantId = newMerchant();

    await expect(
      db.transaction().execute(async (trx) => {
        await ledger.post(
          charge(merchantId, await newPayment(merchantId)),
          trx,
        );
        throw new Error('caller failed after posting');
      }),
    ).rejects.toThrow('caller failed after posting');

    expect(await ledger.balance({ merchantId })).toBe(0n);
  });
});
