# PRAXIS backend core — M1 ledger, M2 market engine, M3 lifecycle, M4 auth

M1 is the PostgreSQL money foundation for PRAXIS; M2 adds limit orders, a
separate share ledger, price-time matching, fees, and settlement; M3 adds the
market rulebook, a database-enforced resolution state machine, disputes, a
public hash-chained event log, and an append-only admin audit trail. M4 adds
authenticated actor identity and server-authoritative permissions: every market
and money surface answers who is asking, what they may do in their circumstances,
and enforces the answer inside the same database transaction as the write. M4
ships **PLAY only**: KYC and product/state jurisdiction policy are implemented,
tested, and retained in the REAL evaluator, but the live mode deliberately skips
both. A database-backed sanctions country list denies service in both modes.
M4 also includes first-party signup/login with Argon2id passwords, an automatic
play-money signup grant, rate limiting, per-(account, IP) lockout, rotating
opaque sessions, and state/region-level jurisdiction policy (US policy is keyed
by state, not by a country-wide default) for REAL mode. Everything is **play
money only**: `currency` has exactly one value, `PLAY`. Real-money deposits and
withdrawals are permanently denied as `real_money_not_enabled`, and there are no
payment rails, AMMs, or UI in these milestones.

## What is implemented

M1:

- Double-entry cash ledger in integer cents (`BIGINT`, never floats or decimals).
- Append-only transactions and entries, enforced by privileges **and** triggers.
- Actor-scoped, request-bound idempotency with exact replay and conflict errors.
- Deferred commit-time checks for entry count, zero sum, idempotency coverage,
  and reversal correctness.
- Exact-negation reversals with atomic negative-balance rejection.
- Incremental cached balances updated only by `SECURITY DEFINER` triggers.
- Fastify HTTP surface, Vitest suite, and a tamper/reconciliation demo.

M2:

- Atomic market creation: one collateral cash account, one fee cash account,
  and one `market_issuer` share account per outcome.
- Separate append-only share ledger (`share_transactions`, `share_entries`).
- Limit orders with per-order cash/share reservations and partial fills.
- Price-time priority, including YES-buy/NO-buy mints and YES/NO transfers.
- Self-trade prevention: the resting maker is cancelled and an explicit
  `self_trade_cancelled` event is written to `order_events`.
- Taker fee snapshot per order, exact integer fee formula, maker fee zero.
- Orders accepted only while a market is `open`; closing or resolving cancels
  every resting order first and releases its reservation.
- YES/NO settlement and VOID settlement at an admin-supplied price `v` in 1..99.
- Per-market serialization with one documented global lock order.
- Extended reconciliation for shares, collateral, reservations, trades, and
  settlement close-out.
- Independent reference-model fuzzing, concurrency, idempotency, acceptance,
  scale, and share-ledger tamper tests, plus `npm run demo:m2`.

M3:

- A complete, immutable-after-open market spec (question, primary/fallback
  sources, timezone, close time, tie-break/postponement/cancellation rules,
  max resolution time, dispute and decision windows). The database rejects an
  incomplete or edited-after-open spec.
- A database-enforced state machine:
  `draft -> open -> closed -> proposed -> resolved | voided`, with
  `open -> voided` and `closed -> voided` reserved for emergency review.
  Illegal transitions fail even if the application is bypassed.
- Resolution proposals, participant disputes, reviewer decisions, deadlines,
  and timeout escalation. Settlement always calls the M2 engine; M3 never
  reimplements accounting.
- `tick(now)` closes due markets, escalates unresolved markets, and
  auto-rejects overdue disputes. The scheduler is idempotent per market, and a
  staleness alert is written when a due market is left unprocessed.
- A public, append-only, hash-chained per-market event log with a verifier,
  public reads without auth, administrator actor ids, and redacted participant
  identities (`"market participant"`).
- An append-only admin audit log written by database triggers, recording who
  did what, when, and before/after state.
- M3 test suite, `npm test` / `npm run test:fuzz` / `npm run test:scale` tiers,
  and `npm run demo:m3`.

M4:

- First-party signup and login with Argon2id password hashes (19 MiB, t=2,
  p=1), a 12-character default minimum, generic `401 invalid_credentials`
  responses, per-(account, IP) database-backed lockout, and fixed-window rate
  limits.
- An automatic, idempotent 1,000 PLAY-cent grant for every new account, posted
  through the double-entry ledger with a deterministic system-actor
  idempotency key (`signup.play-grant:<userId>`).
- Opaque bearer sessions. Only a SHA-256 digest of the token is stored; expired
  and revoked sessions are indistinguishable to callers. Sessions rotate
  atomically, revoking the old token and linking `rotated_from`. The
  development issuer is opt-in, non-production only, and refuses the system
  actor and any admin-role account.
- An authenticated actor on every protected route. A request-body `actorId` is
  ignored, and the actor used for orders, ledger, and lifecycle actions comes
  from the session.
- Per-account profiles with KYC state, verified country and state/region,
  date of birth, withdrawal status, and an optional daily trade limit.
- A single permission evaluator with explicit `play` and `real` modes and a
  `permission_mode` field in every decision. **PLAY is the only live mode**:
  it requires an authenticated, non-restricted, non-sanctioned account and
  deliberately skips KYC and product/state jurisdiction policy. **REAL** keeps
  the KYC and jurisdiction checks implemented and tested, but no HTTP route
  selects it.
- A database-backed sanctioned-country list (seeded with `KP`, `IR`, `SY`,
  `CU`) that denies trading and deposits in both PLAY and REAL, whether the
  country appears as verified residency or as a trusted actual location.
- A single permission result computing `can_view_market`, `can_simulate`,
  `can_trade`, `can_deposit`, `can_withdraw`, `can_view_wallet`,
  `can_receive_payout`, eligibility, `real_money_enabled`, and
  `restriction_reason` from database state. UI flags are only a projection of
  this result.
- State/region-level jurisdiction policy keyed by country, region/state, and
  product type (`US-NV`, not a US-wide row). US policy has no `*` row; a US
  profile without a verified state fails closed. In REAL mode, policy is
  checked against both verified residency and an optional trusted
  actual-location header. A missing policy is a deny. PLAY does not consult
  this table.
- Global and local market visibility. Local markets are exposed only to the
  effective country, and visibility is immutable after the draft stage. There
  are no country or region pages and no UI.
- Account, product, and market restrictions with start/end windows. Expiry is
  evaluated server-side at read and write time in both modes.
- Daily risk limits measured against today's **total executed notional (maker
  plus taker)** plus the prospective order. The trade guard runs on the same
  `PoolClient` and inside the same transaction as reservations, matching, and
  ledger writes.
- `compliance` admin role and a KYC review route. Runtime roles cannot grant
  themselves a role or edit jurisdiction/restriction policy.
- Permanent real-money denial: `POST /v1/wallet/deposits` and
  `POST /v1/wallet/withdrawals` return `403 real_money_not_enabled`; the wallet
  reports `real_money_enabled: false`. The play-money faucet is the only
  funding path.
- M4 test suite, `npm run demo:m4`, and
  `docs/M4_AUTH_PERMISSIONS_PROPOSAL.md`.

## Quick start

Requirements: Node.js 22.12+ and Docker Compose.

```powershell
npm install
docker compose up -d db

$env:DATABASE_URL      = "postgres://praxis:praxis@localhost:5435/praxis"
$env:APP_DATABASE_URL  = "postgres://praxis_app:praxis_app@localhost:5435/praxis"

npm run db:migrate
npm run typecheck
npm test
npm run demo
npm run demo:m2
npm run demo:m3
npm run demo:m4
```

Test tiers:

```powershell
npm test          # fast: fuzz runs 50 cases, 1000-position scale test excluded
npm run test:fuzz # fuzz runs 200 cases
$env:FUZZ_RUNS=500; npm run test:fuzz   # release only
npm run test:scale # the isolated ~1000-position settlement test
```

Set `FUZZ_SEED` to replay a specific fuzz case. A failing fuzz run always
prints the seed that reproduces it.

On bash, use `export DATABASE_URL=...` instead. The defaults in
`src/config.ts` match Compose, so migrations, tests, demos, and the server work
without setting the environment; the variables only override those defaults.

Optional:

```powershell
npm run dev       # Fastify API on 127.0.0.1:3000
npm run db:reset  # DROP SCHEMA public CASCADE + recreate; local only
```

`docker-compose.yml` uses a dedicated volume (Compose prefixes it with the
project name) and sets both PostgreSQL and the container timezone to UTC.

M4 settings (optional):

```powershell
$env:AUTH_SESSION_TTL_SECONDS = "604800"   # default: 7 days
$env:AUTH_DEV_SESSION_ISSUER  = "true"     # default: false; always off when NODE_ENV=production
$env:AUTH_SIGNUP_PLAY_GRANT_CENTS = "100000" # default: 1,000 PLAY
$env:AUTH_FAUCET_GRANT_CENTS = "10000"      # default: fixed 100 PLAY top-up
$env:AUTH_FAUCET_DAILY_LIMIT_CENTS = "10000" # default: one 100 PLAY grant per UTC day
$env:AUTH_FAUCET_RATE_LIMIT_PER_MINUTE = "5" # default: per user and per IP
$env:AUTH_TRUSTED_COUNTRY_HEADER = "x-praxis-country"  # default: disabled
$env:AUTH_TRUSTED_REGION_HEADER  = "x-praxis-region"   # default: disabled
$env:AUTH_PASSWORD_MIN_LENGTH = "12"       # default: 12 (allowed 8..128)
$env:AUTH_LOGIN_MAX_FAILURES  = "5"        # default: 5
$env:AUTH_LOCKOUT_SECONDS     = "900"      # default: 15 minutes
$env:AUTH_LOGIN_RATE_LIMIT_PER_MINUTE = "20"
$env:AUTH_SIGNUP_RATE_LIMIT_PER_HOUR  = "10"
```

