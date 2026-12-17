import { Kysely, sql } from 'kysely';

/**
 * Data the dispute-triage agent needs as evidence (design doc section 8): who
 * the customer is, why the dispute was opened, and order/delivery records.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE payments ADD COLUMN customer_id text NOT NULL CHECK (customer_id <> '' AND position(':' IN customer_id) = 0) DEFAULT 'legacy',
    ADD COLUMN dispute_reason text CHECK (dispute_reason IN ('fraudulent', 'product_not_received', 'not_as_described', 'duplicate', 'other'))
  `.execute(db);
  await sql`
    ALTER TABLE payments ALTER COLUMN customer_id DROP DEFAULT
  `.execute(db);

  await sql`
    CREATE TABLE orders (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        payment_id      uuid NOT NULL REFERENCES payments (id),
        carrier         text,
        tracking_number text,
        shipped_at      timestamptz,
        delivered_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`CREATE INDEX orders_payment_id_idx ON orders (payment_id)`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE orders`.execute(db);
  await sql`ALTER TABLE payments DROP COLUMN dispute_reason, DROP COLUMN customer_id`.execute(
    db,
  );
}
