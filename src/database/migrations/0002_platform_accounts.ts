import { Kysely, sql } from 'kysely';

/**
 * The platform's own accounts (design doc section 2). Merchant accounts are
 * created on demand by the ledger service, one per merchant.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    INSERT INTO accounts (code, type) VALUES
      ('card_network_receivable', 'asset'),
      ('platform_cash',           'asset'),
      ('platform_fee_revenue',    'revenue')
  `.execute(db);
}

export async function down(): Promise<void> {
  // Intentionally empty: accounts are referenced by append-only entries, so
  // once anything has posted they can't be removed. 0001's down drops the table.
}