The trusted country and region headers must be set only when a reverse proxy
strips any client-supplied copy and injects its own. With the country setting
unset, PRAXIS uses verified residency and ignores location headers entirely. A
region header without a country header is ignored. A US country-only location
fails closed because state policy requires a region.

## Files

| Path | Purpose |
| --- | --- |
| `migrations/001_schema.sql` | M1 enums, tables, constraints, seed system user/faucet |
| `migrations/002_security_triggers.sql` | M1 append-only guards, deferred invariants, balance trigger, roles/grants |
| `migrations/003_seal_entries.sql` | Reject entries appended to a completed transaction |
| `migrations/004_entry_same_transaction.sql` | Entries must be inserted in the header's own database transaction |
| `migrations/005_m2_schema.sql` | Markets, share ledger, orders, trades, settlements, order events |
| `migrations/006_m2_invariants.sql` | M2 deferred invariants, book checks, append-only guards |
| `migrations/007_m2_privileges.sql` | Runtime and writer privileges for M2 objects |
| `migrations/008_m3_schema.sql` | Specs, proposals, disputes, voids, public log, audit, alerts |
| `migrations/009_m3_invariants.sql` | State-machine trigger, spec immutability, hash chain, audit triggers |
| `migrations/010_m3_privileges.sql` | M3 writer/app grants; audit is owner/migration-only |
| `migrations/011_m4_schema.sql` | Profiles, KYC, sessions, jurisdiction policy, restrictions, visibility |
| `migrations/012_m4_invariants.sql` | Profile bootstrap, session immutability, visibility freeze, restriction history |
| `migrations/013_m4_privileges.sql` | M4 runtime grants; policy/restrictions stay owner-managed |
| `migrations/014_m4_regions.sql` | State/region-keyed jurisdiction policy; US state seed |
| `migrations/015_m4_auth_credentials.sql` | Argon2id credentials and session rotation linkage |
| `migrations/016_m4_lockout_sanctions.sql` | Sanctioned-country list and per-(account, IP) login failure buckets |
| `src/ledger.ts` | Cash posting, idempotency, locking, reversals, in-transaction posting |
| `src/shareLedger.ts` | Share posting, locking, and share sufficiency checks |
| `src/market.ts` | Market creation, order placement, matching, cancel, close, settlement engine |
| `src/lifecycle.ts` | M3 spec/draft/open, proposals, disputes, finalize, void, log, tick, staleness |
| `src/auth.ts` | Signup/login, signup play grant, Argon2id, per-(account, IP) lockout, sessions, profiles, KYC review |
| `src/permissions.ts` | PLAY/REAL eligibility, visibility, restrictions, sanctions, jurisdiction, limits |
| `src/countries.ts` | ISO alpha-2 normalization plus US state/territory validation |
| `src/rateLimit.ts` | Per-process fixed-window auth rate limiter |
| `src/m3Context.ts` | Seeded M3 actors, admin session context, public-log helpers and types |
| `src/fees.ts` | Integer taker-fee and fee-buffer formulas |
| `src/operations.ts` | Multi-transaction idempotency and database error mapping |
| `src/reconcile.ts` | Full cash/share/order/collateral/settlement recompute |
| `src/server.ts` | Fastify routes (M1–M4), bearer auth, rate limits, and the tick loop |
| `src/migrate.ts` | Advisory-locked migration runner |
| `scripts/demo.ts` | M1 test suite + tamper attempts + reconciliation |
| `scripts/demo-m2.ts` | M2 lifecycle, share tamper attempts, VOID settlement, reconciliation |
| `scripts/demo-m3.ts` | M3 lifecycle, public log, tamper attempt, disputes, audit, reconciliation |
| `scripts/demo-m4.ts` | M4 auth, signup grant, dev-issuer refusal, per-IP lockout, PLAY/REAL, sanctions, limits, real-money deny |
| `scripts/run-vitest.mjs` | Test-tier runner (`fast`, `fuzz`, `scale`) |
| `tests/ledger.test.ts` | 30 M1 integration tests against real PostgreSQL |
| `tests/m2-market.test.ts` | M2 functional, concurrency, and tamper tests |
| `tests/m2-scale.test.ts` | Isolated ~1000-position settlement scale test |
| `tests/m2-fuzz.test.ts` | Property test against `tests/reference-model.ts` |
| `tests/m3-lifecycle.test.ts` | 21 M3 spec, transitions, disputes, log, audit, tick, hardening tests |
| `tests/m4-auth.test.ts` | 19 M4 identity, auth, signup grant, PLAY/REAL, sanctions, visibility, restriction, limit tests |
| `tests/reference-model.ts` | Independent plain-array/integer model of M2 |
| `tests/m3-helpers.ts` | Lifecycle, role, and clock helpers for M2/M3 tests |

## Units and time

- All money is a signed integer count of cents. TypeScript uses `bigint`.
- Prices are integer cents in `1..99`; a YES price and its complementary NO
  price sum to 100.
- Shares are integer counts. Fractional shares do not exist.
- Responses serialize every cent and share value as a decimal **string**, never
  a JSON number, so clients cannot silently lose precision above 2^53.
- All timestamps are `TIMESTAMPTZ`; the database timezone is UTC and API output
  is ISO-8601 with a `Z` suffix.
- Cash credits are positive entries and debits are negative entries. Share
  entries use the same sign convention.

## Schema

M1 enums:

- `currency = ('PLAY')`
- `account_type = ('user_cash_available', 'user_cash_reserved',
  'market_collateral', 'market_fees', 'system_faucet')`
- `ledger_tx_type = ('faucet_grant', 'order_reserve', 'order_release',
  'trade_cash', 'fee_charge', 'market_settlement', 'market_void_refund',
  'reversal')`
- `market_status = ('draft', 'open', 'closed', 'proposed', 'resolved', 'voided')`

M2 adds:

- `outcome = ('YES', 'NO')`
- `market_resolution = ('YES', 'NO', 'VOID')`
- `order_side = ('buy', 'sell')`
- `order_status = ('open', 'partially_filled', 'filled', 'cancelled')`
- `trade_kind = ('transfer', 'mint')`
- `share_account_type = ('user_position', 'market_issuer')`
- `share_tx_type = ('mint', 'transfer', 'burn')`
- `transaction_kind = ('cash', 'share')`
- `order_event_type = ('placed', 'filled', 'cancelled',
  'self_trade_cancelled')`

M3 adds `admin_role`, `cancellation_rule`, `proposal_status`,
`dispute_status`, `void_source`, `public_actor_kind`,
`public_log_event_type`, `admin_action_type`, `surveillance_event_type`, and
`ops_alert_type`.

M4 adds `kyc_status = ('unverified', 'pending', 'verified', 'rejected')`,
`product_type = ('event_contract', 'sports_contract',
'financial_contract')`, `market_visibility = ('global', 'local')`,
`withdrawal_status = ('unavailable', 'pending', 'approved', 'rejected')`, and
`restriction_type = ('compliance', 'risk', 'account')`. `admin_role` gains
`compliance`.

M1 tables (unchanged in purpose):

- `users`, `accounts`, `ledger_transactions`, `ledger_entries`,
  `idempotency_keys`.
- The seeded system user is
  `00000000-0000-0000-0000-000000000001`; the seeded faucet account is
  `00000000-0000-0000-0000-000000000002`.

M2 tables:

- `markets` — now carries `taker_fee_bps`, `resolution`, `resolved_at`, and
  `resolved_by`. Unique partial indexes guarantee one collateral account, one
  fee account, and one issuer account per outcome per market.
- `market_book_state` — one row per market, bumped by statement-level triggers
  whenever orders change. The deferred crossed-book check runs once per bump,
  not once per order, so closing a large book stays linear.
- `transaction_idempotency` — maps each cash or share transaction to the one
  completed operation key that covers it. A trade or settlement writes several
  ledger transactions under a single order/resolve key.
- `share_accounts` — cached share balance per `(user, market, outcome)` or per
  `(market issuer, outcome)`. User balances are non-negative; issuer balances
  are allowed to be negative because they represent minted supply.
- `share_transactions` / `share_entries` — append-only share ledger. A mint
  creates one YES and one NO pair; a transfer moves one outcome between users;
  a burn extinguishes pairs at settlement.
- `orders` — limit price, quantity, filled/remaining, `fee_bps` snapshot,
  generated `fee_buffer_cents`, cash/share reservations, status, placement and
  cancellation idempotency links.
- `trades` / `trade_legs` — one immutable row per fill, with exactly two legs
  (`taker`, `maker`) and links to the principal cash and share transactions.
- `settlements` — one row per market, with resolution, YES settlement price,
  pair count, total payout, and links to the payout/burn transactions.
- `order_events` — internal append-only event log. M2 uses it for `placed`,
  `filled`, `cancelled`, and explicit `self_trade_cancelled` events. It is not
  the M3 public log.

M3 adds:

- `market_specs` — one immutable-after-open rulebook row per market. Required:
  question, primary and fallback source names/URLs, resolution timezone, close
  time, tie-break rule, postponement rule, cancellation rule, maximum resolution
  time, and dispute window. A `CHECK` requires a `void_at_price` price in 1..99
  when that rule is selected; a database trigger freezes the row once the market
  leaves `draft`.
- `market_status_transitions` — explicit transition allow-list plus a trigger
  that rejects any `markets.status` update not present in it.
- `resolution_proposals` — at most one per market; outcome, evidence, notes,
  proposal time, dispute-window end, and finalized state.
- `disputes` — at most one per market; participant, reason, open/decision
  timestamps, deadline, reviewer decision, and outcome.
- `market_voids` — every VOID record (`proposal`, `dispute`, `timeout`,
  `emergency`) with reason, snapshotted price, and actor. Settlement is checked
  against this row.
