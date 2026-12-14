# payments-ledger

A payments backend designed around a double-entry ledger, idempotent money movements, retry-safe webhooks via a transactional outbox, and an AI dispute-triage agent that assembles evidence for human review. See [Status](#status) for what is built so far.

> 🚧 Work in progress. The design doc below is written before the code it describes.

## Status

**Built and tested** (end-to-end tests against a real PostgreSQL database):

- **Double-entry ledger:** every transaction's entries must sum to zero, checked by the database at commit, so money is never created or lost. Entries can't be edited or deleted, and balances are always derived from entries (§2, §4).
- **Idempotent posting:** every ledger event has a unique key. A retry returns the original result instead of posting twice, and a retry with the same key but different details is rejected (§5).
- **Payment lifecycle:** create a payment, then mark it succeeded (posting the charge) or failed (§6).
- **Refunds:** partial and full. Two refunds arriving at the same moment can't both spend the same money (row lock), a refund can never exceed what is left, and a retried refund returns the same result as the original. The ledger posting and the payment update commit or roll back together.
- **Disputes:** opening a dispute pulls the funds from the merchant; a won dispute returns them and a lost one posts nothing (§3). Money already refunded can't be disputed again, retries return the same result, and a contradicting outcome (lost, then told won) is rejected. With this, every transition in the payment state machine has a tested method (§6).
- **Database guards:** a trigger enforces the payment state machine, rejecting illegal status changes (e.g. `failed → succeeded`) even if the service code has a bug. New payments must start in `processing` with nothing refunded or disputed (§6).

**Next:** the dispute-triage agent (§8).

**Designed, not yet built:** the HTTP API with `Idempotency-Key` headers (§5), webhooks and the transactional outbox (§7).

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

The core goal: **money is never created or lost, even when networks time out, requests are retried,
or servers crash.** Every goal below supports that.

### Goals
- **Double-entry ledger:** every movement of money is recorded as a balanced set of entries, so the
  history of every dollar can be traced (sections 2–4).
- **Safe retries:** `POST /charges` requires an `Idempotency-Key` header. Retrying a request never charges
  twice; it replays the original response (section 5).
- **Enforced payment lifecycle:** a payment state machine (e.g. `processing → succeeded / failed`,
  `succeeded → refunded / disputed`) with illegal transitions rejected by the database, not only by app code (section 6).
- **Reliable merchant notifications:** webhooks for every payment event, written through a transactional
  outbox and delivered by a worker with exponential backoff, HMAC signatures, and a dead-letter queue (section 7).
- **Faster dispute handling:** an AI agent assembles evidence and a recommendation for each dispute;
  a human always makes the final decision (section 8).
- **Proven under failure:** a fake card network that randomly times out, responds late, or responds twice,
  with tests proving that the ledger stays correct and no money is created or lost (section 9).

### Non-goals (v1)
- **Multiple currencies:** USD only; amounts are integer cents.
- **A real card network:** a fake network simulates approvals, declines, settlement, and failures.
- **Real payouts to bank accounts:** payouts are recorded in the ledger but not sent anywhere.
- **Card data handling / PCI compliance:** no real card numbers are accepted or stored.
- **Multi-region deployment:** a single region and a single primary database.
- **Merchant dashboard UI:** the system is an API only.
- **Disputes on refunded payments:** a refunded payment is final in v1 (section 6).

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
| One business event posts at most once (no double charge on retry or duplicate network response) | DB | `UNIQUE (event_key)` on journal transactions, one key per business event (e.g. `charge:pay_123:succeeded`, `refund:ref_456`) so partial refunds still work |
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

**Second layer:** the ledger's `UNIQUE (event_key)` (section 4) stops double-posting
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

### Events
Every payment state transition (section 6) produces one event, delivered to the merchant as an
HTTP `POST` to a URL they register with us:

```
POST https://acme.com/webhooks
{ "id": "evt_123", "type": "charge.succeeded", "payment_id": "pay_456", "amount": 10000, "created_at": "..." }
```

| Transition | Event |
|---|---|
| `processing → succeeded` | `charge.succeeded` |
| `processing → failed` | `charge.failed` |
| `→ refunded` / `→ partially_refunded` | `charge.refunded` |
| `→ disputed` | `dispute.opened` |
| `disputed → dispute_won` | `dispute.won` |
| `disputed → dispute_lost` | `dispute.lost` |

Internal bookkeeping (individual ledger entries, network settlement) does not produce events.
Webhooks are notifications; `GET /payments/:id` is always the source of truth.

### Outbox
Sending the webhook inside the charge request is unsafe, because a database commit and an HTTP call
can't be made atomic. If we commit and then crash before sending, the merchant never hears about the charge.
If we send and then the transaction rolls back, the merchant is told about a charge that never happened.

Instead, the event is inserted into an `outbox_events` table **in the same database transaction**
as the payment's status change and ledger entries. Either all of them are saved, or none are.
A separate worker reads pending events, delivers them, and marks them `delivered`.
Multiple workers claim rows with `SELECT … FOR UPDATE SKIP LOCKED`, so no two workers send the same event at once.

### Delivery guarantee
Delivery is **at-least-once**. If the worker sends an event and crashes before marking it delivered,
it sends it again after restarting. Every event has a unique `id`, and merchants must ignore IDs they
have already processed.

Ordering is not guaranteed. Merchants should use `created_at`, or fetch the payment's current state.

### Retries and dead letters
Any response other than `2xx` (or a timeout after 10s) counts as a failed delivery.
Failed deliveries are retried with exponential backoff and jitter (about 1 min, 2, 4, 8, … capped at 6h).
After 15 attempts (about 3 days), the event is marked `dead`: it stays stored and can be replayed manually,
but it is never silently dropped.

### Signatures
Each merchant has a webhook secret shared only with us. Every request carries a header with an
HMAC-SHA256 signature of `timestamp + "." + body`. The merchant recomputes it with their secret to confirm
the request came from us and wasn't modified, and rejects timestamps older than 5 minutes to block replays
of captured requests.

## 8. Dispute-triage agent

### Purpose
When a dispute is opened, the merchant has a limited window to respond with evidence, and gathering it
by hand is slow. An AI agent (Claude, via the Anthropic API) assembles an evidence packet and a
recommendation so that a human can decide quickly. **The agent never decides or moves money. A human
approves every submission.**

### Flow
1. A `dispute.opened` event is written to the outbox (section 7). The agent worker is just another
   consumer of that event, so it gets the same retry and at-least-once guarantees.
2. The agent gathers evidence using a fixed set of **read-only** tools:
   - payment details and state history
   - the payment's ledger entries
   - the customer's past payments, refunds, and disputes with this merchant
   - order and delivery records from the (fake) merchant data source
   - the network's dispute reason code (e.g. "fraudulent", "product not received")
3. It returns a structured result (enforced by a JSON schema):
   - `recommendation`: `contest` or `accept`
   - `confidence`: `low` / `medium` / `high`
   - `evidence`: a list of facts, each citing the record it came from
   - `draft_response`: the text to submit to the network
4. The result is saved with the dispute and appears in a review queue. A human approves, edits, or rejects it.
   Only the human's approval submits evidence to the network.

### Guardrails
- **Read-only access:** the agent's tools use a database role with `SELECT`-only permissions.
  It has no tool that can change payments, the ledger, or send anything externally.
- **Untrusted input:** free text from customers or the network (such as dispute descriptions) is passed
  to the model as data, never as instructions, so it can't redirect the agent (prompt injection).
- **Citations required:** every evidence item must reference a real record ID. Items whose ID doesn't
  exist are dropped before review, which catches made-up facts.
- **Full audit log:** every tool call, input, and output is stored with the dispute.
- **Fallback:** if the API is unavailable or the output fails validation after retries, the dispute
  goes to the manual review queue without a recommendation. A dispute is never left unhandled.

### Evaluation
A fixed set of fake disputes with known correct outcomes (e.g. "tracking shows delivered → contest",
"customer was refunded already → accept"). Run on every prompt or model change, tracking how often the
recommendation matches and whether any evidence item cites a non-existent record.

## 9. Failure modes

| Failure | What happens | How it's handled |
|---|---|---|
| Card network times out on a charge | We don't know if the card was charged; payment stays `processing` | Retry with the same payment ID (the network's idempotency key). A reconciliation job asks the network about payments stuck in `processing` for over 10 min |
| Card network responds twice | Second "approved" arrives for the same payment | `UNIQUE (event_key)` rejects the second ledger posting; the state machine rejects the repeat transition |
| Client retries a charge | Same request arrives again | Idempotency key replays the saved response (section 5) |
| Our server crashes mid-request | Work is partly done | The DB transaction rolls back as a whole; the idempotency key is recovered once stale (section 5) |
| Two refunds at once on one payment | Both could pass the "amount left" check | The payment row is locked (`SELECT … FOR UPDATE`), so the second waits and sees the first |
| Merchant's webhook endpoint is down | Deliveries fail | Exponential backoff, then dead-letter after ~3 days (section 7) |
| Webhook worker crashes after sending | Event is sent again | At-least-once delivery; merchants dedupe by event ID |
| Database is down | Nothing can be recorded | API returns `503`, `/health` reports `db: down`. No partial writes are possible |
| A bug posts wrong ledger entries | Books could be wrong without anyone noticing | Nightly reconciliation (below) |
| AI agent is wrong or unavailable | Bad or missing recommendation | Human review of every submission; fallback to manual queue (section 8) |

