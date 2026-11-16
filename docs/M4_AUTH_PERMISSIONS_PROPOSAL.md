# M4 — Authenticated identity and server-authoritative permissions

Status: **implemented** in migrations `011`–`015`, `src/auth.ts`,
`src/countries.ts`, `src/permissions.ts`, `src/rateLimit.ts`, `src/server.ts`,
`tests/m4-auth.test.ts`, and `scripts/demo-m4.ts`.

Baseline implementation: commit `608a2f2`. The review changes described here
are the follow-up work on top of that baseline: state/region jurisdiction
policy, first-party password authentication, total executed notional, the
documented global lock order, and the M3 reliability proof.

## 1. Scope and fixed decisions

M4 adds authenticated identity and a server-authoritative permission decision
to the M1–M3 backend. It does not add a product UI.

The following decisions are final for this milestone:

1. **English only.** All API text, reasons, errors, documentation, fixtures,
   and demos are English. M4 contains no Arabic copy and no localization layer.
2. **No local or country pages, and no UI.** Jurisdiction data is a policy key,
   not a page. The server returns eligibility; it does not render country or
   state landing pages. There is no web, mobile, or desktop client in M4.
3. **Server-side eligibility only.** The client receives permission flags and a
   reason. It never supplies a permission flag, country, region, KYC state, or
   role that the server treats as authorization.
4. **Real-money deposit and withdrawal are permanently denied** in this release
   as `real_money_not_enabled`. The only funding path is the simulated
   play-money faucet.
5. **Play money only.** `currency` has exactly one value, `PLAY`. There is no
   payment processor, custody, card rail, bank rail, or real payout.
6. **No external identity provider in M4.** First-party signup/login is
   implemented; the development session issuer remains a separate, disabled-
   by-default-in-production path.

## 2. Context

M1–M3 deliberately trusted the request. Callers supplied `actorId`, and the
server answered accounting and lifecycle questions correctly only if the
caller was honest. M4 removes that assumption:

- every protected operation resolves an authenticated actor from a bearer
  token;
- every value-moving operation asks one evaluator whether that actor may do
  this, here, now;
- the trade decision is made inside the same database transaction and on the
  same connection as the order, reservation, matching, and ledger writes.

The UI never decides permissions. It renders the server's decision. A client
flag, query parameter, or body field cannot grant or revoke access.

## 3. Design principles

1. **Fail closed.** Missing jurisdiction policy is a deny. A US profile without
   a state is a deny. Missing profile is an error. Missing token is `401`. A
   malformed trusted header is a validation error, not "unknown, allow".
2. **One evaluator.** `evaluatePermissions` computes every flag. REST responses
   and the trade guard call the same function; there is no second permission
   implementation to drift.
3. **Identity is not authorization.** A valid session proves who the actor is.
   Market visibility, KYC, residency, product policy, restrictions, limits, and
   admin roles still have to pass.
4. **Authorization shares the write's snapshot.** The order guard runs on the
   caller's `PoolClient` after the market advisory lock. It is not a pre-check
   against a separate pool connection.
5. **Policy is data, not code.** Countries, regions, products, restrictions,
   KYC state, and limits live in tables. The runtime can read policy but cannot
   edit it or grant itself an admin role.
6. **Credentials are not recoverable.** Passwords are Argon2id PHC strings.
   Session tokens are opaque and only their SHA-256 digests are stored.
7. **One global lock order.** Market advisory, market row, profile row, cash
   accounts by id, share accounts by id. Operations may skip a step they do
   not need; they may never reorder one.

## 4. Data model

### 4.1 Profiles and residency region

`user_profiles` is one row per user, created by an `AFTER INSERT` trigger on
`users`:

| Column | Meaning |
| --- | --- |
| `user_id` | PK/FK to `users`, cascade delete |
| `residency_country` | Verified ISO alpha-2, default `US` |
| `residency_region` | Verified state/region code without the country prefix (`NV` for `US-NV`), or `NULL` |
| `kyc_status` | `unverified` (default), `pending`, `verified`, `rejected` |
| `kyc_verified_at` | Set only for `verified` |
| `date_of_birth` | Optional date; self-service |
| `withdrawal_status` | Present for the future; this release uses `unavailable` |
| `daily_trade_limit_cents` | Optional integer; `NULL` means unlimited |
| `created_at`, `updated_at` | `updated_at` touched by trigger |

Migration `014_m4_regions.sql` adds `residency_region` with the shape
`^[A-Z0-9]{1,3}$`. `normalizeRegionCode` accepts either `NV` or `US-NV`, strips
the country prefix, and validates US codes against the 50 states, DC, and the
territories `AS`, `GU`, `MP`, `PR`, and `VI`.