- `public_log_entries` — per-market, append-only, sequence-ordered events with
  `previous_hash` and `entry_hash`. Participant actors are stored with
  `actor_id = NULL`; the hash covers the redacted representation.
- `admin_audit_log` — append-only who/what/when/before/after rows written by
  triggers. Only the owner/migration role may read or grant access.
- `admin_roles` — `market_creator`, `resolver`, `dispute_reviewer`, and
  `compliance`; authorization checks live in the service transaction.
- `ops_alerts` — tick staleness alerts (`tick_stale`). M3 captures the data but
  intentionally ships no detection logic.
- `surveillance_events` — reserved append-only capture table for M3
  surveillance data. It is a hook only; no detection rules run.

The seeded M3 bot actors are system `...0001`, resolver `...0003`, market
creator `...0004`, and dispute reviewer `...0005`.

M4 adds:

- `user_profiles` — one row per user, created automatically by a
  `SECURITY DEFINER` trigger on `users`. Holds verified residency country
  (`CHAR(2)`, default `US`), verified state/region (`NV` for `US-NV`, or
  `NULL`), `kyc_status` (default `unverified`), KYC verification time, date of
  birth, withdrawal status, and an optional `daily_trade_limit_cents`.
  Self-service residency changes reset KYC to `unverified`; KYC status and
  limits are not self-service fields.
- `user_credentials` — one Argon2id PHC password hash per first-party account.
  The hash is constrained to start `$argon2id$`; `last_login_at` records the
  last successful login. Failure and lock state deliberately lives in
  `login_failure_buckets`, not here. The runtime cannot delete the row and
  never returns the hash.
- `login_failure_buckets` — failed-login counters keyed by `(user_id, ip)` with
  `failed_attempts`, `locked_until`, and `last_failed_at`. A failure increments
  only the presented pair, so one source can be locked out without denying the
  same account from another address. A successful login resets that pair.
- `sanctioned_countries` — owner/migration-managed country deny list, seeded
  with `KP`, `IR`, `SY`, and `CU`. The runtime can read but not write it.
- `auth_sessions` — opaque bearer sessions. `token_hash CHAR(64)` is the
  SHA-256 digest of the token; the plaintext token is never stored. Identity
  fields (`id`, `user_id`, `token_hash`, `issued_at`, `expires_at`,
  `rotated_from`) are immutable; revocation sets `revoked_at`, and
  authentication touches `last_seen_at`. Expired and revoked sessions are
  rejected identically.
- `jurisdiction_policies` — primary key
  `(country_code, region_code, product_type)`, `allowed`, and a human-readable
  `reason`. `region_code` is a state/region or `*` for an explicit non-US
  country-wide policy. A US `*` row is forbidden by CHECK. **A missing row is a
  deny**, so a new country or state cannot become available by omission. The
  seed covers event/sports contracts for every US state, DC, and territory,
  financial contracts for `US-NV` and `US-NY` only, plus the non-US country-wide
  rows.
- `account_restrictions` — account-, product-, or market-scoped restrictions
  with `starts_at`/`ends_at` and a reason. The runtime may read them but not
  insert, update, or delete; ending a restriction means setting `ends_at`.
  Rows are historical records and cannot be deleted.

`markets` gains `visibility` (`global` by default) and `country_code`
(required only for `local`). `market_specs` gains `product_type` (default
`event_contract`). Visibility and country are immutable after the market leaves
`draft`; the database enforces both shapes.

`position_lots` is deliberately absent. M2 does not track purchase basis; VOID
settlement pays every pair from the single collateral pool (see below).

## Invariants and how they are enforced

M1 invariants:

| Invariant | Enforcement |
| --- | --- |
| ≥ 2 cash entries and exact zero sum | Deferred constraint trigger on `ledger_transactions` |
| No mixed currencies | Single-value `currency` enum plus composite FKs |
| No negative user/market cash | `accounts_nonnegative` CHECK plus locked-balance pre-check; only `system_faucet` may go negative |
| Append-only cash ledger | `BEFORE UPDATE/DELETE/TRUNCATE` triggers plus missing app privileges |
| Completed transactions sealed | Entries only while the idempotency row is pending; `xmin` check blocks cross-transaction appends |
| Balances only change through entries | `apply_ledger_entry()` is `SECURITY DEFINER`, owned by `praxis_ledger_writer` |
| Idempotency scoped per actor | PK `(actor_id, idempotency_key)`; completed rows immutable |
| Reversal exactly negates original | Deferred two-way `EXCEPT` comparison |
| At most one reversal, no reversal of a reversal | Unique FK plus service/trigger checks |
| Reversal cannot make a balance negative | CHECK plus pre-check; whole transaction rolls back |

M2 invariants:

| Invariant | Enforcement |
| --- | --- |
| Market accounts are complete | Deferred constraint trigger on `markets`: one collateral, one fee, one issuer YES, one issuer NO |
| Share entries balance per transaction | Deferred trigger: ≥ 2 entries and exact zero sum |
| Mint/transfer/burn have the right shape | Deferred trigger validates each transaction kind's account roles and signs |
| Total YES = total NO = outstanding pairs | Deferred collateral trigger on every trade and market update |
| `collateral = 100 × outstanding pairs` | Same trigger; reconciliation recomputes independently |
| Issuer balances are the negative of user supply | Same trigger |
| No negative user shares | Locked-balance pre-check in `postShareWithin` plus `share_accounts_nonnegative` |
| Reservations match open orders | Deferred `orders_reservations_match` trigger: `user_cash_reserved` equals the sum of open buy `reserved_cents`; open sell `reserved_shares` never exceeds the position |
| Open order reservation shape | `orders_open_reservation`: buys reserve `remaining × (limit + fee buffer)`, sells reserve `remaining` shares |
| Orders only while the market is open | `BEFORE INSERT` trigger `orders_market_open` |
| Order fee snapshot | `fee_bps` is copied at placement and checked against the market fee at insert; fills use the snapshot, never the current rate |
| Trade legs are consistent | Deferred trigger: exactly two legs, matching quantities, maker fee zero, exact taker fee, correct principal signs |
| No crossed book | Deferred book check: no bid ≥ ask for YES or NO, and no `YES bid + NO bid ≥ 100` that should have minted |
| Closed/resolved markets have no open orders | `market_has_open_orders` at commit |
| Settlement closes out completely | Deferred trigger: zero collateral, zero user positions, zero issuer balances, zero open orders, and `payout = 100 × pairs` |
| Share ledger append-only | `BEFORE UPDATE/DELETE/TRUNCATE` triggers plus missing app privileges |

M3 invariants:

| Invariant | Enforcement |
| --- | --- |
| Required spec fields present before open | `market_specs` NOT NULL/CHECK constraints; the service returns `market_spec_error` and the DB rejects the row |
| Spec immutable after open | `assert_spec_mutable` trigger on `market_specs` |
| Legal status transitions only | `market_transitions` trigger against `market_status_transitions`; covers `draft->open`, `open->closed`, `open->voided`, `closed->proposed`, `closed->voided`, `proposed->resolved`, `proposed->voided` |
| One proposal and one dispute per market | Unique `market_id` constraints, translated to lifecycle/dispute errors |
| Dispute window and deadline honored | Service clock checks plus `dispute_decision_deadline` default (72 h) and tick auto-reject |
| Every VOID has a record | `market_voids` row required; settlement checks its price |
| Public log append-only and chained | `BEFORE UPDATE/DELETE/TRUNCATE` trigger, per-market sequence, `previous_hash`, and `entry_hash`; `verify_public_log()` recomputes the chain |
| Participant identities redacted | Public log stores participant actors with null id/role; hash covers the redacted payload |
| Audit append-only and owner-only | `admin_audit_log` triggers plus privileges granted only to the owner/migration role |
| Role separation and conflicts | Service checks inside the operation transaction; the DB also constrains roles and one-dispute rules |
| Overdue markets are surfaced | `ops_alerts` `tick_stale` row when the oldest due market is unprocessed for more than 5 minutes |

M4 invariants:

| Invariant | Enforcement |
| --- | --- |
| Every user has a profile | `users_default_profile` trigger inserts one row with `kyc_status = 'unverified'`; runtime has no profile INSERT |
| Passwords are Argon2id and unrecoverable | `user_credentials.password_hash` CHECK requires the `$argon2id$` PHC prefix; only the hash is stored and no route returns it |
| Tokens are unrecoverable from the database | `auth_sessions.token_hash` stores only SHA-256; the plaintext token leaves the issuer once |
| Sessions cannot be rewritten | `assert_session_immutable` trigger; the app may only update `revoked_at` and `last_seen_at` |
| Rotation is atomic and auditable | `rotateSession` locks and revokes the old row, inserts the new row with `rotated_from`, and commits once |
| Expired and revoked sessions cannot authenticate | Single `UPDATE ... WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()` |
| Login lockout survives requests and is scoped per account and IP | `login_failure_buckets` row is committed on failure; the credential row lock serializes attempts for one account, while the primary key `(user_id, ip)` isolates sources |
| Signup play money cannot double-credit | `grantSignupPlayMoney` uses the deterministic system-actor key `signup.play-grant:<userId>`; a replay returns the original transaction id |
| Sanctions deny both PLAY and REAL | Runtime reads `sanctioned_countries`; the evaluator denies that country as verified residency or trusted actual location before granting trade or deposit |
| REAL jurisdiction decisions fail closed by country and region | `jurisdiction_policies` primary key includes `region_code`; US `*` is forbidden; a missing exact row returns a deny reason |
| Local markets have exactly one country | `markets_local_country` CHECK; global markets must have `country_code = NULL` |
| Visibility cannot change after draft | `markets_visibility_immutable` trigger; `praxis_app` has no general `UPDATE` on `markets` |
| Restrictions are history | `account_restrictions_no_delete` trigger; the app has `SELECT` only. Ending means `ends_at`; the window CHECK requires `ends_at > starts_at` |
| KYC is not self-service | Identity fields are written only through `PATCH /v1/admin/users/:id/kyc`, which requires the `compliance` role |
| Residency changes invalidate KYC | `update_self_profile` sets `kyc_status = 'unverified'` and clears `kyc_verified_at` when country or region changes |
| Trade permission shares the order snapshot | `assertCanTrade` runs on the same `PoolClient`, after the market advisory lock and profile row lock, before reservations/matching |
| Concurrent orders cannot race the daily limit | `assertCanTrade` locks the user's `user_profiles` row `FOR UPDATE` before evaluating, serializing all order admission for that user across markets |
| Daily limit counts total executed notional | Sum of `trade_legs.price_cents * quantity` for **all roles** in the current UTC day, plus the prospective order; open orders count only when executed |

