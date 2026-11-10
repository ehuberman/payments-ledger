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
_TODO_

## 2. Account model
_TODO: which ledger accounts exist (customer funding, merchant balance, platform fees, dispute reserve, …) and what each one represents._

## 3. Posting rules
_TODO: exact debit/credit entries for charge, refund, dispute opened, dispute won, dispute lost._

## 4. Invariants
_TODO: what must always be true (every journal transaction sums to zero, entries are append-only, …) and where each one is enforced (DB vs app)._

## 5. Idempotency
_TODO_

## 6. Payment state machine
_TODO_

## 7. Webhooks and the outbox
_TODO_

## 8. Dispute-triage agent
_TODO_

## 9. Failure modes
_TODO_

## 10. At 1000× scale
_TODO_