Self-service `PATCH /v1/me/profile` may change residency and date of birth.
Changing either the country or the region resets `kyc_status` to `unverified`
and clears `kyc_verified_at`: otherwise a verified user could move
jurisdictions without review. KYC state and limits are not self-service.

### 4.2 Password credentials and lockout

Migration `015_m4_auth_credentials.sql` adds `user_credentials`:

| Column | Meaning |
| --- | --- |
| `user_id` | PK/FK to `users`, cascade delete |
| `password_hash` | Argon2id PHC string, constrained to start `$argon2id$` |
| `password_updated_at` | Touched when the hash changes |
| `failed_login_attempts` | Consecutive failures, non-negative |
| `locked_until` | Active lock end, or `NULL` |
| `last_failed_at`, `last_login_at` | Observability |

Only one credential row exists per user. The runtime may `SELECT` and `INSERT`
and may `UPDATE` only the credential and counter columns; it cannot `DELETE`.
The password hash is never returned by any HTTP route.

Argon2id parameters are OWASP's minimum profile:

| Parameter | Value |
| --- | --- |
| Algorithm | Argon2id |
| Memory | 19,456 KiB (19 MiB) |
| Time cost | 2 |
| Parallelism | 1 |
| Output length | 32 bytes |

The parameters are encoded in the PHC string, so a future policy change can be
detected and rehashed on the next successful login. The unknown-handle path
runs a dummy Argon2 verification so an unknown handle and a wrong password have
comparable cost.

### 4.3 Sessions and rotation

`auth_sessions` stores:

- `id` UUID, `user_id` FK;
- `token_hash CHAR(64)` unique, constrained to lowercase hex;
- `issued_at`, `expires_at`, `revoked_at`, `last_seen_at`;
- optional user agent and IP;
- `rotated_from UUID` referencing the session replaced by this one.

Token generation uses 32 random bytes encoded as base64url. The caller receives
the plaintext once. The server computes SHA-256 and stores only the digest.
Session identity fields are immutable by trigger; runtime grants allow updates
only to `revoked_at` and `last_seen_at`, and table access is
`SELECT, INSERT` plus those column updates.

Authentication is one statement:

```sql
UPDATE auth_sessions
   SET last_seen_at = clock_timestamp()
 WHERE token_hash = $1
   AND revoked_at IS NULL
   AND expires_at > clock_timestamp()
RETURNING id, user_id, expires_at;
```

Expired, revoked, and unknown tokens all produce
`401 authentication_required`. No distinction is exposed.

`POST /v1/auth/rotate` locks the presented session row, revokes it, and inserts
a new session with `rotated_from` set to the old session id, all in one
transaction. The old token is dead immediately after commit. Rotation starts a
fresh TTL from the configured value; it does not carry over the remaining
lifetime of the old session. A replayed rotation request fails with `401`
because the presented session is already revoked.

### 4.4 Jurisdiction policy, country plus region

`jurisdiction_policies` is keyed by
`(country_code, region_code, product_type)`:

| Column | Meaning |
| --- | --- |
| `country_code` | ISO alpha-2 |
| `region_code` | State/region code, or `*` for an explicit non-US country-wide policy |
| `product_type` | `event_contract`, `sports_contract`, or `financial_contract` |
| `allowed` | Explicit boolean |
| `reason` | Non-empty user-facing reason |

A check constraint forbids `country_code = 'US' AND region_code = '*'`. There
is no country-wide US row, so a US profile without a state cannot receive a US
allow by omission. Non-US countries may use an explicit `*` row.

Lookup is exact:

```sql
SELECT country_code, region_code, allowed, reason
  FROM jurisdiction_policies
 WHERE country_code = $1
   AND region_code = $2   -- region, or '*' when no region is known
   AND product_type = $3;
```

There is no fallback from `US-CA` to `US-*`, and no fallback from a missing row
to allow. A missing row returns:

- with a region: `This product is not available in <country>-<region>.`
- without a region: `This product is not available in <country>.`

Migration `014` deletes the old country-wide US rows and seeds:

- `event_contract` and `sports_contract` for all 50 states, DC, and the
  territories `AS`, `GU`, `MP`, `PR`, `VI`;
- `financial_contract` only for `NV` and `NY` (every other US state has no row
  and is therefore denied);
- all non-US rows from `011` become explicit country-wide `*` rows, including
  the existing denied rows for `KP`, `IR`, `SY`, and `CU`.

The seed is illustrative play-money product policy, not legal advice.
Production must replace it after state-by-state legal review.

### 4.5 Restrictions

`account_restrictions` supports:

- `restriction_type`: `compliance`, `risk`, or `account`;
- optional `market_id` and `product_type` scope;
- mandatory reason;
- `starts_at` / `ends_at`; the window check requires
  `ends_at > starts_at`;
- `created_by` and `created_at`.