## Global lock order

Every value-moving operation follows exactly one order:

1. **Per-market transaction advisory lock** — `pg_advisory_xact_lock` keyed by
   the market. This serializes placement, cancellation, closing, timeout
   settlement, and resolution for a market and makes matching deterministic.
2. **Market row (lifecycle only)** — `lockMarketForUpdate` takes the advisory
   lock and then `SELECT ... FROM markets FOR UPDATE`. Lifecycle transitions
   and `finalizeResolution` use it so their reads and writes observe one row
   state under one lock.
3. **Taker profile row (orders only)** — `SELECT ... FOR UPDATE` on
   `user_profiles`. This serializes all order admission for one user across
   markets, so concurrent orders cannot both consume the same daily limit, and
   an in-flight KYC or residency change cannot race the permission decision.
4. **Cash accounts, ordered by `id`** — `lock_accounts(uuid[])` performs
   `SELECT ... ORDER BY id FOR UPDATE` for the market's collateral/fee accounts
   and every participating user's available/reserved accounts.
5. **Share accounts, ordered by `id`** — `lock_share_accounts(uuid[])` does the
   same for every participating position and the two issuer accounts.

An operation may skip a step it does not need. Orders take 1, 3, 4, 5;
lifecycle operations take 1, 2, then 4 and 5 when accounts are touched;
timeout settlement takes 1, 4, 5; finalize takes 1, 2, 4, 5. Skipping is
allowed; reordering is not. An operation must never acquire a cash lock after
a share lock, and never acquire a profile or market row after an account lock.
`lockOperationAccounts()` performs steps 4 and 5 after the participant set is
known. `postCashWithin` and `postShareWithin` are called only after the
participant set has been pre-locked, so their internal locks are re-entrant.

Using the same global order for all markets prevents deadlocks when one user
trades in several markets concurrently; the per-market advisory lock prevents
two match engines from racing inside one book. The M3 hardening test mixes
settlement and order placement on shared users under a barrier and requires all
operations to complete.

## M1 posting flow (one database transaction)

1. `BEGIN`.
2. Insert the idempotency placeholder with
   `ON CONFLICT (actor_id, idempotency_key) DO NOTHING`.
   - If it already exists, lock the row `FOR UPDATE`, compare `request_hash`,
     and either return the stored response or raise a conflict.
3. Validate entries (≥ 2, non-zero, unique accounts, exact zero sum).
   For a reversal, read the original and derive the negated entries.
4. `lock_accounts(...)` locks every involved account by `id`.
5. Check currency and `locked balance + this entry`; reject negatives before
   touching the ledger (the CHECK remains a backstop).
6. Insert `ledger_transactions`, then entries. The security-definer trigger
   applies each entry's delta to its account.
7. Insert `transaction_idempotency`, then complete the idempotency row.
8. `COMMIT`. Deferred triggers verify completeness, idempotency coverage, and
   reversal correctness.

Business-rule failures roll back the entire database transaction, including the
idempotency row. The client can fix the cause and retry with the same key.
Committed replays return the stored response and never re-apply the operation.

## M2 order flow

`placeOrder` runs in one database transaction:

1. Insert the operation idempotency placeholder (actor-scoped key).
2. Take the market advisory lock and load the market plus its four fixed
   accounts. Reject unless `markets.status = 'open'`.
3. Read crossing candidates, then take cash locks (by id) and share locks
   (by id) for every participant.
4. Validate and reserve:
   - Buy: availability ≥ `quantity × (limit + fee_buffer)`, where
     `fee_buffer = ceil(fee_bps / 400)` cents per share.
   - Sell: free position (position minus open sell reservations) ≥ `quantity`.
5. Insert the order with an immutable `fee_bps` snapshot.
6. Match in a loop:
   - **Transfer** — same outcome, opposite sides, prices cross. The trade price
     is the maker's limit price.
   - **Mint** — opposite outcomes, both buys, and
     `taker_limit + maker_limit ≥ 100`. The taker pays `100 - maker_limit`; the
     maker pays its own limit; the sum is credited to market collateral.
   - Best effective price wins; ties break by the earlier order `sequence`.
   - Self-trade: cancel the resting maker, release its reservation, write a
     `self_trade_cancelled` event, and continue matching.
7. Each fill releases the exact per-share reservation for the filled quantity,
   moves principal, charges the taker fee, posts the share transfer or mint,
   writes `trades`/`trade_legs`, and updates both orders.
8. Complete the idempotency row and `COMMIT`. Deferred checks verify the book,
   reservations, trade legs, collateral, and share completeness.

### Taker fee

```
fee_cents = ceil(fee_bps × quantity × price × (100 - price) / 1_000_000)
```

All arithmetic is integer; the ceiling is applied per fill. The fee is charged
only to the taker and credited to the market's `market_fees` account. The maker
fee is always zero. Because `p × (100 - p)` peaks at 50, one fee buffer of
`ceil(fee_bps / 400)` cents per share covers any fill price, including
one-share fills.

`fee_bps` is stored on each order at placement. Changing a market's rate later
does not alter existing orders; their reservations and fills keep the snapshot.

### Closing behavior

- Orders are accepted **only** while `markets.status = 'open'`.
- `closeMarket` takes the market lock, cancels every resting order (full
  remaining quantity), releases buy cash reservations and sell share
  reservations, writes `cancelled` events, and sets the market to `closed`.
- Closing can also happen automatically from `tick()` when the spec close time
  passes. A market can be voided directly from `open` or `closed` by a
  `dispute_reviewer` emergency action.
- Cancelling an already-cancelled order is idempotent; cancelling a filled
  order is rejected.
- The database independently rejects a committed non-open market that still has
  an open order.

## M3 lifecycle

```
draft --open--> open --close/tick--> closed --propose--> proposed --finalize--> resolved
                  |                             |                        |
                  +--emergency void------------>+--dispute decision------>+--> voided
```

Exactly these transitions are legal in the database:
`draft->open`, `open->closed`, `open->voided`, `closed->proposed`,
`closed->voided`, `proposed->resolved`, and `proposed->voided`. Every other
pair is rejected by `market_transitions` even if the service is bypassed.

1. **Draft and spec.** `createDraftMarket` creates a market with no rulebook.
   `updateMarketSpec` writes the full spec while the market is a draft. Opening
   without every required field fails; the spec is immutable afterwards.
2. **Open.** `openMarket` moves `draft -> open`. Orders are accepted only now.
3. **Close.** `closeMarket` or `tick()` moves `open -> closed`, cancelling every
   resting order first.
4. **Propose.** A `resolver` calls `proposeResolution` with `YES`, `NO`, or
   `VOID`, evidence, and notes. A VOID proposal snapshots the cancellation price
   into `market_voids`. The dispute window then starts.
5. **Dispute.** A participant may open **one** dispute with a reason. The
   reviewer decision deadline defaults to 72 hours. An open dispute blocks
   finalization until it is decided or the deadline auto-rejects it.
6. **Decide.** A `dispute_reviewer` upholds or rejects. An upheld dispute
   supplies the final outcome; a rejected dispute leaves the proposal intact.
7. **Finalize.** `finalizeResolution` calls the M2 settlement engine with the
   resolved plan, writes the settlement, `market_voids` (for VOID), public log
   entries, and moves to `resolved` or `voided`. Finalization is idempotent per
   operation key and exactly-once under concurrency.
8. **Timeout.** If `max_resolution_time` passes without a proposal, `tick()`
   voids using the cancellation rule (`void_at_price`, or the last trade before
   close with a 50c fallback).
9. **Emergency void.** A `dispute_reviewer` may void an `open` or `closed`
   market with `emergencyVoid`.

The cancellation rule selects the VOID price. `void_at_price` uses the spec
price (1..99). `last_trade_before_close` uses the last trade price, falling back
to the spec fallback price (default 50c). Proposal-time and timeout VOIDs share
the same snapshot rules; an upheld VOID dispute reuses the proposal snapshot.

### Tick, clock, and staleness

`tick(now?)` is a service operation, not pure SQL. It processes three phases per
market, each under a deterministic idempotency key:

- `tick:close:<marketId>` — close markets whose spec `close_time` has passed.
- `tick:timeout:<marketId>` — void markets past `max_resolution_time` with no
  proposal.
- `tick:dispute:<marketId>` — auto-reject disputes past their decision deadline
  and finalize the proposal.

Production calls `tick()` with the database clock. HTTP routes **ignore** a
caller-supplied `now`; the injectable clock exists only for tests and the tick
scheduler. The server starts a tick loop on boot. If the oldest due market stays
unprocessed for more than 5 minutes, `alertIfTickIsStale` writes one
`tick_stale` row to `ops_alerts` per market. Because the state machine is in the
database, an illegal transition is impossible even if the tick never runs.

### Public log

Every state change, proposal, dispute, decision, settlement, and void appends
one row to `public_log_entries` for that market:

- `sequence` is per market, starting at 1.
- `entry_hash = sha256(market_id, sequence, previous_hash, event_type,
  actor_kind, actor_id, actor_role, payload, recorded_at)`.
