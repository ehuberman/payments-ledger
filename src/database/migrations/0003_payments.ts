import { Kysely, sql } from 'kysely';

/**
 * Payments (design doc section 6): one row per charge attempt, tracking its
 * status and how much of it has been refunded or disputed.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE payments (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      -- ':' separates parts of ledger account codes ('merchant_balance:<id>').
      merchant_id     text NOT NULL CHECK (merchant_id <> '' AND position(':' IN merchant_id) = 0),
      amount          bigint NOT NULL CHECK (amount > 0),                -- cents
      fee             bigint NOT NULL CHECK (fee >= 0 AND fee < amount), -- cents; 0 = no fee
      currency        text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
      status          text NOT NULL DEFAULT 'processing' CHECK (status IN (
                        'processing', 'succeeded', 'failed', 'refunded', 'partially_refunded',
                        'disputed', 'dispute_won', 'dispute_lost')),
      refunded_amount bigint NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0 AND refunded_amount <= amount),
      dispute_id      text,                                  -- null until a dispute opens
      disputed_amount bigint CHECK (disputed_amount > 0),    -- null until a dispute opens
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE payments`.execute(db);
}