Rows are history. The app role may `SELECT` but not insert, update, or delete.
Ending a restriction means setting `ends_at`. A `BEFORE DELETE` trigger also
rejects deletion by the owner role.

Resolution order is market-specific, then product-specific, then account-wide.

### 4.6 Market visibility and product type

`markets` adds `visibility` (`global` default) and `country_code`. A CHECK
enforces:

- global: `country_code IS NULL`;
- local: `country_code` is a two-letter uppercase code.

`market_specs` adds `product_type`, default `event_contract`. The visibility and
country columns are frozen once the market leaves `draft` by trigger, and the
runtime has no general `markets` UPDATE grant.

## 5. Authentication protocol

### 5.1 Signup

`POST /v1/auth/signup` is public but rate limited. Body:

```json
{
  "handle": "Alice_01",
  "password": "at least twelve characters",
  "residencyCountry": "US",
  "residencyRegion": "US-NV",
  "dateOfBirth": "1990-01-01"
}
```

The handle is trimmed, lowercased, and must match `^[a-z0-9_]{3,32}$`. The
password is 12–128 characters by default (the minimum is configurable between
8 and 128), must not contain a NUL, and is hashed before the database
transaction so no lock is held during Argon2. Residency defaults to `US`; a US
region is optional at signup but its absence is a later fail-closed deny.

One transaction creates the user, the Argon2id credential, the profile
residency and date of birth, the user's available and reserved cash accounts,
and the first session. The account starts `unverified`; creating an account is
never trading permission. A duplicate handle returns `409 handle_taken`.

Response `201`:

```json
{
  "token": "<opaque bearer token, returned once>",
  "tokenType": "Bearer",
  "sessionId": "uuid",
  "userId": "uuid",
  "handle": "alice_01",
  "issuedAt": "ISO-8601",
  "expiresAt": "ISO-8601",
  "profile": {
    "userId": "uuid",
    "residencyCountry": "US",
    "residencyRegion": "NV",
    "kycStatus": "unverified",
    "kycVerifiedAt": null,
    "dateOfBirth": "1990-01-01",
    "withdrawalStatus": "unavailable",
    "dailyTradeLimitCents": null,
    "createdAt": "ISO-8601",
    "updatedAt": "ISO-8601"
  }
}
```

No password hash, credential row, token hash, or internal session row is
returned. Validation failures return `400 validation_error` or `400
weak_password`; a duplicate handle returns `409 handle_taken`; the signup
limiter returns `429 rate_limited`.

### 5.2 Login

`POST /v1/auth/login` is public but rate limited. Body:

```json
{ "handle": "alice_01", "password": "the password" }
```

The login transaction locks the credential row `FOR UPDATE`, reads the database
clock, and verifies the password. Unknown handles, wrong passwords, and locked
accounts all return the same response:

```json
{ "error": "invalid_credentials", "message": "Invalid handle or password" }
```

with status `401`. A locked account performs a dummy verification before
returning, so timing does not reveal whether the account exists or is locked.
A correct password is also rejected while the lock is active.

Successful login resets `failed_login_attempts` to `0`, clears `locked_until`,
sets `last_login_at`, and issues a fresh session. Response `200` has the same
fields as signup.

### 5.3 Argon2id and password policy

- Passwords are stored only as Argon2id PHC strings.
- The database rejects any `password_hash` that does not start `$argon2id$`.
- `verifyPassword` returns `false` for malformed or unsupported hashes instead
  of throwing to the caller.
- The unknown-handle path uses a precomputed dummy Argon2id hash so it performs
  the same expensive verification class as a real account.
- Password material is never logged by the application and never serialized.

### 5.4 Rate limiting

Rate limiting is a fixed-window limiter per server process:

| Surface | Key | Default |
| --- | --- | --- |
| Signup | client IP | 10 per hour |
| Login | client IP | 20 per minute |
| Login | normalized handle | 20 per minute |

The limiter is checked before body handling for signup, and before the account
lookup for login. Exceeding a window returns:

```json
{ "error": "rate_limited", "message": "Too many attempts. Try again later." }
```

with status `429`. Rate limiting is process-local and in-memory; a multi-instance
deployment must replace it with a shared store. The login handle limiter also
counts unknown handles, so it cannot be used as an account-existence oracle.

### 5.5 Lockout

Lockout is database-backed:

- default threshold: 5 consecutive failures;
- default lock: 15 minutes;
- a successful login resets the counter and clears the lock;
- after a lock expires, the next failure starts a fresh count at 1;
- failed attempts are committed even though login returns `401`, so the counter
  survives the request;
- the credential row lock makes concurrent failed attempts count correctly.

The threshold and duration are configurable with
`AUTH_LOGIN_MAX_FAILURES` and `AUTH_LOCKOUT_SECONDS`. A locked account returns
the same `401 invalid_credentials` as every other failed login.