- `previous_hash` links to the prior entry; the first entry uses a zero hash.
- Administrator and system actors expose actor id and role.
- Participant actors are stored as `actor_id = NULL`, `actor_role = NULL`, and
  are rendered as `"market participant"`. The hash covers that redacted form.
- Global-market log reads need no authentication. Local-market log reads
  require a bearer token and pass the same visibility check as other market
  reads. Both log routes are rate-limited by IP. `verifyPublicLog` (and the SQL
  `verify_public_log(market_id)`) recomputes the chain and reports the first
  broken sequence.

The app role has insert and select rights but no update/delete. A compromised
owner can only tamper by disabling triggers, and the verifier still detects the
break.

### Admin audit

A set of `SECURITY DEFINER` triggers writes `admin_audit_log` rows for market
creation, spec updates, open, close, proposal, dispute decision, finalize, and
void. Each row records the actor id, actor role, action, market, target table,
before state, after state, and timestamp. The service sets the actor context in
the same transaction as the change. The audit table is append-only and readable
only by the owner/migration role.

## M4 authentication and permissions

M4 is deliberately a backend milestone. It provides identity and an
authoritative decision, not a login UI, country page, KYC vendor, or real
payment rail. All copy is English; there is no Arabic or other localization in
this milestone. PLAY is the only enabled permission mode. KYC and product/state
jurisdiction checks exist in the REAL evaluator but are not enforced in PLAY; a
static sanctions country list applies to both modes.

### Identity and sessions

Two session issuers exist:

- `POST /v1/auth/signup` and `POST /v1/auth/login` are the first-party flow.
  They create/verify an Argon2id password and return an opaque bearer token.
- `POST /v1/auth/dev-session` is a local-development path for non-privileged
  demo actors. It issues a session by `userId` without a password. It is
  **disabled by default** and runs only when `AUTH_DEV_SESSION_ISSUER=true`
  **and** `NODE_ENV` is not `production`; otherwise it returns
  `403 auth_issuer_disabled`. Even when enabled, it refuses the seeded system
  actor and any account holding an admin role with
  `403 dev_session_forbidden`. It is a credential bypass, not a production
  login path.

A token is 32 random bytes encoded as base64url; the database stores only its
SHA-256 hex digest. Every protected route requires
`Authorization: Bearer <token>`. Authentication is one statement that updates
`last_seen_at` and returns the session only when the hash exists, the session
is unrevoked, and `expires_at` is in the future. Expired, revoked, and unknown
tokens all produce the same `401 authentication_required`.

`POST /v1/auth/revoke` revokes the current session;
`POST /v1/auth/revoke-all` revokes every active session for the user.
`POST /v1/auth/rotate` locks the presented session, revokes it, and inserts a
new session with `rotated_from` set to the old id in one transaction. The old
token stops working after commit; a replayed rotation returns `401`.

`GET /v1/me` returns the user, profile, account-wide permissions, and session
metadata. `GET /v1/me/profile` and `PATCH /v1/me/profile` expose self-service
fields only: residency country/region and date of birth. A residency change
resets KYC to `unverified`; KYC status, verification time, withdrawal status,
and daily limits cannot be set by the user.

### Signup, login, Argon2id, lockout, and rate limits

`POST /v1/auth/signup` accepts `handle`, `password`, optional
`residencyCountry`, `residencyRegion`, and `dateOfBirth`. Handles are trimmed,
lowercased, and limited to 3–32 lowercase letters, digits, or underscore.
Passwords are 12–128 characters by default; the minimum is configurable from 8
to 128. The account starts `unverified`: in PLAY that does not block trading;
in REAL it does. Signup creates the user, credential, profile, available and
reserved cash accounts, the automatic play-money grant, and the first session in
one transaction. A duplicate handle returns `409 handle_taken`.

The signup grant defaults to **1,000 PLAY** (100,000 cents) and is configurable
with `AUTH_SIGNUP_PLAY_GRANT_CENTS`. It posts faucet → available cash as a
`faucet_grant` with the system actor and the deterministic idempotency key
`signup.play-grant:<userId>`, completing that key in the same transaction.
Replaying `grantSignupPlayMoney` returns the original transaction id and does
not credit again; reusing the key with a different amount returns
`409 idempotency_conflict`. Setting the configured amount to `0` disables the
grant.

Self-service `POST /v1/ledger/faucet-grants` always grants the configured fixed
amount (default 10,000 cents / 100 PLAY) and rejects requests that ask for
another amount. A user can receive at most one top-up per UTC day. The check is
serialized with the ledger posting so concurrent requests cannot create a
second grant, and signup grants are excluded. A top-up is available only when
available plus reserved cash is below 5,000 cents / 50 PLAY before the grant.
The default request limit is five per minute per user and per IP. These faucet
settings are configurable with `AUTH_FAUCET_GRANT_CENTS`,
`AUTH_FAUCET_DAILY_LIMIT_CENTS`, and
`AUTH_FAUCET_RATE_LIMIT_PER_MINUTE`. System-role grants remain ledgered and are
exempt from the self-service amount, daily, and rate limits. The per-minute
limits use the existing process-local limiter; deployments with multiple API
instances need a shared rate-limit store for a service-wide limit.

Passwords are stored only as Argon2id PHC strings using 19 MiB memory, time
cost 2, parallelism 1, and a 32-byte output. The database rejects a hash that
does not start `$argon2id$`. The unknown-handle login path performs a dummy
Argon2 verification so it has the same cost class as a wrong password.

`POST /v1/auth/login` returns the same
`401 invalid_credentials` body for an unknown handle, a wrong password, and a
locked `(account, IP)` pair. Correct credentials are also rejected while that
pair is locked. The default policy is 5 failures and a 15-minute lock,
configurable with `AUTH_LOGIN_MAX_FAILURES` and `AUTH_LOCKOUT_SECONDS`; counters
live in `login_failure_buckets` and survive the request. A successful login
resets the counter for the presented pair.

**Targeted-lockout trade-off.** Locking is keyed by `(account, IP)`, not by the
account alone. An attacker who knows a handle can therefore slow or lock only
the address they are attacking from; the owner can still log in from a different
address, and that success does not clear the attacker's bucket. This removes the
trivial "lock any account from anywhere with five guesses" denial of service.
It does not remove targeted lockout entirely: an attacker who shares or controls
the victim's egress address can still lock that pair, and an attacker with many
addresses can spread guesses across pairs. Those cases are bounded by the
per-IP and per-handle fixed-window limits and by Argon2 cost, not by a global
account lock. A cheap progressive delay per account was considered instead; the
pair bucket was chosen because it is exact, indexable, and auditable, while a
delay is probabilistic and consumes server work on every attempt. A production
deployment should still put login behind a shared limiter and a trusted
client-IP configuration.

Rate limiting is a per-process fixed window: signup 10/hour per IP, login
20/minute per IP, and login 20/minute per normalized handle. Exceeding a window
returns `429 rate_limited` before the account lookup. The login limiter counts
unknown handles too, so it is not an account-existence oracle. A multi-instance
deployment must replace this in-memory limiter with a shared store.

### PLAY and REAL modes

`evaluatePermissions` accepts `mode: "play" | "real"` and defaults to `play`.
Every decision echoes the selected `permission_mode`.

| Check | PLAY (the only live mode) | REAL (implemented, off) |
| --- | --- | --- |
| Authentication | required | required |
| KYC | not required | verified required |
| Product/state jurisdiction | skipped | exact `(country, region, product)` policy; missing row = deny |
| Sanctions country | enforced | enforced |
| Visibility, restrictions, daily limit | enforced | enforced |

No HTTP route passes `real`. Eligibility reads, the catalogue, wallet, faucet,
and the in-transaction order guard all use PLAY. REAL is exercised by tests and
the demo through direct evaluator calls, so its KYC and jurisdiction checks stay
live code without exposing an enabled real-money surface.

### Permission result

`evaluatePermissions` is the single source of truth. REST responses and the
in-transaction order guard call it; no route accepts a client-supplied
permission flag.

| Flag | Meaning |
| --- | --- |
| `permission_mode` | `play` or `real` |
| `can_view_market` | Market is non-draft and either global or local to the effective country |
| `can_simulate` | Market is visible and open (browsing the book and paper activity) |
| `can_trade` | Visible + open + no active restriction + not sanctioned + daily limit not exceeded. REAL additionally requires verified KYC and an allowed jurisdiction |
| `can_deposit` | No account-wide restriction and not sanctioned. REAL additionally requires verified KYC. In this release it gates the play-money faucet only; real deposits do not exist |
| `can_withdraw` | Always `false`; the play-money release has no withdrawal capability |
| `can_view_wallet` | `true` for every authenticated user |
| `can_receive_payout` | No account-wide restriction and not sanctioned; with a market, also visible and unrestricted. REAL additionally requires verified KYC and an allowed jurisdiction |
| `real_money_enabled` | Always `false` |
| `restriction_reason` | First applicable user-facing reason, in the precedence below |

The preserved M4 flags are `can_view_market`, `can_simulate`, `can_trade`,
`can_deposit`, `can_withdraw`, `can_view_wallet`, `can_receive_payout`, and
`restriction_reason`. `real_money_enabled` and `real_money_error` are explicit
play-money markers, not replacements for those flags.

`eligibility` is one of `eligible`, `kyc_required`, `restricted`, or
`unavailable`. `unavailable` means the market is not visible at all. PLAY never
returns `kyc_required`; REAL does for an unverified account.
The HTTP `/eligibility` route returns the same `404 market_not_found` response
for an invisible market as for a missing market, rather than disclosing local
market details or its country code.

### Evaluation inputs and precedence

The evaluator reads, inside the caller's database context:

1. The authenticated user's profile: verified residency country, verified
   state/region, KYC status, daily limit.
