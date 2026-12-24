import Anthropic from '@anthropic-ai/sdk';
import { Inject, Injectable } from '@nestjs/common';
import { Kysely, Selectable } from 'kysely';
import { DB } from '../database/database.module';
import { Database, OrdersTable } from '../database/schema';
import { Payment } from '../payments/payments.service';

/**
 * Read-only tools for the dispute-triage agent (design doc section 8).
 *
 * Claude only ever sees the definitions below (name, description, input
 * schema) and the JSON each tool returns. It never sees SQL or this code.
 * Every method only reads: nothing here may insert, update or delete.
 */

/** One leg of one ledger transaction for a payment. */
export interface LedgerEntryRow {
  /** The entry's own id (entries.id), so the agent can cite it as evidence. */
  id: bigint;
  /** Which business event this was, e.g. 'charge:<id>:succeeded'. */
  event_key: string;
  /** The account the money moved in or out of, e.g. 'merchant_balance:acme'. */
  account_code: string;
  /** Signed cents: positive = debit, negative = credit. */
  amount: bigint;
  created_at: Date;
}

/** One of the customer's other payments, trimmed to what matters for triage. */
export type CustomerPaymentRow = Pick<
  Payment,
  | 'id'
  | 'merchant_id'
  | 'amount'
  | 'refunded_amount'
  | 'status'
  | 'dispute_reason'
  | 'created_at'
>;

export type OrderRow = Selectable<OrdersTable>;

/**
 * What Claude is told about each tool. `strict: true` makes the API guarantee
 * the input matches the schema (which requires `additionalProperties: false`).
 */
export const TRIAGE_TOOL_DEFINITIONS: Anthropic.Tool[] = [
  {
    name: 'get_payment',
    description:
      'Get one payment by id: merchant, customer, amount and fee in cents, status, ' +
      'refunded amount, and the open or resolved dispute (id, amount, reason). ' +
      'Returns null if no payment has that id.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        payment_id: { type: 'string', description: 'The payment uuid.' },
      },
      required: ['payment_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_ledger_entries',
    description:
      'Get every ledger entry posted for a payment, oldest first: the entry id, the ' +
      'event key (charge, refund, dispute), the account, and the signed amount in cents. ' +
      'This is the money history of the payment.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        payment_id: { type: 'string', description: 'The payment uuid.' },
      },
      required: ['payment_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_customer_history',
    description:
      "Get the customer's other payments (not this one), newest first: amount, " +
      'refunded amount, status and any dispute reason. Use it to spot a customer ' +
      'who disputes often, or one with a long clean history.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        payment_id: {
          type: 'string',
          description: 'The disputed payment uuid. Its customer is looked up.',
        },
      },
      required: ['payment_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_orders',
    description:
      'Get the order and delivery records for a payment: carrier, tracking number, ' +
      'shipped and delivered times. An empty list means no order record exists.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        payment_id: { type: 'string', description: 'The payment uuid.' },
      },
      required: ['payment_id'],
      additionalProperties: false,
    },
  },
];

@Injectable()
export class TriageTools {
  constructor(@Inject(DB) private readonly db: Kysely<Database>) {}

  // ---- Your part: the four queries. Each one only reads. ----

  /** One payment by id, or null if none. */
  async getPayment(paymentId: string): Promise<Payment | null> {
    const payment =
      (await this.db
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', paymentId)
        .executeTakeFirst()) ?? null;
    return payment;
  }

  /**
   * Every entry for the payment, oldest first.
   * Tables: journal_transactions (has payment_id, event_key)
   *         -> entries (transaction_id, account_id, amount)
   *         -> accounts (id, code)
   */
  async getLedgerEntries(paymentId: string): Promise<LedgerEntryRow[]> {
    const entries = await this.db
      .selectFrom('journal_transactions')
      .innerJoin('entries', 'entries.transaction_id', 'journal_transactions.id')
      .innerJoin('accounts', 'entries.account_id', 'accounts.id')
      .select([
        'journal_transactions.event_key as event_key',
        'accounts.code as account_code',
        'entries.amount as amount',
        'entries.created_at as created_at',
        'entries.id',
      ])
      .where('journal_transactions.payment_id', '=', paymentId)
      .orderBy('created_at', 'asc')
      .orderBy('entries.id')
      .execute();

    return entries;
  }

  /** The same customer's other payments, newest first. */
  async getCustomerHistory(paymentId: string): Promise<CustomerPaymentRow[]> {
    const payment = await this.db
      .selectFrom('payments')
      .select('customer_id')
      .where('id', '=', paymentId)
      .executeTakeFirst();

    if (!payment || payment.customer_id === 'legacy') {
      return [];
    }
    return await this.db
      .selectFrom('payments')
      .select([
        'id',
        'merchant_id',
        'amount',
        'refunded_amount',
        'status',
        'dispute_reason',
        'created_at',
      ])
      .where('customer_id', '=', payment.customer_id)
      .where('id', '!=', paymentId)
      .orderBy('created_at', 'desc')
      .execute();
  }

  /** Order and delivery records for the payment. */
  async getOrders(paymentId: string): Promise<OrderRow[]> {
    const orders = await this.db
      .selectFrom('orders')
      .selectAll()
      .where('payment_id', '=', paymentId)
      .orderBy('created_at')
      .execute();
    return orders;
  }

  // ---- Boilerplate: route a tool call from Claude to the right method. ----

  /**
   * Runs the tool Claude asked for and returns its result as a JSON string.
   * bigint has no JSON form, so cents are sent as strings ("10000").
   */
  async run(name: string, input: { payment_id: string }): Promise<string> {
    const result = await this.dispatch(name, input.payment_id);
    return JSON.stringify(result, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
  }

  private dispatch(name: string, paymentId: string): Promise<unknown> {
    switch (name) {
      case 'get_payment':
        return this.getPayment(paymentId);
      case 'get_ledger_entries':
        return this.getLedgerEntries(paymentId);
      case 'get_customer_history':
        return this.getCustomerHistory(paymentId);
      case 'get_orders':
        return this.getOrders(paymentId);
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  }
}