### 5.6 Session expiry, revocation, and rotation

- Default TTL: 604,800 seconds (7 days), configurable from 1 second to 1 year.
- Expiry is absolute; authentication does not extend it.
- `last_seen_at` is observability only.
- `POST /v1/auth/revoke` revokes the current session and returns
  `{ "revoked": true }`.
- `POST /v1/auth/revoke-all` revokes every active session for the user and
  returns `{ "revoked": <count> }`.
- `POST /v1/auth/rotate` returns a new token and `rotatedFrom`; the old token
  stops authenticating at commit.
- Expired, revoked, rotated-away, and unknown tokens all return the same
  `401 authentication_required`.

### 5.7 Development session issuer

`POST /v1/auth/dev-session` remains a development-only path for seeded bot and
demo actors. It accepts a `userId` and issues a session without a password.
It is enabled unless `NODE_ENV=production`, and can be explicitly controlled
with `AUTH_DEV_SESSION_ISSUER`. When disabled it returns
`403 auth_issuer_disabled`.

This issuer is not part of the first-party login flow and must not be exposed
in production.

## 6. Permission result

`evaluatePermissions(db, input)` returns one object with these fields:

| Field | Computation |
| --- | --- |
| `user_id` | Authenticated user |
| `market_id` | Requested market, or `null` |
| `kyc_status` | Profile |
| `residency_country`, `residency_region` | Verified profile residency |
| `location_country`, `location_region` | Trusted header values, or `null` |
| `effective_country` | `location_country ?? residency_country` |
| `effective_region` | `location_country === null ? residency_region : location_region` |
| `product_type` | Market spec, or `null` without a market |
| `market_visibility`, `market_status` | Market row, or `null` |
| `eligibility` | `eligible`, `kyc_required`, `restricted`, `unavailable` |
| `can_view_market` | Non-draft and (global or local to effective country) |
| `can_simulate` | Visible and open |
| `can_trade` | Visible, open, KYC verified, no active restriction, jurisdiction allowed, limit not exceeded |
| `can_deposit` | KYC verified and no account-wide restriction; gates the play-money faucet only |
| `can_withdraw` | Always `false` |
| `can_view_wallet` | Always `true` for an authenticated user |
| `can_receive_payout` | KYC verified and no account-wide restriction; with a market, also visible, unrestricted, and jurisdiction-allowed |
| `real_money_enabled` | Always `false` |
| `restriction_reason` | First applicable reason, by precedence |
| `daily_trade_limit_cents` | Profile limit or `null` |
| `daily_trade_notional_cents` | Today's total executed notional (maker + taker) |
| `daily_trade_remaining_cents` | `max(limit - notional, 0)` or `null` |

The M4 flags are preserved exactly:
`can_view_market`, `can_simulate`, `can_trade`, `can_deposit`, `can_withdraw`,
`can_view_wallet`, `can_receive_payout`, and `restriction_reason`.
`real_money_enabled` and `real_money_error` are additional, explicit play-money
markers; they do not replace the flags.

`can_deposit`, `can_withdraw`, and `can_view_wallet` are account-level.
`can_view_market`, `can_simulate`, `can_trade`, and `can_receive_payout` accept
an optional market. `GET /v1/me` intentionally has no market context and
returns `can_trade: false` with no market-specific reason.

### 6.1 Reason precedence

1. Market not visible (`unavailable`): local country mismatch or no visibility.
2. Active restriction (`restricted`), with the restriction's reason.
3. KYC not verified (`kyc_required`), with state-specific wording.
4. Jurisdiction policy denial, naming the country or `COUNTRY-REGION`.
5. Market not open.
6. Daily limit exceeded.

A closed market remains viewable; the reason is
`Trading is closed for this market.` A fully consumed daily limit produces
`can_trade: false` even without a prospective order, so a client cannot
represent zero remaining size as tradable.

### 6.2 Effective location and fail-closed regions

The actual location is taken **only** from the header names configured by
`AUTH_TRUSTED_COUNTRY_HEADER` and `AUTH_TRUSTED_REGION_HEADER`. If no country
header is configured or present, both actual-location fields are `null` and
residency supplies both the effective country and region.

If a country is present, its region is used exactly as supplied. The server
does **not** fall back to the profile region when a country-only location is
present. Therefore a US request with `x-praxis-country: US` and no region has
`effective_region: null` and is denied by US state-level policy. This is the
fail-closed behavior; the alternative would silently authorize the profile's
state at a time when the actual state is unknown.

When the actual location differs from verified residency, both jurisdictions
must allow the product. This catches a user resident in an allowed country but
physically in a denied one. A region header without a country header is
ignored.

The header is trustworthy only if a reverse proxy strips any client-supplied
copy and injects its own. Otherwise it is spoofable.

## 7. Transactional trade guard and global lock order