2. The market's status, visibility, local country, and product type.
3. Active account restrictions whose window contains `now`. A market-scoped
   restriction beats a product-scoped restriction, which beats an account-wide
   restriction.
4. `sanctioned_countries`, checked against verified residency and, when present,
   the trusted actual location. A match denies trade and deposit in both PLAY
   and REAL.
5. In REAL mode only, jurisdiction policy for the exact
   `(country, region-or-*, product)` tuple. For US residency, the state is part
   of the key; there is no country-wide US fallback. When a trusted actual
   location differs from residency, that location's exact policy must also
   allow. A missing row is a deny.
6. Today's **total executed notional (maker plus taker)** in UTC, plus the
   prospective order notional when supplied.

The effective country is the trusted actual location when present, otherwise
verified residency. The effective region is the actual region when a country is
present, otherwise the profile region. There is no fallback from a country-only
actual location to the profile region: `x-praxis-country: US` with no region
has `effective_region: null` and fails closed at state-level policy. A region
header without a country header is ignored. Market visibility uses the effective
country in both modes; the state-level jurisdiction table is consulted only in
REAL.

The actual location comes **only** from the headers named by
`AUTH_TRUSTED_COUNTRY_HEADER` and `AUTH_TRUSTED_REGION_HEADER`, and only when
those settings are configured (disabled by default). A body field or query
parameter is never read as a location.

For REAL, US policy is seeded as state-level rows: event and sports contracts
are allowed for all 50 states, DC, and territories; financial contracts are
allowed only for `NV` and `NY`. The database forbids a US `region_code = '*'`
row. A profile with `residency_country = 'US'` and no `residency_region` is
denied in REAL. PLAY skips this table entirely.

`restriction_reason` precedence is: hidden local market, active restriction,
sanctions country, REAL KYC state, REAL jurisdiction policy, market not open,
daily limit. `GET /v1/me` omits market-specific reasons because no market is
selected.

### Trade guard inside the transaction

`placeOrder` runs:

```
BEGIN
  idempotency placeholder
  market advisory lock + load market/accounts
  reject unless status = open
  lock the taker's user_profiles row (serializes per-user order admission)
  assertCanTrade(client, actor, market, location, price * quantity)
  load and lock participants (cash by id, then shares by id)
  reserve cash/shares, match, write trades
  write cash and share ledger transactions
  complete idempotency
COMMIT
```

`assertCanTrade` receives the same `PoolClient` as every write below it, so the
profile, restriction, sanctions, market, and daily-notional reads share the
order's snapshot. In PLAY it enforces authentication, visibility, restrictions,
sanctions, and the daily limit; REAL would additionally enforce KYC and
jurisdiction. The market advisory lock serializes concurrent placement on a
market; the profile row lock serializes placement by one user across markets,
which makes the daily limit strict under concurrency. A denied order rolls back
everything, including the idempotency row. The actor is always
`session.userId`; `actorId` in an order body is ignored.

The global lock order is market advisory → market row (lifecycle only) →
profile row (orders only) → cash accounts by id → share accounts by id. An
operation may skip a step it does not need; it may never reorder one.

The play-money faucet is guarded by `assertCanDeposit` before posting, but it is
not a real deposit rail. A production deposit flow must execute its permission
check on the same transaction as the value write, as orders already do.

### KYC review

`PATCH /v1/admin/users/:userId/kyc` accepts `unverified`, `pending`,
`verified`, or `rejected`, an optional verified residency country, and an
optional region. The caller must hold the `compliance` admin role; the runtime
cannot grant roles, and a user cannot review themselves. `kyc_verified_at` is
set only for `verified`. KYC gates REAL trading only and is not required in
PLAY. Withdrawals remain unavailable regardless of KYC state.

### Market visibility

`GET /v1/markets?scope=all|global|local` returns non-draft markets visible from
the effective country and evaluates permissions for each. A local market is
visible only when its `country_code` equals the effective country. Draft
markets are never listed. Visibility and country are frozen once a market
leaves `draft`. Public hash-chain log routes remain unauthenticated so an
auditor can verify history without an account. There are no country or region
pages; the catalogue is JSON only.

### Daily risk limits

The daily limit is an optional integer on the profile. The evaluator sums
`price_cents * quantity` over the user's **maker and taker** trade legs created
since the start of the current UTC day, adds the prospective order notional,
and denies when the total exceeds the limit. A maker fill consumes the same
risk budget as a taker fill. `daily_trade_remaining_cents` is reported as a
string. A limit of `0` blocks all trading; `null` means unlimited. Once today's
executed notional has reached the limit, the no-order eligibility view also
reports `can_trade: false` so the remaining size is not misrepresented as
tradable.

Open orders are not counted until they execute. The chosen policy is executed
notional, not reserved open-order exposure: reservations can be cancelled, and
counting both a reservation and its execution would double-count the same risk.

### Real-money denial

`GET /v1/me/wallet` returns `real_money_enabled: false` and
`real_money_error: "real_money_not_enabled"`. `POST /v1/wallet/deposits` and
`POST /v1/wallet/withdrawals` authenticate the caller and then always return
`403 real_money_not_enabled`. `can_withdraw` is always false. The only funding
path is the simulated `POST /v1/ledger/faucet-grants`; there is no processor,
custody, card, bank, or payout integration.

## Settlement and VOID

Settlement price `v` is the payout per YES share; NO receives `100 - v`.

| Resolution | `v` | YES pays | NO pays |
| --- | --- | --- | --- |
| `YES` | 100 | 100 | 0 |
| `NO` | 0 | 0 | 100 |
| `VOID` | spec cancellation rule (1..99) | `v` | `100 - v` |

Every outstanding YES share is paired with one NO share, so every pair always
pays exactly `v + (100 - v) = 100` cents. The payout transaction debits the
market collateral account and credits each holder's available cash; the burn
transaction removes every user position and credits the two issuer accounts.
After commit, collateral, user positions, issuer balances, and open orders are
all zero.

`settleMarketWithin` is the M2 settlement engine. M3's `finalizeResolution` and
the timeout path call it inside their own operation transaction; M3 never
reimplements the accounting. Settlement is idempotent under an actor-scoped
operation key and rejects a conflicting second resolution. The VOID price comes
from the spec cancellation rule and is snapshotted in `market_voids`; the
deferred settlement check compares the settlement price to that record.

### Why VOID settles at `v` instead of refunding the purchase price

Refunding every holder at their last purchase price can require more cash than
the market ever collected. Example: 100 pairs were minted at 60c/40c, giving
10,000 cents of collateral. Alice later sells her 100 YES to Carol at 80c. A
last-price refund would owe Carol 8,000 and Bob 4,000 — 12,000 against 10,000
collateral. The market would be 2,000 cents short, forcing a clawback, an
external subsidy, or FIFO basis tracking that still cannot create collateral.

Settling at a single `v` pays each pair exactly 100 cents, so the collateral
pool is always sufficient and ends at zero. That is why M2 has no
`position_lots` and no purchase-basis refunds. The market's cancellation rule
(M3) supplies `v`; the M2 settlement engine only applies the resolved plan.

## Idempotency

M1 request hashes cover payload version, `operation`, request `path`,
`actorId`, transaction type/currency/reversal link, and sorted entries. A
reused key with a different request returns `idempotency_conflict`; an exact
replay returns the stored response with `replayed: true`.

M2 reuses the same actor-scoped key namespace. `transaction_idempotency` maps
each cash and share transaction written by an operation to that one key. The
deferred coverage triggers therefore accept a trade or settlement that writes
several ledger transactions, while still rejecting any transaction that is not
covered by a completed key.

Place, cancel, close, propose, dispute, decide, finalize, void, and tick each
store their full response body. A concurrent duplicate blocks on the key and
then returns the committed response; only one request mutates the market.

## Reconciliation

`reconcile(pool)` runs in a `REPEATABLE READ READ ONLY` transaction and checks:

1. Every cash account's cached balance equals `SUM(ledger_entries)`.
2. Every cash transaction has ≥ 2 entries and sums to zero.
3. Every cash transaction has completed idempotency coverage.
4. Every share account's cached balance equals `SUM(share_entries)`.
5. Every share transaction has ≥ 2 entries and sums to zero.
6. Every share transaction has completed idempotency coverage.
7. Every market satisfies `collateral = 100 × YES pairs`, `YES = NO`, and
   issuer balances equal negative user supply.
8. Every user's reserved cash equals the sum of open buy `reserved_cents`.
9. Every open sell reservation is covered by the user's position.
10. Every resolved/voided market has zero collateral, zero positions, zero open
    orders, a settlement row, and `payout = 100 × pairs`.
11. No market has a crossed YES/NO book, a mintable crossed book, or open orders
    after it stopped being `open`.

The report includes counts plus detailed mismatch lists.
`GET /v1/reconciliation` returns `200` when clean and `409` otherwise. A
production deployment should schedule this as a job; the hot path never scans
the full ledger.

## Roles and privileges

| Role | Purpose | Privileges |
| --- | --- | --- |
| `praxis` | Local schema owner / migrations | Superuser in the local Compose image; **never** use at runtime in production |
| `praxis_ledger_writer` | NOLOGIN owner of balance-changing functions | `SELECT`, `UPDATE` on `accounts` and `share_accounts`; owns the balance/lock functions |
| `praxis_m3_writer` | NOLOGIN owner of M3 trigger/write functions | `SELECT`, `INSERT` on public log, audit, and surveillance tables; owns append/audit functions |
| `praxis_app` | Runtime API role | Insert-only ledger and share rows, read-only balances, operational order/state updates, M3 lifecycle writes, M4 session/profile/KYC/credential updates, execute on the locking helpers |

