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
  await sql`
    CREATE FUNCTION payments_guard() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      -- A new payment must start at the beginning of the state machine, with
      -- nothing refunded or disputed yet. (There is no OLD row on INSERT.)
      IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'processing'
           OR NEW.refunded_amount <> 0
           OR NEW.dispute_id IS NOT NULL
           OR NEW.disputed_amount IS NOT NULL THEN
          RAISE EXCEPTION 'a new payment must start in processing with nothing refunded or disputed (got status %)', NEW.status
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END IF;

      -- UPDATE only from here: section 6 state machine, checking the move OLD.status -> NEW.status.
      -- Updates that keep the status (e.g. a further partial refund) skip the check.
      IF NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN (
        ('processing',         'succeeded'),
        ('processing',         'failed'),
        ('succeeded',          'refunded'),
        ('succeeded',          'partially_refunded'),
        ('succeeded',          'disputed'),
        ('partially_refunded', 'refunded'),
        ('partially_refunded', 'disputed'),
        ('disputed',           'dispute_won'),
        ('disputed',           'dispute_lost')
      ) THEN
        RAISE EXCEPTION 'payment %: status change % -> % is not allowed', OLD.id, OLD.status, NEW.status
          USING ERRCODE = 'check_violation';
      END IF;

      -- Change the row being saved; an UPDATE here would re-fire this trigger.
      NEW.updated_at := now();
      RETURN NEW;
    END
    $$
  `.execute(db);

  await sql`
    CREATE TRIGGER payment_guard_trigger
    BEFORE INSERT OR UPDATE ON payments
    FOR EACH ROW EXECUTE FUNCTION payments_guard()
  `.execute(db);

  await sql`
    ALTER TABLE journal_transactions 
    ADD CONSTRAINT journal_transactions_payment_id_fkey FOREIGN KEY(payment_id)
    REFERENCES payments(id)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_payment_id_fkey`.execute(
    db,
  );
  await sql`DROP TABLE payments`.execute(db);
  await sql`DROP FUNCTION payments_guard()`.execute(db);
}