### 7.1 Trade guard

`placeOrder` executes:

```
BEGIN
  insert idempotency placeholder
  market advisory lock
  load market and fixed accounts; require status = open
  SELECT user_profiles ... FOR UPDATE                 -- step 3, taker
  evaluatePermissions(same client, market, location,
                      prospective = price * quantity)
  reject if !can_trade
  load crossing candidates
  lock cash accounts by id, then share accounts by id
  reserve cash/shares
  match; write trades and order events
  post cash and share ledger transactions
  complete idempotency
COMMIT
```

The profile row lock is important for two reasons:

- **Daily-limit strictness.** Two concurrent orders by one user on different
  markets would otherwise both read the same pre-order notional and both pass.
  The profile lock serializes all order admission for that user, so the second
  transaction reads the first's committed legs and is denied when the combined
  notional exceeds the limit.
- **KYC/residency coherence.** A compliance update or self-service residency
  change takes the same row lock, so an order cannot decide against a KYC state
  that is being changed concurrently.

The guard runs after the market advisory lock but before any reservation or
ledger write, and on the same connection as those writes. A denial rolls back
the entire transaction, including its idempotency row.

Restriction inserts are owner-managed operations and do not take the profile
lock. An order reads restrictions at its statement snapshot; a restriction
committed after that read applies to the next order. This is documented as a
residual race rather than presented as serializable enforcement.

### 7.2 The single global lock order

Every value-moving operation follows this order:

1. **Per-market transaction advisory lock** — `pg_advisory_xact_lock` keyed by
   `praxis:market:<marketId>`. This serializes placement, cancellation, closing,
   timeout settlement, and resolution for a market.
2. **Market row** — `SELECT ... FROM markets WHERE id = $1 FOR UPDATE` through
   `lockMarketForUpdate`, used by lifecycle transitions and
   `finalizeResolution`.
3. **Per-user profile row** — `SELECT ... FROM user_profiles WHERE user_id = $1
   FOR UPDATE`, used by order admission. This serializes one user's orders
   across markets.
4. **Cash accounts, ordered by `id`** — `lock_accounts(uuid[])` locks every
   participating user's available/reserved accounts and the market's
   collateral/fee accounts in one ordered statement.
5. **Share accounts, ordered by `id`** — `lock_share_accounts(uuid[])` locks
   every participating position and the two issuer accounts in one ordered
   statement.

An operation may skip a step it does not need:

- order placement takes 1, 3, 4, 5;
- lifecycle transitions take 1, 2, then 4, 5 when accounts are touched;
- timeout settlement takes 1, then 4, 5;
- `finalizeResolution` takes 1, 2, then 4, 5.

Skipping is allowed; reordering is not. No operation may acquire a cash lock
after a share lock, and no operation may acquire the profile or market row after
a cash or share lock. `postCashWithin` and `postShareWithin` are called only
after the participant set has been pre-locked, so their internal locks are
re-entrant.

This order is what prevents a cycle between an order (market A advisory,
profile, cash) and a settlement (market B advisory, cash, share) on shared
users. The M3 hardening test holds a shared user's profile and cash account at
a barrier, starts two settlements and two orders on different markets, releases
the barrier, and requires all four to complete with one settlement per market
and one order per order market.

The market row lock is not needed for order admission because the advisory
lock already serializes the market's writers. It is required for lifecycle
transitions because several lifecycle reads and writes must observe one row
state under the same lock.

## 8. M3 concurrency: root cause and reliability proof

### 8.1 The intermittent tick test was a replay-reporting bug

The failing test was:

`tests/m3-lifecycle.test.ts > M3 hardening > processes a due market once under
repeated and concurrent ticks`

The market was processed once. The bug was in the boolean returned to the
caller on an idempotent replay:

1. A tick operation stores its full response body in the idempotency row.
   The timeout/close/dispute bodies include `{ "changed": true }`.
2. A repeated tick finds the completed idempotency row and replays the stored
   body without running the mutation again.
3. The tick path returned `operation.body.changed` directly. The replayed body
   therefore still said `changed: true`, even though this caller performed no
   write.
4. The test interpreted `changed: true` as a second mutation and failed. The
   intermittency came from observing the stale flag on whichever tick happened
   to take the replay path.

The fix is in all three tick paths (`runTickClose`, `runTickTimeout`,
`runTickDisputeDeadline`):

```ts
return operation.replayed ? false : operation.body.changed;
```

A replayed tick now reports `changed: false` regardless of the stored body.
This is a reporting fix, not a market-processing fix. It also makes the public
log behavior exact: `changed` gates log appends, so a replay cannot append a
second `market_closed`, `market_voided`, or `settlement_completed` entry.

### 8.2 Exactly-once settlement does not depend on `changed`

Settlement is exactly-once at the database level:

- `settlements.market_id` is the primary key, so at most one settlement row can
  exist per market.
- `finalizeResolution`, timeout settlement, and dispute-deadline finalization
  each run inside `runIdempotentOperation` with a stable operation key. Only
  the first execution runs the callback; a replay returns the stored response.
- The market advisory lock serializes concurrent attempts with different
  operation keys. The second attempt observes the already resolved/voided
  market, loads the existing settlement, verifies resolution and price, and
  returns it without posting a second payout or burn.
- The settlement writes the payout transaction, the burn transaction, the
  `settlements` row, and the market status change in one transaction. A crash
  before commit leaves none of them; a crash after commit leaves all of them.
- `changed` only controls whether `logSettlement` appends the public log entry.
  It is computed after the accounting transaction has run. Replays report
  `false` and do not append. The settlement row and collateral close-out were
  never conditional on it.

The hardening test `settles exactly once under concurrent timeout ticks,
independent of changed` forces two ticks to fetch the same due row and queue on
the market advisory lock. Both complete, their `changed` values are `false` and
`true`, and the assertions require:

- exactly one `settlements` row;
- `total_pairs = 10`;
- `total_payout_cents = 1000`;
- market collateral balance `0`;
- one `settlement_completed` public-log entry;
- one `market_voided` public-log entry.

### 8.3 200-repeat proof

The exact formerly intermittent test was repeated 200 times:

```powershell
npm test -- tests/m3-lifecycle.test.ts -t "processes a due market once under repeated and concurrent ticks" --repeats 200 --reporter=verbose
```

Observed result:

```
 ✓ tests/m3-lifecycle.test.ts > M3 hardening > processes a due market once under repeated and concurrent ticks 33811ms (repeat x200)
 ↓ ... 20 skipped tests ...

 Test Files  1 passed (1)
      Tests  1 passed | 20 skipped (21)
   Start at  04:28:55
   Duration  37.15s (tests 99%, import 1%)
```

The verbose reporter explicitly labels the run `(repeat x200)`. All 200
repetitions passed.

The full M3 suite (21 tests) also passes with the new exactly-once and
mixed-lock tests included.

## 9. Daily risk limits

### 9.1 Chosen policy

The daily limit counts **total executed notional, maker and taker**. The query
is:

```sql
SELECT COALESCE(SUM(tl.price_cents::bigint * tl.quantity), 0)::text
  FROM trade_legs tl
  JOIN orders o ON o.id = tl.order_id
  JOIN trades t ON t.id = tl.trade_id
 WHERE o.user_id = $1
   AND t.created_at >= date_trunc('day', $2::timestamptz)
   AND t.created_at <  date_trunc('day', $2::timestamptz) + interval '1 day';
```

There is no `tl.role = 'taker'` filter. A maker fill consumes the same daily
risk budget as a taker fill, because the user's economic exposure is the same
once a trade executes. The prospective order notional
(`priceCents × quantity`) is added before deciding.

Open orders are **not** counted until they execute. This is the explicit
alternative the review allowed; we choose executed notional rather than reserved
open-order exposure. The reason is that reservations can be cancelled and
released, and counting both a reservation and its later execution would
double-count the same risk. An open order becomes part of the limit on the
fill, and the profile lock ensures two concurrent fills cannot both spend the
same remaining budget.

`NULL` means unlimited; `0` blocks all trading. `daily_trade_remaining_cents`
is a string. Once today's executed notional has reached the limit, the no-order
eligibility view also reports `can_trade: false` so zero remaining size is not
misrepresented as tradable.

## 10. API exposure

### 10.1 Exact authentication and wallet HTTP surface

| Method and path | Auth | Success | Failure |
| --- | --- | --- | --- |
| `POST /v1/auth/signup` | none, IP rate limited | `201` token, `tokenType`, `sessionId`, `userId`, `handle`, `issuedAt`, `expiresAt`, `profile` | `400 validation_error`, `400 weak_password`, `409 handle_taken`, `429 rate_limited` |
| `POST /v1/auth/login` | none, IP + handle rate limited | `200` same fields as signup | `401 invalid_credentials`, `429 rate_limited` |
| `POST /v1/auth/rotate` | bearer | `200` token, `tokenType`, `sessionId`, `userId`, `rotatedFrom`, `issuedAt`, `expiresAt` | `401 authentication_required` |
| `POST /v1/auth/revoke` | bearer | `200 { "revoked": true }` | `401 authentication_required` |
| `POST /v1/auth/revoke-all` | bearer | `200 { "revoked": <count> }` | `401 authentication_required` |
| `POST /v1/auth/dev-session` | none, development only | `201` token, `tokenType`, `sessionId`, `userId`, `issuedAt`, `expiresAt` | `403 auth_issuer_disabled` |
| `GET /v1/me` | bearer | `200` user, profile, permissions, session | `401 authentication_required` |
| `GET /v1/me/profile` | bearer | `200` profile | `401 authentication_required` |
| `PATCH /v1/me/profile` | bearer | `200` profile | `400 validation_error`, `401 authentication_required` |
| `GET /v1/me/wallet` | bearer | `200` wallet flags and play-money balances | `401 authentication_required` |
| `POST /v1/wallet/deposits` | bearer | never | `401 authentication_required` or `403 real_money_not_enabled` |
| `POST /v1/wallet/withdrawals` | bearer | never | `401 authentication_required` or `403 real_money_not_enabled` |
| `PATCH /v1/admin/users/:userId/kyc` | bearer + `compliance` | `200` profile | `401`, `403 admin_role_required` |