`praxis_app` has no `UPDATE`, `DELETE`, or `TRUNCATE` on cash or share ledger
rows, no `DELETE` on orders, and no direct `UPDATE` on `accounts` or
`share_accounts`. Positions and balances change only through
`SECURITY DEFINER` trigger functions owned by `praxis_ledger_writer`. It can
read jurisdiction policies and restrictions but cannot write them; compliance
and other admin roles are owner data, and the runtime cannot grant roles.

Local credentials in Compose and `.env.example` are development-only. A real
deployment must use managed secrets, a non-superuser migration role, and a
separate writer role; do not ship the default `praxis_app` password.

## HTTP API

Every protected route requires:

```http
Authorization: Bearer <opaque-session-token>
Idempotency-Key: <unique-key>   # on money-moving requests
```

Public routes are `GET /health`, global-market
`GET /v1/markets/:marketId/log` and `/log/verify`, `POST /v1/auth/signup`,
`POST /v1/auth/login`, and the development-only `POST /v1/auth/dev-session`.
Local-market log reads and all other protected routes require a bearer token.
Actor ids in request bodies are ignored; the actor is always the session user.

M1 and M4 identity/wallet:

```http
POST /v1/auth/signup
{ "handle": "alice_01", "password": "at least twelve characters",
  "residencyCountry": "US", "residencyRegion": "US-NV" }

POST /v1/auth/login
{ "handle": "alice_01", "password": "..." }

POST /v1/auth/rotate                    # requires the current bearer token
POST /v1/auth/revoke                    # current session
POST /v1/auth/revoke-all                # every session for the user

POST /v1/auth/dev-session
{ "userId": "..." }                     # development issuer only

GET  /v1/me
GET  /v1/me/profile
PATCH /v1/me/profile
{ "residencyCountry": "US", "residencyRegion": "CA",
  "dateOfBirth": "1990-01-01" }

GET  /v1/me/wallet
GET  /v1/me/positions?limit=100&cursor=...   # self only; visible markets
GET  /v1/me/open-orders?limit=100&cursor=... # self only; visible markets

POST /v1/wallet/deposits                # always 403 real_money_not_enabled
POST /v1/wallet/withdrawals             # always 403 real_money_not_enabled

PATCH /v1/admin/users/:userId/kyc       # compliance role required
{ "kycStatus": "verified", "residencyCountry": "US", "residencyRegion": "NV" }

POST /v1/ledger/faucet-grants
{ "amountCents": "10000" }              # self-service; userId only for system actor

POST /v1/ledger/transactions            # system actor only
{
  "txType": "order_reserve",
  "currency": "PLAY",
  "entries": [
    { "accountId": "...", "amountCents": "-2500" },
    { "accountId": "...", "amountCents": "2500" }
  ]
}

POST /v1/ledger/reversals               # system actor only
{ "transactionId": "..." }

GET /v1/accounts/:accountId/balance     # own account, or any account for system
GET /v1/reconciliation                  # system actor only
GET /health
```

M2 and M3:

```http
POST /v1/markets
{ "symbol": "MKT_EXAMPLE", "takerFeeBps": 700,
  "visibility": "global|local", "countryCode": "MA", "spec": { ... } }

POST /v1/orders
{
  "marketId": "...",
  "side": "buy",
  "outcome": "YES",
  "priceCents": 60,
  "quantity": "100"
}

POST /v1/orders/:orderId/cancel
POST /v1/markets/:marketId/close

GET /v1/markets
GET /v1/markets/:marketId/eligibility
GET /v1/markets/:marketId/book
GET /v1/markets/:marketId/positions      # own; system may add ?userId=...
GET /v1/markets/:marketId/trades
GET /v1/markets/:marketId/lifecycle
GET /v1/markets/:marketId/log?afterSequence=0
GET /v1/markets/:marketId/log/verify

POST /v1/markets/drafts
{ "symbol": "MKT_EXAMPLE" }

PATCH /v1/markets/:marketId/spec
{ "spec": {
    "productType": "event_contract|sports_contract|financial_contract",
    "question": "...",
    "primarySourceName": "...", "primarySourceUrl": "...",
    "fallbackSourceName": "...", "fallbackSourceUrl": "...",
    "resolutionTimezone": "UTC", "closeTime": "...",
    "tieBreakRule": "...", "postponementRule": "...",
    "cancellationRule": "void_at_price", "cancellationVoidPriceCents": 50,
    "maxResolutionTime": "...", "disputeWindowMinutes": 1440,
    "disputeDecisionDeadlineMinutes": 4320
} }

POST /v1/markets/:marketId/open
POST /v1/markets/:marketId/proposals
     { "outcome": "YES", "evidenceUrl": "...", "notes": "..." }
POST /v1/markets/:marketId/disputes
     { "reason": "..." }
POST /v1/markets/:marketId/disputes/decision
     { "decision": "upheld|rejected", "outcome": "YES", "reasoning": "..." }
POST /v1/markets/:marketId/finalize
POST /v1/markets/:marketId/void
     { "reason": "..." }
```

`POST /v1/markets` builds a draft with the optional spec and opens it. Without a
spec it uses the documented default rulebook. `/v1/markets/drafts` creates a
draft without opening it. Market creation, open, proposal, dispute decision,
finalize, and void still require the corresponding M3 admin role; the token
identifies the actor, but does not replace the role check.

Cent and share amounts are strings in JSON in both directions. First writes
return `201`; idempotent replays return `200`. Domain error codes include
`validation_error`, `idempotency_conflict`, `idempotency_in_progress`,
`insufficient_funds`, `insufficient_shares`, `market_not_found`,
`market_not_open`, `order_not_found`, `order_not_cancellable`,
`market_already_resolved`, `reversal_would_negative_balance`,
`reversal_of_reversal`, `transaction_already_reversed`, `account_not_found`,
and `transaction_not_found`. M3 adds `market_spec_error`,
`admin_role_required`, `invalid_transition`, `dispute_error`,
`conflict_of_interest`, and `public_log_integrity`. M4 adds
`authentication_required` (`401`), `invalid_credentials` (`401`),
`handle_taken` (`409`), `weak_password` (`400`), `rate_limited` (`429`),
`real_money_not_enabled` (`403`), `auth_issuer_disabled` (`403`), and
`permission_denied` (`403`).

A foreign account balance returns `404` so account ids are not enumerable.
Foreign positions require the system actor and return `403` otherwise. Raw
ledger transactions, reversals, and reconciliation are system-actor-only; the
public hash-chain log remains read-only and unauthenticated for auditability.
Finalize deliberately ignores a request-supplied `now` and uses the database
clock.

## Tests and demos

`npm test` resets the public schema, applies all sixteen migrations, and runs
against real PostgreSQL. The fast tier runs fuzz with 50 cases and excludes the
isolated 1000-position scale test. The suite currently has **93 tests** across
five files (the fuzz file is one property test that runs many cases).

M1 coverage (30 tests): seed/system/currency checks; posting and replay;
per-actor scoping and conflicts; canonical entry ordering; rollback on failed
requests; exact-negation reversals, double reversal, reversal of reversal, and
negative-balance rejection; direct-SQL mismatch and reversal-of-reversal;
commit-time zero-entry/single-entry/unbalanced/missing-idempotency failures;
sealing; app/owner tampering and truncation; account shape and locking; writer
ownership; completed idempotency immutability; 100 concurrent same-key and 100
distinct grants; Fastify serialization; reconciliation.

M2 coverage (22 functional tests plus a fuzz property, and an isolated scale
test):

- atomic market account creation and deferred completeness
- buy/sell reservations and partial-fill reservation math
- price-time priority and taker fee snapshots
- YES/NO mints and secondary transfers
- self-trade prevention with explicit events
- negative cash/share rejection
- place/cancel/finalize idempotency, including concurrent same-key placement
- close/reject-new-orders behavior
- YES, NO, and VOID settlement; the 100 YES at 60c acceptance case; the
  12,000-vs-10,000 collateral shortfall case that motivates VOID pricing
- 120 concurrent orders with a clean reconciliation
- a ~1,000-position settlement in the separate `test:scale` tier that prints its
  duration
- share-balance tamper detection and append-only share-row rejection
- property/fuzz comparison against the independent reference model in
  `tests/reference-model.ts`, including explicit self-trade events

M3 coverage (21 tests):

- required spec fields, draft validation, and DB-enforced immutability after
  open
- every legal and illegal status transition, including emergency void
- resolution with no dispute and a verifiable public log
- upheld disputes overriding the proposal and rejected disputes keeping it
- one dispute per market and conflict-of-interest rejection
- timeout escalation with the cancellation price and `market_voids`
- VOID at the last trade price, including the no-trade fallback
- dispute decision-deadline auto-reject via `tick`
- staleness alert written once for an overdue market
- repeated and concurrent `tick` calls processing each due market once
- exactly-once timeout settlement under forced replay, proving one settlement
  row and zero collateral regardless of the reported `changed` flag
- mixed settlement and order placement on shared users without deadlock
- hash-chain verification after an owner-only tamper
- participant redaction and public admin actors
- role separation for creator/resolver/reviewer
- exactly-once settlement under concurrent finalize
- concurrent settlement of two markets
- append-only audit with before/after state
- append-only surveillance capture for orders and trades
- HTTP finalize ignoring a caller-supplied `now`

M4 coverage (19 tests):

- missing, invalid, expired, and revoked bearer sessions are rejected
- only the token hash is stored; expiry and revocation are enforced
- a body `actorId` cannot impersonate another user on an order
- wallet and balance views are scoped to the authenticated account, with the
  raw ledger and reconciliation restricted to the system actor
- the dev-session issuer is opt-in and non-production only; when enabled it
  refuses the system actor and every admin-role account
- first-party signup normalizes the handle, creates a US-NV profile, stores an
  Argon2id PHC hash, never exposes the hash over HTTP, and posts a 1,000-cent
  play grant
