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
  payments: PaymentsTable;
  orders: OrdersTable;
}

/** Why the customer disputed the charge (the network's reason code). */
export type DisputeReason =
  | 'fraudulent'
  | 'product_not_received'
  | 'not_as_described'
  | 'duplicate'
  | 'other';

export type PaymentStatus =
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'refunded'
  | 'partially_refunded'
  | 'disputed'
  | 'dispute_won'
  | 'dispute_lost';

export interface PaymentsTable {
  id: Generated<string>;
  /** What was charged never changes. */
  merchant_id: InsertOnly<string>;
  /** Who paid. Required on insert (no DB default); rows from before 0004 hold 'legacy'. */
  customer_id: InsertOnly<string>;
  /** Cents. */
  amount: InsertOnly<bigint>;
  /** Cents; our platform fee. */
  fee: InsertOnly<bigint>;
  currency: ReadOnly<'USD'>;
  /** Starts at the DB default ('processing'); changes only along section 6. */
  status: ColumnType<PaymentStatus, never, PaymentStatus>;
  /** Cents. Starts at the DB default (0); grows with each refund. */
  refunded_amount: ColumnType<bigint, never, bigint>;
  /** Null until a dispute opens; set by an update, never on insert. */
  dispute_id: ColumnType<string | null, never, string>;
  /** Cents. Null until a dispute opens. */
  disputed_amount: ColumnType<bigint | null, never, bigint>;
  /** Null until a dispute opens. */
  dispute_reason: ColumnType<DisputeReason | null, never, DisputeReason>;
  created_at: ReadOnly<Date>;
  /** To be set by the DB on every update (state machine trigger, next step). */
  updated_at: ReadOnly<Date>;
}

/** The merchant's order and delivery records (fake data source for the dispute agent). */
export interface OrdersTable {
  id: Generated<string>;
  payment_id: string;
  carrier: string | null;
  tracking_number: string | null;
  /** Null = not shipped yet. */
  shipped_at: Date | null;
  /** Null = not delivered yet. */
  delivered_at: Date | null;
  created_at: ReadOnly<Date>;
}