The wallet response includes:

```json
{
  "can_view_wallet": true,
  "can_deposit": true,
  "can_withdraw": false,
  "can_receive_payout": true,
  "real_money_enabled": false,
  "real_money_error": "real_money_not_enabled",
  "restriction_reason": null
}
```

`can_deposit: true` is the play-money faucet capability, not a real-money
deposit permission. The real-money routes are present solely to return a stable
explicit deny; they are not connected to the faucet or any payment rail.

### 10.2 Protected routes

Protected routes require `Authorization: Bearer <token>`:

- `GET /v1/me`, `GET /v1/me/profile`, `PATCH /v1/me/profile`,
  `GET /v1/me/wallet`
- `POST /v1/auth/rotate`, `POST /v1/auth/revoke`, `POST /v1/auth/revoke-all`
- `PATCH /v1/admin/users/:userId/kyc` (compliance role)
- `GET /v1/markets`, `GET /v1/markets/:marketId/eligibility`
- market creation, order, cancel, lifecycle, book, positions, trades,
  balance, faucet, and all money-moving routes

System-actor-only: raw `POST /v1/ledger/transactions`,
`POST /v1/ledger/reversals`, and `GET /v1/reconciliation`.
Public: `GET /health`, `GET /v1/markets/:marketId/log`,
`GET /v1/markets/:marketId/log/verify`, `POST /v1/auth/signup`,
`POST /v1/auth/login`, and the development-only `POST /v1/auth/dev-session`.

A request-body `actorId` is ignored everywhere. Foreign account balances return
`404` to avoid account-id enumeration; foreign positions return `403`.

### 10.3 Error shape

Every domain error is:

```json
{ "error": "machine_code", "message": "English human-readable text" }
```

Authentication adds `authentication_required` (`401`), `invalid_credentials`
(`401`), `handle_taken` (`409`), `weak_password` (`400`), `rate_limited` (`429`),
and `real_money_not_enabled` (`403`). M4 keeps `permission_denied` (`403`) for
eligibility denials.

## 11. KYC and compliance review

- New users are `unverified`. They may authenticate, view markets, browse
  books, and read their wallet, but cannot trade or use the faucet.
- `PATCH /v1/admin/users/:userId/kyc` requires the `compliance` role, checked
  against `admin_roles` in the service transaction. The runtime cannot insert
  roles.
- A `verified` decision sets `kyc_verified_at`; any other status clears it.
- The reviewer may also record verified residency, including region.
- A self-service residency change invalidates the prior KYC decision.
- Withdrawals remain unavailable regardless of KYC.

The role is seeded as owner data for demos. In a real deployment, the identity
provider and compliance tooling own role assignment; PRAXIS exposes no
role-granting route.

KYC, residency, and restriction changes are **not** written to
`admin_audit_log`. The M3 audit trail covers market and resolution actions. A
production deployment needs a separate append-only compliance decision log with
the reviewer, prior state, new state, evidence reference, and timestamp before
real-money use.

## 12. Visibility

The catalogue route returns non-draft markets matching the effective country:

```sql
WHERE m.status <> 'draft'
  AND (m.visibility = 'global'
       OR (m.visibility = 'local' AND m.country_code = $1))
```

The same visibility predicate gates lifecycle, book, positions, and trade
routes. A hidden market returns `403 permission_denied` for detail routes and is
absent from the catalogue. Draft markets are never listed. Public hash-chain
log routes remain unauthenticated for audit transparency.

A local market with a country code is not a guarantee that trading is allowed:
state/region product policy, KYC, restrictions, limits, and market status still
apply.

There are no country or region pages in this milestone, and no UI at all. The
catalogue is a JSON API filtered by the effective country.

## 13. Real-money denial

Real-money funding is permanently unavailable:

- `GET /v1/me/wallet` returns `real_money_enabled: false` and
  `real_money_error: "real_money_not_enabled"`;
- `POST /v1/wallet/deposits` and `POST /v1/wallet/withdrawals` return `403`
  with `{ "error": "real_money_not_enabled" }` after authenticating the caller;