- replaying `grantSignupPlayMoney` returns the original transaction without
  double-crediting; the same key with a different amount is a conflict
- duplicate handles return `409 handle_taken`; short passwords return
  `400 weak_password`; an invalid US region is rejected
- wrong passwords, unknown handles, and locked `(account, IP)` pairs return the
  same `401 invalid_credentials` body; a successful login from another IP still
  works and only the attacked pair stays locked
- signup and login rate limits return `429 rate_limited`
- rotation revokes the old token atomically, links `rotated_from`, and rejects
  a replayed rotation
- real-money deposit/withdrawal routes return `403 real_money_not_enabled` and
  the wallet reports `real_money_enabled: false`
- PLAY permits an unverified account to view, trade, and use the faucet; REAL
  requires KYC and a compliance review for the same account
- PLAY ignores state and product jurisdiction policy; REAL enforces residency,
  product, state, and a trusted actual-location header
- US REAL policy is keyed by state: missing state fails closed, `US-NV` allows
  the seeded event and financial products, `US-CA` denies financial contracts,
  a country-only actual location fails closed, and a US `*` policy row is
  rejected by the database
- a sanctioned country denies trade and deposit in PLAY and REAL, whether it is
  the verified residency or the trusted actual location
- local markets appear only from their country in both the catalogue and market
  routes
- active restrictions deny trading and expire server-side; today's total
  executed notional (including maker fills) is enforced against the daily
  limit; closed markets stay viewable but not tradable
- concurrent orders on two markets cannot both race past one daily limit

M2/M3 tests share `closeProposeFinalize`, which drives the full lifecycle and
uses the injectable clock only inside tests.

`npm run demo` is the M1 end-to-end demonstration: it runs the test suite,
resets the ledger, posts a grant/reserve/reversal, attempts direct balance and
entry tampering, proves exact replay, and prints a clean reconciliation.

`npm run demo:m2` runs the full test suite, resets the database, then:

1. creates three funded traders and a market;
2. mints 100 YES/NO pairs at 60c/40c and shows 10,000 collateral;
3. transfers 100 YES at 80c and explains the last-price refund shortfall;
4. attempts direct share-balance updates and share-entry/transaction mutations;
5. injects a one-share balance error, detects it with reconciliation, restores
   it, and reconciles cleanly;
6. leaves a resting order, resolves VOID at 50c, shows the order cancelled and
   collateral exactly zero;
7. replays the same resolve key without paying twice and rejects new orders;
8. prints the final reconciliation counts.

`npm run demo:m3` resets the database, then:

1. creates a draft market and proves it cannot open without a complete spec;
2. writes the full spec, opens the market, and proves the spec is immutable;
3. trades 100 YES/NO pairs, closes the market, and proposes YES;
4. opens a participant dispute, has the reviewer reject it, and finalizes;
5. prints the seven-entry public hash-chained log, redacting the participant;
6. verifies the chain, attempts an app-role write (rejected), performs an
   owner-level tamper inside a transaction, shows the verifier catching it, and
   rolls back;
7. prints the admin audit trail with before/after state;
8. reconciles the full ledger and market close-out.

`npm run demo:m4` resets the database, then:

1. seeds an unverified Alice, Bob, a compliance reviewer, and a French trader;
2. signs up a first-party account, shows the automatic 1,000-cent play grant,
   replays the grant without double-crediting, proves the dev issuer is off by
   default, and shows it refuses system and admin accounts;
3. proves the password is an Argon2id PHC hash and is never returned by HTTP;
4. shows wrong-password and unknown-handle logins return the same generic 401,
   logs in, rotates the session, and shows the old token is dead;
5. locks one `(account, IP)` pair while the owner still logs in from another
   address, then forces a `429 rate_limited` window;
6. issues direct test sessions for the seeded accounts, shows only the token
   hash is stored, and revokes one;
7. lets unverified Alice trade and use the faucet in PLAY, while a direct REAL
   evaluation still requires KYC, then verifies her through the compliance
   route and shows REAL permits the US-NV event contract;
8. shows PLAY ignoring state/product policy for US-CA and France, REAL denying
   both, a country-only US location failing closed only in REAL, and sanctions
   denying both modes from residency and actual location;
9. hides a Morocco-only market from the US catalogue and reveals it from a
   trusted Morocco location;
10. blocks Alice with an active compliance restriction, then expires it;
11. consumes Alice's 600-cent daily limit with a taker trade, confirms Bob's
    maker fill also counted, and denies the next order;
12. reports wallet capabilities, permanently denies real-money deposit and
    withdrawal, rejects the raw ledger for a normal user, and reconciles the
    full ledger.

## Known limits (pre-real-money)

- **Settlement runs in one database transaction.** On the local PostgreSQL 16
  container, settling ~1,000 positions (500 pairs) takes about **10.5 s**; the
  test budget is 30 s. This is acceptable for play money, but it is a known
  pre-real-money item: real-money scale needs batched or chunked settlement
  with resumable state, or a settlement worker outside the request path.
- **The tick loop is a single process.** Production should run it as a
  scheduled job or leader-elected worker. The market-level idempotency keys make
  duplicate ticks safe, but a stalled process relies on the `tick_stale` alert.
- **The public log is only as strong as the database owner.** An owner who can
  disable triggers can rewrite rows; the verifier still detects the break, but
  immutable external anchoring is future work.
- **M3 captures surveillance data only.** No detection, scoring, or alerting
  logic is implemented.
- **First-party auth is intentionally small.** It has no email verification,
  password reset, MFA, OAuth/OIDC, recovery codes, cookies, or refresh tokens.
  A stolen bearer token remains usable until expiry or revocation. Password
  hashes are Argon2id, but there is no rehash-on-login migration path yet: a
  future parameter change must add one. The development session issuer is
  opt-in and non-production only, and refuses the system actor and admin-role
  accounts.
- **Rate limiting is per process and in memory.** A multi-instance deployment
  needs a shared limiter (for example Redis) and a trusted client-IP
  configuration. Lockout is database-backed and keyed to `(account, IP)`.
  This prevents a remote attacker from locking an account everywhere, but an
  attacker sharing or controlling the victim's egress IP can still lock that
  pair, and a distributed attack can spread guesses across many pairs. Those
  residual cases rely on the per-IP/per-handle limits and Argon2 cost; the
  alternative cheap progressive delay was not implemented.
- **KYC is a manual reviewer workflow and is enforced only in REAL.** There is
  no document, liveness, PEP, or adverse-media vendor. A `verified` flag means a
  compliance operator recorded that decision. PLAY deliberately does not
  require KYC, so the live play-money mode is not a KYC-controlled environment.
  Withdrawals stay unavailable regardless of KYC. KYC, residency, and
  restriction changes update current state but are not written to
  `admin_audit_log`; that trail currently covers market and resolution actions
  only. Production compliance needs a separate append-only decision log before
  real-money use.
- **Sanctions are a static country list, not screening.** `sanctioned_countries`
  is seeded with `KP`, `IR`, `SY`, and `CU` and can be changed only by the
  owner/migration role. It does not screen names, aliases, beneficial owners,
  PEPs, or adverse media, and it is not a substitute for a sanctions vendor.
  Both PLAY and REAL deny a listed country as residency or trusted location.
- **Actual location is only as trustworthy as the proxy.** PRAXIS reads the two
  configured headers (`AUTH_TRUSTED_COUNTRY_HEADER` and
  `AUTH_TRUSTED_REGION_HEADER`) and has no IP geolocation. If the edge does not
  strip client-supplied copies of those headers, a client can spoof its
  location. A country-only US location deliberately fails closed in REAL
  instead of falling back to the profile state. In PLAY the country still
  selects local-market visibility, but state/product policy is not consulted.
- **Jurisdiction policy is static seed data and is consulted only by REAL.** It
  is keyed by country, region, and product, with US policy at state level. The
  seed is illustrative, not legal advice, and a missing row is a deny. PLAY
  deliberately skips the table. Production must replace the seed after
  state-by-state review and before enabling REAL.
- **No real deposits, withdrawals, payouts, or payment processor.** The faucet
  is play money, `can_deposit` only gates that faucet, `can_withdraw` is always
  false, and `can_receive_payout` describes play-money settlement only. The
  faucet permission check runs before its posting transaction rather than in
  the same transaction; a real deposit rail must use an in-transaction guard.
  The real-money deposit and withdrawal routes are explicit permanent denies.
- **Restrictions and KYC updates are not serialized with order admission
  except through the profile row.** A profile lock makes KYC/residency changes
  and daily-limit admission coherent. A concurrently inserted restriction is
  read at the order's snapshot; the next order sees it. Restriction rows are
  owner-managed and never deleted.
- **The daily limit counts total executed notional (maker plus taker)** in the
  UTC day. It does not count reserved open-order exposure, position size,
  losses, deposits, or withdrawal velocity. Open orders count when they fill.
- **M3 settlement is exactly-once in the database, not in external systems.**
  The settlement row, ledger postings, and market status commit together, and
  the market advisory lock plus `settlements.market_id` prevent a second
  settlement. Any future external side effect needs its own outbox/idempotency
  design.

## Explicit M4 non-goals

No real-money deposits, withdrawals, payment processors, custody, external
identity provider, OAuth/OIDC, MFA, email verification, password recovery, KYC
vendor, sanctions/PEP/adverse-media screening vendor, tax calculation, AML
transaction monitoring, UI, country/region pages, Arabic or other localization,
or AMM. PLAY does not enforce KYC or product/state jurisdiction policy; REAL
keeps those checks implemented but is not reachable over HTTP. The sanctions
list is a static country deny list, not a screening product. The public log
remains public-read only, and M4 does not expose a `/quote` endpoint or a
separate simulation engine. `can_simulate` reports whether the market is
viewable and open; paper trading still uses the same order and ledger paths.
All eligibility decisions are server-side and English-only in this milestone.
