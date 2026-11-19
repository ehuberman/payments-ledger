/**
 * Posting rules (design doc section 3) as pure functions: business event in,
 * balanced entries out. No database access, so every rule is unit-testable.
 *
 * Amounts are integer cents as bigint. + = debit, - = credit.
 */

export type PlatformAccount =
  'card_network_receivable' | 'platform_cash' | 'platform_fee_revenue';

/** Either a fixed platform account, or the balance account of one merchant. */
export type AccountRef = PlatformAccount | { merchantId: string };

export type LedgerEvent =
  | {
      type: 'charge_succeeded';
      paymentId: string;
      merchantId: string;
      amount: bigint;
      fee: bigint;
    }
  | { type: 'settlement'; settlementId: string; amount: bigint }
  | { type: 'payout'; payoutId: string; merchantId: string; amount: bigint }
  | {
      type: 'refund';
      refundId: string;
      paymentId: string;
      merchantId: string;
      amount: bigint;
    }
  | {
      type: 'dispute_opened' | 'dispute_won';
      disputeId: string;
      paymentId: string;
      merchantId: string;
      amount: bigint;
    };
// "Dispute lost" is deliberately absent: it posts nothing (section 3).

export interface Posting {
  /** Unique per business event; the DB rejects a second posting with the same key. */
  eventKey: string;
  paymentId: string | null;
  description: string;
  lines: Array<{ account: AccountRef; amount: bigint }>;
}

export class InvalidLedgerEventError extends Error {}

export function merchantAccountCode(merchantId: string): string {
  return `merchant_balance:${merchantId}`;
}

export function accountCode(ref: AccountRef): string {
  return typeof ref === 'string' ? ref : merchantAccountCode(ref.merchantId);
}

function requirePositive(name: string, value: bigint): void {
  if (value <= 0n) {
    throw new InvalidLedgerEventError(`${name} must be positive, got ${value}`);
  }
}

function requireId(name: string, value: string): void {
  if (!value || value.includes(':')) {
    // ':' separates parts of event keys and account codes, so it can't appear in ids.
    throw new InvalidLedgerEventError(`${name} must be non-empty with no ':'`);
  }
}

export function postingFor(event: LedgerEvent): Posting {
  requirePositive('amount', event.amount);
  if ('merchantId' in event) requireId('merchantId', event.merchantId);

  switch (event.type) {
    case 'charge_succeeded': {
      requireId('paymentId', event.paymentId);
      if (event.fee < 0n || event.fee >= event.amount) {
        throw new InvalidLedgerEventError(
          `fee must be >= 0 and less than amount, got fee ${event.fee} on ${event.amount}`,
        );
      }
      const merchant = { merchantId: event.merchantId };
      return {
        eventKey: `charge:${event.paymentId}:succeeded`,
        paymentId: event.paymentId,
        description: 'Charge succeeded',
        lines: [
          { account: 'card_network_receivable', amount: event.amount },
          { account: merchant, amount: -(event.amount - event.fee) },
          // A zero fee posts no line: the DB rejects zero-amount entries.
          ...(event.fee > 0n
            ? [{ account: 'platform_fee_revenue' as const, amount: -event.fee }]
            : []),
        ],
      };
    }

    case 'settlement':
      requireId('settlementId', event.settlementId);
      return {
        eventKey: `settlement:${event.settlementId}`,
        paymentId: null,
        description: 'Card network settlement',
        lines: [
          { account: 'platform_cash', amount: event.amount },
          { account: 'card_network_receivable', amount: -event.amount },
        ],
      };

    case 'payout':
      requireId('payoutId', event.payoutId);
      return {
        eventKey: `payout:${event.payoutId}`,
        paymentId: null,
        description: 'Payout to merchant',
        lines: [
          { account: { merchantId: event.merchantId }, amount: event.amount },
          { account: 'platform_cash', amount: -event.amount },
        ],
      };

    case 'refund':
      requireId('refundId', event.refundId);
      requireId('paymentId', event.paymentId);
      // The fee is not returned: the merchant bears the full refund amount.
      return {
        eventKey: `refund:${event.refundId}`,
        paymentId: event.paymentId,
        description: 'Refund',
        lines: [
          { account: { merchantId: event.merchantId }, amount: event.amount },
          { account: 'card_network_receivable', amount: -event.amount },
        ],
      };

    case 'dispute_opened':
    case 'dispute_won': {
      requireId('disputeId', event.disputeId);
      requireId('paymentId', event.paymentId);
      // Opened pulls the funds from the merchant; won is the exact reverse.
      const sign = event.type === 'dispute_opened' ? 1n : -1n;
      return {
        eventKey: `dispute:${event.disputeId}:${event.type === 'dispute_opened' ? 'opened' : 'won'}`,
        paymentId: event.paymentId,
        description:
          event.type === 'dispute_opened' ? 'Dispute opened' : 'Dispute won',
        lines: [
          {
            account: { merchantId: event.merchantId },
            amount: sign * event.amount,
          },
          {
            account: 'card_network_receivable',
            amount: -sign * event.amount,
          },
        ],
      };
    }
  }
}
