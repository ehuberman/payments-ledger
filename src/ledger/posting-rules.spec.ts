import {
  InvalidLedgerEventError,
  LedgerEvent,
  Posting,
  accountCode,
  postingFor,
} from './posting-rules';

/** Posting lines as { code: amount } for readable assertions. */
function linesOf(posting: Posting): Record<string, bigint> {
  return Object.fromEntries(
    posting.lines.map((l) => [accountCode(l.account), l.amount]),
  );
}

const sum = (posting: Posting) =>
  posting.lines.reduce((total, l) => total + l.amount, 0n);

describe('postingFor (design doc section 3, $100 charge with a $3 fee)', () => {
  const ids = { paymentId: 'pay_1', merchantId: 'acme' };

  it('charge succeeded', () => {
    const p = postingFor({
      type: 'charge_succeeded',
      ...ids,
      amount: 10000n,
      fee: 300n,
    });
    expect(p.eventKey).toBe('charge:pay_1:succeeded');
    expect(p.paymentId).toBe('pay_1');
    expect(linesOf(p)).toEqual({
      card_network_receivable: 10000n,
      'merchant_balance:acme': -9700n,
      platform_fee_revenue: -300n,
    });
  });

  it('charge with no fee posts no fee line', () => {
    const p = postingFor({
      type: 'charge_succeeded',
      ...ids,
      amount: 10000n,
      fee: 0n,
    });
    expect(linesOf(p)).toEqual({
      card_network_receivable: 10000n,
      'merchant_balance:acme': -10000n,
    });
  });

  it('settlement', () => {
    const p = postingFor({
      type: 'settlement',
      settlementId: 'set_1',
      amount: 10000n,
    });
    expect(p.eventKey).toBe('settlement:set_1');
    expect(p.paymentId).toBeNull();
    expect(linesOf(p)).toEqual({
      platform_cash: 10000n,
      card_network_receivable: -10000n,
    });
  });

  it('payout', () => {
    const p = postingFor({
      type: 'payout',
      payoutId: 'po_1',
      merchantId: 'acme',
      amount: 9700n,
    });
    expect(p.eventKey).toBe('payout:po_1');
    expect(linesOf(p)).toEqual({
      'merchant_balance:acme': 9700n,
      platform_cash: -9700n,
    });
  });

  it('refund (fee not returned)', () => {
    const p = postingFor({
      type: 'refund',
      refundId: 'ref_1',
      ...ids,
      amount: 10000n,
    });
    expect(p.eventKey).toBe('refund:ref_1');
    expect(linesOf(p)).toEqual({
      'merchant_balance:acme': 10000n,
      card_network_receivable: -10000n,
    });
  });

  it('dispute opened, and won as its exact reverse', () => {
    const base = { disputeId: 'dp_1', ...ids, amount: 10000n };
    const opened = postingFor({ type: 'dispute_opened', ...base });
    const won = postingFor({ type: 'dispute_won', ...base });

    expect(opened.eventKey).toBe('dispute:dp_1:opened');
    expect(won.eventKey).toBe('dispute:dp_1:won');
    expect(linesOf(opened)).toEqual({
      'merchant_balance:acme': 10000n,
      card_network_receivable: -10000n,
    });
    expect(linesOf(won)).toEqual({
      'merchant_balance:acme': -10000n,
      card_network_receivable: 10000n,
    });
  });

  it.each<LedgerEvent>([
    { type: 'charge_succeeded', ...ids, amount: 12345n, fee: 371n },
    { type: 'settlement', settlementId: 's', amount: 1n },
    { type: 'payout', payoutId: 'p', merchantId: 'm', amount: 5n },
    { type: 'refund', refundId: 'r', ...ids, amount: 50n },
    { type: 'dispute_opened', disputeId: 'd', ...ids, amount: 9n },
    { type: 'dispute_won', disputeId: 'd', ...ids, amount: 9n },
  ])('$type balances to zero with no zero lines', (event) => {
    const p = postingFor(event);
    expect(sum(p)).toBe(0n);
    expect(p.lines.length).toBeGreaterThanOrEqual(2);
    expect(p.lines.every((l) => l.amount !== 0n)).toBe(true);
  });

  it.each<[string, LedgerEvent]>([
    ['zero amount', { type: 'settlement', settlementId: 's', amount: 0n }],
    ['negative amount', { type: 'settlement', settlementId: 's', amount: -1n }],
    [
      'negative fee',
      { type: 'charge_succeeded', ...ids, amount: 100n, fee: -1n },
    ],
    [
      'fee equal to amount',
      { type: 'charge_succeeded', ...ids, amount: 100n, fee: 100n },
    ],
    ['empty id', { type: 'settlement', settlementId: '', amount: 1n }],
    [
      "':' in an id",
      { type: 'payout', payoutId: 'p', merchantId: 'a:b', amount: 1n },
    ],
  ])('rejects %s', (_name, event) => {
    expect(() => postingFor(event)).toThrow(InvalidLedgerEventError);
  });
});
