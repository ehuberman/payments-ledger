# payments-ledger

A payments backend with a double-entry ledger, an idempotent charge API, retry-safe webhooks via a transactional outbox, and an AI dispute-triage agent that assembles evidence for human review.

> 🚧 Work in progress. The design doc below is written before the code it describes.

## Stack

TypeScript · NestJS 11 · PostgreSQL · Kysely (typed SQL query builder) · Jest

## Running locally

Requires Node 22 (`nvm use`) and PostgreSQL 14+.

```bash
cp .env.example .env          # then edit the connection strings
createdb payments_ledger_dev
createdb payments_ledger_test
npm install
npm run migrate               # apply migrations to the dev DB
npm run start:dev             # http://localhost:3000/health
npm run test:e2e              # runs against the test DB (migrated automatically)
```

---

# Design doc

## 1. Goals and non-goals

- For every movement of money to be recorded in a double-entry ledger. This will give the user a clearer view of each movement of money

- POST /charges accepts an Idempotency key header, stores the request hash and response and replays the result on retry

- Payment state machine (ie. processing -> succeeded/failed/refunded/disputed) with illegal transitions rejected at DB level and not only in app code

- Add a worker that delivers events with exponential backoff, signed payloads (HMAC), and a dead-letter queue. This is how the user will know if something happened (ie. "charge succeeded" or "dispute opened")

- Failure Injection: A fake "card network" that randomly times out or double-responds. There should be tests to prove that no money is created or lost. This is useful in the event that there is an invalid card being used.

## 2. Account model

| Account | What it represents |
|---|---|
| `card_network_receivable` | Money the card network owes us |
| `merchant_balance:<merchant>` | Money we owe each merchant |
| `platform_fee_revenue` | Fees we've earned |
| `platform_cash` | Our bank account |

- There is no customer account because we are not able to see his/her balance, only their bank has that info



## 3. Posting rules

Convention: every entry has a signed amount in cents. **+ = debit, − = credit.**
Every journal transaction must sum to zero.
A negative `merchant_balance` means we owe the merchant; a positive one means the merchant owes us.

Example: a $100.00 charge with a $3.00 platform fee.

### Charge succeeds
| Account | Amount |
|---|---:|
| card_network_receivable | +100.00 |
| merchant_balance:acme | −97.00 |
| platform_fee_revenue | −3.00 |

The network owes us $100. $97 of it belongs to the merchant and $3 is our fee.

### Network settles (pays us)
| Account | Amount |
|---|---:|
| platform_cash | +100.00 |
| card_network_receivable | −100.00 |

### Payout to merchant
| Account | Amount |
|---|---:|
| merchant_balance:acme | +97.00 |
| platform_cash | −97.00 |

### Full refund
| Account | Amount |
|---|---:|
| merchant_balance:acme | +100.00 |
| card_network_receivable | −100.00 |

The fee is **not** returned (same as Stripe), so the merchant bears the $3.
After charge + refund, the merchant's balance is +3.00: they owe us the fee.

### Dispute opened
| Account | Amount |
|---|---:|
| merchant_balance:acme | +100.00 |
| card_network_receivable | −100.00 |

The network pulls the funds back immediately, so we take them from the merchant's balance right away.
The dispute's state (`disputed`) shows the outcome is pending.

### Dispute won
| Account | Amount |
|---|---:|
| card_network_receivable | +100.00 |
| merchant_balance:acme | −100.00 |

This is the exact reverse of "dispute opened". The merchant gets the money back.

### Dispute lost
No ledger entry. The money already left when the dispute opened. Only the payment's state changes.

### Rules that apply to all of the above
- Entries are never edited or deleted. A mistake is fixed by posting a reversing transaction.
- Partial refunds use the same rule with a smaller amount.
- A merchant balance may go positive (the merchant owes us). We do not block refunds or disputes because of it.


## 4. Invariants

Rule of thumb: if breaking a rule would create or lose money, the database enforces it,
so that no app bug, new code path, or manual SQL can break it.

| Invariant | Enforced by | How |
|---|---|---|
| Every journal transaction's entries sum to zero | DB | Deferred constraint trigger, checked at COMMIT |
| Entries are append-only (never updated or deleted) | DB | Trigger that rejects UPDATE and DELETE on entries |
| Amounts are whole cents and never zero | DB | `bigint` column + `CHECK (amount <> 0)` |
| Every entry belongs to a real account and a real transaction | DB | Foreign keys |
| One business event posts at most once (no double charge on retry or duplicate network response) | DB | `UNIQUE (payment_id, event_type)` on journal transactions |
| v1 is USD only | DB | `CHECK (currency = 'USD')` |
| Balances are always derived from entries, never stored and edited separately | Design | Balance = `SUM(amount)` per account |
| A refund can't exceed what's left of the original charge | App | Check inside the DB transaction, with the payment row locked (`SELECT … FOR UPDATE`) |
| Payments only move through allowed states | DB | See section 6 |


## 5. Idempotency

**Problem:** a retry after a lost response must not charge twice.

**Mechanism:** `POST /charges` requires an `Idempotency-Key` header.
The client generates a UUID per charge attempt and sends the same one on every retry.
Keys are stored with `UNIQUE (merchant_id, key)`, along with a hash of the request body,
a status (`in_progress` / `completed`), and the saved response.

| Case | Response |
|---|---|
| New key | Process the charge, save the response |
| Same key, same body, completed | Replay the saved response |
| Same key, different body | 422 |
| Same key, still in progress | 409 (or recover the key if it's stale, see below) |

**Crash recovery:** our payment ID is sent to the card network as its idempotency key.
Keys stuck `in_progress` for over 60s are recovered by asking the network for the payment's status.

**Retention:** keys expire after 24h. `5xx` errors that happen before the network call are not saved.

**Second layer:** the ledger's `UNIQUE (payment_id, event_type)` (section 4) stops double-posting
even if a duplicate gets past this layer.


## 6. Payment state machine

```
processing         -> succeeded
processing         -> failed
succeeded          -> refunded
succeeded          -> partially_refunded
succeeded          -> disputed
partially_refunded -> refunded
partially_refunded -> disputed
disputed           -> dispute_won
disputed           -> dispute_lost
```

Final states (no arrows out): `failed`, `refunded`, `dispute_won`, `dispute_lost`.

Further partial refunds keep the status at `partially_refunded`; only the refunded amount changes,
and it can never exceed the original charge (see section 4).

Any status change not on this list is rejected at the DB level.



## 7. Webhooks and the outbox
_TODO_

## 8. Dispute-triage agent
_TODO_

## 9. Failure modes
_TODO_

## 10. At 1000× scale
_TODO_
