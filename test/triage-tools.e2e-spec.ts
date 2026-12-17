import { randomUUID } from 'crypto';
import { Kysely } from 'kysely';
import { createDb } from '../src/database/create-db';
import { Database } from '../src/database/schema';
import { TriageTools } from '../src/dispute-agent/triage-tools';
import { LedgerService } from '../src/ledger/ledger.service';
import { PaymentsService } from '../src/payments/payments.service';

/**
 * The dispute agent's read-only tools against the real test database.
 * Run just this file with: npm run test:e2e -- triage-tools.e2e
 */
describe('TriageTools', () => {
  let db: Kysely<Database>;
  let payments: PaymentsService;
  let tools: TriageTools;

  /** Unique per test: the test DB isn't wiped, so other tests' rows are present. */
  const newMerchant = () => `m_${randomUUID().slice(0, 8)}`;
  const newCustomer = () => `cus_${randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    payments = new PaymentsService(db, new LedgerService(db));
    tools = new TriageTools(db);
  });

  afterAll(async () => {
    await db.destroy();
  });

  /** A $100 payment ($3 fee) that succeeded. */
  const succeededPayment = async (customerId = newCustomer()) => {
    const payment = await payments.create({
      customerId,
      merchantId: newMerchant(),
      amount: 10000n,
      fee: 300n,
    });
    await payments.markSucceeded(payment.id);
    return payment.id;
  };

  describe('getPayment', () => {
    it('returns the payment, including the dispute', async () => {
      const paymentId = await succeededPayment();
      const disputeId = `d_${randomUUID()}`;
      await payments.openDispute(paymentId, {
        disputeId,
        reason: 'product_not_received',
        amount: 10000n,
      });

      expect(await tools.getPayment(paymentId)).toMatchObject({
        id: paymentId,
        amount: 10000n,
        status: 'disputed',
        dispute_id: disputeId,
        dispute_reason: 'product_not_received',
      });
    });

    it('returns null for an unknown id', async () => {
      expect(await tools.getPayment(randomUUID())).toBeNull();
    });
  });

  describe('getOrders', () => {
    it("returns the payment's orders, oldest first", async () => {
      const paymentId = await succeededPayment();
      await db
        .insertInto('orders')
        .values({
          payment_id: paymentId,
          carrier: 'UPS',
          tracking_number: '1Z1',
        })
        .execute();
      await db
        .insertInto('orders')
        .values({
          payment_id: paymentId,
          carrier: 'USPS',
          tracking_number: '9400',
        })
        .execute();

      const orders = await tools.getOrders(paymentId);

      expect(orders.map((o) => o.carrier)).toEqual(['UPS', 'USPS']);
    });

    it('returns [] when the payment has no orders', async () => {
      const paymentId = await succeededPayment();
      expect(await tools.getOrders(paymentId)).toEqual([]);
    });
  });

  describe('getCustomerHistory', () => {
    it("returns the customer's other payments, newest first, and nobody else's", async () => {
      const customerId = newCustomer();
      const oldest = await succeededPayment(customerId);
      const middle = await succeededPayment(customerId);
      const disputed = await succeededPayment(customerId);
      await succeededPayment(); // a different customer

      const history = await tools.getCustomerHistory(disputed);

      expect(history.map((p) => p.id)).toEqual([middle, oldest]);
    });

    it('returns only the columns the agent needs', async () => {
      const customerId = newCustomer();
      await succeededPayment(customerId);
      const disputed = await succeededPayment(customerId);

      const [row] = await tools.getCustomerHistory(disputed);

      expect(Object.keys(row).sort()).toEqual(
        [
          'amount',
          'created_at',
          'dispute_reason',
          'id',
          'merchant_id',
          'refunded_amount',
          'status',
        ].sort(),
      );
    });

    it('returns [] for an unknown payment', async () => {
      expect(await tools.getCustomerHistory(randomUUID())).toEqual([]);
    });

    it("returns [] for a pre-0004 payment: 'legacy' is not one customer", async () => {
      await succeededPayment('legacy');
      const disputed = await succeededPayment('legacy');

      expect(await tools.getCustomerHistory(disputed)).toEqual([]);
    });
  });

  describe('getLedgerEntries', () => {
    it("returns only this payment's entries, oldest first, and they balance", async () => {
      const paymentId = await succeededPayment();
      await succeededPayment(); // another payment's entries must not appear
      const disputeId = `d_${randomUUID()}`;
      await payments.openDispute(paymentId, {
        disputeId,
        reason: 'fraudulent',
        amount: 10000n,
      });

      const entries = await tools.getLedgerEntries(paymentId);

      const keys = [...new Set(entries.map((e) => e.event_key))];
      expect(keys).toEqual([
        `charge:${paymentId}:succeeded`,
        `dispute:${disputeId}:opened`,
      ]);
      // Double entry: every transaction sums to zero, so the whole list does too.
      expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
      expect(entries[0].account_code).toEqual(expect.any(String));
    });

    it('returns [] for an unknown payment', async () => {
      expect(await tools.getLedgerEntries(randomUUID())).toEqual([]);
    });
  });

  describe('run (what Claude receives)', () => {
    it('returns JSON with cents as strings', async () => {
      const paymentId = await succeededPayment();

      const json = await tools.run('get_payment', { payment_id: paymentId });

      expect(JSON.parse(json)).toMatchObject({
        id: paymentId,
        amount: '10000',
      });
    });

    it('rejects an unknown tool name', async () => {
      await expect(
        tools.run('delete_payment', { payment_id: randomUUID() }),
      ).rejects.toThrow('unknown tool');
    });
  });
});
