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
      merchantId: 'acme',
      amount: 10000n,
      fee: 300n,
    });

    expect(payment).toMatchObject({
      merchant_id: 'acme',
      amount: 10000n,
      fee: 300n,
      status: 'processing',
      refunded_amount: 0n,
    });
  });

  it('markSucceeded: moves processing -> succeeded', async () => {
    const merchantId = newMerchant();
    const payment = await payments.create({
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
});
