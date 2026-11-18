import { Kysely, sql } from 'kysely';

/**
 * Double-entry ledger (design doc sections 2–4).
 *
 * The rules that protect money live here, in the database, so that no app bug,
 * new code path, or manual SQL can break them:
 *   - every journal transaction has >= 2 entries that sum to zero (checked at COMMIT)
 *   - journal transactions and entries are append-only
 *   - amounts are non-zero integer cents; v1 is USD only
 *   - each business event posts at most once (UNIQUE event_key)
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE accounts (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code        text NOT NULL UNIQUE,  -- e.g. 'platform_fee_revenue', 'merchant_balance:acme'
      type        text NOT NULL CHECK (type IN ('asset', 'liability', 'revenue')),
      merchant_id text,                  -- set for per-merchant accounts
      currency    text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
      created_at  timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`
    CREATE TABLE journal_transactions (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_key   text NOT NULL UNIQUE,  -- one per business event, e.g. 'charge:pay_123:succeeded'
      payment_id  uuid,                  -- null for e.g. settlement; FK added with the payments table
      description text,
      created_at  timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`
    CREATE TABLE entries (
      id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      transaction_id uuid   NOT NULL REFERENCES journal_transactions (id),
      account_id     uuid   NOT NULL REFERENCES accounts (id),
      amount         bigint NOT NULL CHECK (amount <> 0),  -- cents; + debit, - credit
      created_at     timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`CREATE INDEX entries_transaction_id_idx ON entries (transaction_id)`.execute(
    db,
  );
  await sql`CREATE INDEX entries_account_id_idx ON entries (account_id)`.execute(
    db,
  );

  // Balanced-transaction check. DEFERRABLE INITIALLY DEFERRED means it runs at
  // COMMIT, not after each row: entries are inserted one at a time, so halfway
  // through a transaction the sum isn't zero yet.
  await sql`
    CREATE FUNCTION ledger_check_balanced() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE
      tx_id       uuid;
      entry_count integer;
      total       numeric;
    BEGIN
      -- IF/ELSE, not CASE: a CASE expression would resolve NEW.transaction_id
      -- even when fired on journal_transactions, which has no such column.
      IF TG_TABLE_NAME = 'entries' THEN
        tx_id := NEW.transaction_id;
      ELSE
        tx_id := NEW.id;
      END IF;

      SELECT count(*), coalesce(sum(amount), 0)
        INTO entry_count, total
        FROM entries
       WHERE transaction_id = tx_id;

      IF entry_count < 2 THEN
        RAISE EXCEPTION 'journal transaction % has % entries; at least 2 are required', tx_id, entry_count
          USING ERRCODE = 'check_violation';
      END IF;
      IF total <> 0 THEN
        RAISE EXCEPTION 'journal transaction % is unbalanced: entries sum to %', tx_id, total
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NULL;
    END
    $$
  `.execute(db);

  // On entries: catches unbalanced sums. On journal_transactions: catches a
  // transaction committed with no entries at all.
  for (const table of ['entries', 'journal_transactions']) {
    await sql`
      CREATE CONSTRAINT TRIGGER ${sql.raw(`${table}_balanced`)}
      AFTER INSERT ON ${sql.table(table)}
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced()
    `.execute(db);
  }

  // Append-only: mistakes are fixed with a reversing transaction, never an edit.
  // (TRUNCATE is not covered by row triggers; in production the app's DB role
  // would not be granted TRUNCATE on these tables.)
  await sql`
    CREATE FUNCTION ledger_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION '% is append-only: % is not allowed; post a reversing transaction instead',
        TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
    END
    $$
  `.execute(db);

  for (const table of ['entries', 'journal_transactions']) {
    await sql`
      CREATE TRIGGER ${sql.raw(`${table}_append_only`)}
      BEFORE UPDATE OR DELETE ON ${sql.table(table)}
      FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation()
    `.execute(db);
  }

  // Balances are always derived from entries, never stored separately.
  await sql`
    CREATE VIEW account_balances AS
    SELECT a.id AS account_id,
           a.code,
           coalesce(sum(e.amount), 0)::bigint AS balance
      FROM accounts a
      LEFT JOIN entries e ON e.account_id = a.id
     GROUP BY a.id, a.code
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP VIEW account_balances`.execute(db);
  await sql`DROP TABLE entries`.execute(db);
  await sql`DROP TABLE journal_transactions`.execute(db);
  await sql`DROP TABLE accounts`.execute(db);
  await sql`DROP FUNCTION ledger_reject_mutation()`.execute(db);
  await sql`DROP FUNCTION ledger_check_balanced()`.execute(db);
}
