import { ColumnType, Generated } from 'kysely';

/**
 * Kysely table typings. One interface per table, added alongside each migration.
 *
 * Kept hand-written on purpose: the migration SQL is the source of truth, and
 * this file is the typed view of it that application code compiles against.
 */

/** Set by the database on insert; never written by the app. */
type ReadOnly<T> = ColumnType<T, never, never>;
/** Written once on insert, never updated (append-only tables). */
type InsertOnly<T> = ColumnType<T, T, never>;

export interface AccountsTable {
  id: Generated<string>;
  code: string;
  type: 'asset' | 'liability' | 'revenue';
  merchant_id: string | null;
  currency: Generated<'USD'>;
  created_at: ReadOnly<Date>;
}

export interface JournalTransactionsTable {
  id: Generated<string>;
  event_key: InsertOnly<string>;
  payment_id: InsertOnly<string | null>;
  description: InsertOnly<string | null>;
  created_at: ReadOnly<Date>;
}

export interface EntriesTable {
  id: ReadOnly<bigint>;
  transaction_id: InsertOnly<string>;
  account_id: InsertOnly<string>;
  /** Cents. + debit, - credit. */
  amount: InsertOnly<bigint>;
  created_at: ReadOnly<Date>;
}

export interface AccountBalancesView {
  account_id: ReadOnly<string>;
  code: ReadOnly<string>;
  balance: ReadOnly<bigint>;
}

export interface Database {
  accounts: AccountsTable;
  journal_transactions: JournalTransactionsTable;
  entries: EntriesTable;
  account_balances: AccountBalancesView;
}