- `can_withdraw` is always `false`;
- the only funding path is `POST /v1/ledger/faucet-grants`, which creates
  simulated `PLAY` cents;
- there is no processor, custody, card, bank, or payout integration.

`can_receive_payout` describes simulated settlement into the play-money
available account; it does not create a real payout rail.

## 14. Security properties and evidence

`tests/m4-auth.test.ts` has 17 tests covering:

1. missing/invalid/revoked/expired sessions rejected;
2. only token hashes stored;
3. body actor impersonation ignored;
4. wallet and balance scoping; raw ledger/reconciliation system-only;
5. first-party signup normalizes identity and never exposes hashes;
6. Argon2id hash format and verification;
7. duplicate handle and weak password errors;
8. generic `401 invalid_credentials` for wrong password, unknown handle, and a
   locked account;
9. database-backed lockout and reset on success;
10. signup and login rate limits returning `429 rate_limited`;
11. token rotation revokes the old token atomically and links `rotated_from`;
12. permanent real-money deposit/withdrawal denial and wallet flags;
13. KYC gates trading and the faucet; compliance role required;
14. residency change invalidates KYC;
15. US state-level policy, missing-state fail-closed, `US-NV` and `US-CA`
    behavior, country-only actual location fail-closed, region-without-country
    ignored, and the database rejection of a US `*` row;
16. local market catalogue/detail gating;
17. restriction denial and expiry; closed markets viewable but not tradable;
    executed notional enforcement including maker fills; concurrent orders on
    two markets cannot both race past one limit.

`tests/m3-lifecycle.test.ts` has 21 tests, including the pre-existing M3
coverage plus:

- repeated and concurrent `tick` processing each due market once;
- exactly-once timeout settlement under forced replay, independent of
  `changed`;
- mixed settlement and order placement on shared users without deadlock;
- last-trade-price VOID snapshot and fallback.

The full fast suite is **91 tests across five files** (the isolated
1000-position scale test is a separate tier and the fuzz file counts as one
property test):

| File | Tests |
| --- | --- |
| `tests/ledger.test.ts` | 30 |
| `tests/m2-market.test.ts` | 22 |
| `tests/m2-fuzz.test.ts` | 1 property |
| `tests/m3-lifecycle.test.ts` | 21 |
| `tests/m4-auth.test.ts` | 17 |

`npm run demo:m4` demonstrates the same flow end to end: first-party signup,
Argon2id storage, generic login failures, rotation, lockout, rate limiting,
KYC, state-level policy, actual-location denial, local visibility, restrictions,
maker+taker notional, real-money denial, and a clean reconciliation of the
M1/M2 ledger.

## 15. Rollout notes

- Set `NODE_ENV=production` and `AUTH_DEV_SESSION_ISSUER=false`. Do not expose
  the development issuer.
- Configure `AUTH_TRUSTED_COUNTRY_HEADER` and
  `AUTH_TRUSTED_REGION_HEADER` only behind a proxy that strips and overwrites
  client-supplied copies.
- Replace the in-process rate limiter with a shared store when running more
  than one API instance, and configure proxy trust so `request.ip` is the real
  client address.
- Set `AUTH_SESSION_TTL_SECONDS`, `AUTH_PASSWORD_MIN_LENGTH`,
  `AUTH_LOGIN_MAX_FAILURES`, and `AUTH_LOCKOUT_SECONDS` to the organization's
  policy.
- Keep jurisdiction policies, restrictions, and admin roles owner-managed.
- Schedule expired-session cleanup and monitor `401`, `403`, `409`, and `429`
  rates.
- Replace manual KYC with a vendor workflow that writes the same
  `kyc_status`/`kyc_verified_at`/`residency_region` fields, and add the separate
  append-only compliance decision log before real-money use.
- Replace the seeded US state policy with reviewed state-by-state policy.
  Financial contracts are seeded only for `NV` and `NY` as an illustrative
  state-level allow.

## 16. Explicit non-goals

M4 does not implement:

- a UI, web client, mobile client, country page, state page, or local landing
  page;
- Arabic copy, localization, translation, or right-to-left layout;
- real-money deposits, withdrawals, payouts, payment processing, custody, card
  or bank integration;
- an external identity provider, OAuth/OIDC, email verification, MFA, password
  recovery, magic links, cookies, or refresh tokens;
- a KYC document vendor, liveness, sanctions, PEP, adverse-media, tax, or AML
  monitoring;
- device/session management beyond opaque session records, shared rate
  limiting, or a distributed lockout store;
- AMM, `/quote`, or a separate simulation engine;
- external anchoring of the public log beyond the database owner boundary.

`can_simulate` describes a viewable, open market; simulation still uses the
normal order and ledger paths. All eligibility decisions remain server-side and
English-only in this milestone.