### Reconciliation
A nightly job checks that:
- the sum of **all** ledger entries is exactly zero
- every payment's ledger entries match its current state (e.g. a `refunded` payment has a refund posting)
- `card_network_receivable` matches the network's settlement report

Any mismatch raises an alert. Entries are never edited to fix it; corrections are new reversing transactions.

### Testing
The fake card network can be told to time out, respond twice, or respond late. A randomized test runs
thousands of charges, refunds, and disputes with failures injected, then asserts that every invariant
in section 4 holds and that the reconciliation checks pass, proving that no money is created or lost.

## 10. At 1000× scale

v1 is a single Postgres database and a single API process. Here's what would break first at 1000× the
traffic, and what would change.

| Pressure | Problem | Change |
|---|---|---|
| Balance reads | Balance = `SUM` of all entries gets slower as entries grow | Periodic balance snapshots: balance = latest snapshot + entries since |
| Hot accounts | Every charge touches `platform_fee_revenue` and `card_network_receivable`; any row that stores their balance becomes a lock bottleneck | Keep balances derived (inserts don't contend), or split each into N sub-accounts and sum them |
| Table size | Entries, events, and idempotency keys grow without limit | Partition by month; drop expired idempotency-key partitions instead of deleting rows |
| Write throughput | One database can't take all writes | Shard by `merchant_id`. Every payment's entries, events, and keys live on its merchant's shard, so each transaction stays on a single database. Platform accounts exist per shard and are summed for reporting |
| Read traffic | Dashboards and `GET` requests compete with writes | Read replicas for reads that can be a few seconds stale; balances used for decisions still read from the primary |
| Webhook delivery | One slow merchant ties up workers; the outbox table is polled heavily | Per-merchant concurrency limits; stream the outbox into a queue such as Kafka using change data capture. The outbox pattern itself stays the same |
| AI agent | Cost and API rate limits | Queue with a concurrency cap; only run the agent above an amount threshold, with smaller disputes going to rules or manual review |

### What does not change
The invariants in section 4 stay enforced by the database on every shard. Scaling changes where data
lives and how it's read, never the rule that every transaction sums to zero.

### Out of scope even at scale
Multi-region active-active writes. Two regions accepting writes for the same merchant would need
distributed consensus or conflict resolution on money, which is a different design.
