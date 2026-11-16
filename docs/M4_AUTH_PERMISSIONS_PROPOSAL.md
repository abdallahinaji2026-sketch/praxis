# M4 — Authenticated identity and server-authoritative permissions

Status: **implemented** in migrations `011`–`013`, `src/auth.ts`,
`src/permissions.ts`, `src/server.ts`, `tests/m4-auth.test.ts`, and
`scripts/demo-m4.ts`.

## 1. Context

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

M4 remains play money. It implements no real deposits, withdrawals, payment
processor, UI, or external identity provider.

## 2. Design principles

1. **Fail closed.** Missing jurisdiction policy is a deny. Missing profile is
   an error. Missing token is `401`. A malformed trusted header is a validation
   error, not "unknown, allow".
2. **One evaluator.** `evaluatePermissions` computes every flag. REST responses
   and the trade guard call the same function; there is no second permission
   implementation to drift.
3. **Identity is not authorization.** A valid session proves who the actor is.
   Market visibility, KYC, residency, product policy, restrictions, limits, and
   admin roles still have to pass.
4. **Authorization shares the write's snapshot.** The order guard runs on the
   caller's `PoolClient` after the market advisory lock. It is not a pre-check
   against a separate pool connection.
5. **Policy is data, not code.** Countries, products, restrictions, KYC state,
   and limits live in tables. The runtime can read policy but cannot edit it or
   grant itself an admin role.
6. **Credentials are not recoverable.** Only token digests are stored.

## 3. Data model

### 3.1 Profiles

`user_profiles` is one row per user, created by an `AFTER INSERT` trigger on
`users`:

| Column | Meaning |
| --- | --- |
| `user_id` | PK/FK to `users`, cascade delete |
| `residency_country` | Verified ISO alpha-2, default `US` |
| `kyc_status` | `unverified` (default), `pending`, `verified`, `rejected` |
| `kyc_verified_at` | Set only for `verified` |
| `date_of_birth` | Optional date; self-service |
| `withdrawal_status` | Present for the future; this release uses `unavailable` |
| `daily_trade_limit_cents` | Optional integer; `NULL` means unlimited |
| `created_at`, `updated_at` | `updated_at` touched by trigger |

Self-service `PATCH /v1/me/profile` may change residency and date of birth.
Changing residency resets `kyc_status` to `unverified` and clears
`kyc_verified_at`: otherwise a verified user could move jurisdictions without
review. KYC state and limits are not self-service.

### 3.2 Sessions

`auth_sessions` stores:

- `id` UUID, `user_id` FK;
- `token_hash CHAR(64)` unique, constrained to lowercase hex;
- `issued_at`, `expires_at`, `revoked_at`, `last_seen_at`;
- optional user agent and IP.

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

### 3.3 Jurisdiction policy

`jurisdiction_policies` is keyed by `(country_code, product_type)`, with
`allowed` and a user-facing `reason`. The seed contains explicit allow rows for
supported countries and products, and explicit deny rows for sanctioned
countries. **A missing row is a deny**, with a generated
`This product is not available in <country>.` reason.

Products are `event_contract`, `sports_contract`, and `financial_contract`.
The product type comes from the market's spec, not the order body.

### 3.4 Restrictions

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

### 3.5 Market visibility and product type

`markets` adds `visibility` (`global` default) and `country_code`. A CHECK
enforces:

- global: `country_code IS NULL`;
- local: `country_code` is a two-letter uppercase code.

`market_specs` adds `product_type`, default `event_contract`. The visibility and
country columns are frozen once the market leaves `draft` by trigger, and the
runtime has no general `markets` UPDATE grant.

## 4. Permission result

`evaluatePermissions(db, input)` returns:

| Field | Computation |
| --- | --- |
| `kyc_status` | Profile |
| `residency_country` | Profile |
| `location_country` | Trusted header or `null` |
| `effective_country` | `location_country ?? residency_country` |
| `product_type` | Market spec, or `null` without a market |
| `market_visibility`, `market_status` | Market row, or `null` |
| `eligibility` | `eligible`, `kyc_required`, `restricted`, `unavailable` |
| `can_view_market` | Non-draft and (global or local to effective country) |
| `can_simulate` | Visible and open |
| `can_trade` | Visible, open, KYC verified, no active restriction, jurisdiction allowed, limit not exceeded |
| `can_deposit` | KYC verified and no account-wide restriction |
| `can_withdraw` | Always `false` |
| `can_view_wallet` | Always `true` for an authenticated user |
| `can_receive_payout` | KYC verified and no account-wide restriction; with a market, also visible, unrestricted, and jurisdiction-allowed |
| `restriction_reason` | First applicable reason, by precedence |
| `daily_trade_limit_cents` | Profile limit or `null` |
| `daily_trade_notional_cents` | Today's taker notional |
| `daily_trade_remaining_cents` | `max(limit - notional, 0)` or `null` |

`can_deposit`, `can_withdraw`, and `can_view_wallet` are account-level.
`can_view_market`, `can_simulate`, `can_trade`, and `can_receive_payout` accept
an optional market. `GET /v1/me` intentionally has no market context and
returns `can_trade: false` with no market-specific reason.

### 4.1 Reason precedence

1. Market not visible (`unavailable`): local country mismatch or no visibility.
2. Active restriction (`restricted`), with the restriction's reason.
3. KYC not verified (`kyc_required`), with state-specific wording.
4. Jurisdiction policy denial.
5. Market not open.
6. Daily limit exceeded.

A closed market remains viewable; the reason is
`Trading is closed for this market.` A fully consumed daily limit produces
`can_trade: false` even without a prospective order, so a client cannot
represent zero remaining size as tradable.

## 5. Transactional trade guard

`placeOrder` executes:

```
BEGIN
  insert idempotency placeholder
  pg_advisory_xact_lock(market)
  load market/accounts; require status = open
  SELECT user_profiles ... FOR UPDATE          -- taker
  evaluatePermissions(same client, market, location, price * quantity)
  reject if !can_trade
  load crossing candidates; lock participating cash/share accounts by id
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
  transaction reads the first's committed taker legs and is denied when the
  combined notional exceeds the limit.
- **KYC/residency coherence.** A compliance update or self-service residency
  change takes the same row lock, so an order cannot decide against a KYC state
  that is being changed concurrently.

Lock order is documented and consistent: market advisory lock → taker profile
row → cash accounts ordered by id → share accounts ordered by id. Only the
taker's profile is locked; maker profiles are not part of the decision.

The guard runs after the market lock but before any reservation or ledger
write, and on the same connection as those writes. A denial rolls back the
entire transaction, including its idempotency row.

Restriction inserts are owner-managed operations and do not take the profile
lock. An order reads restrictions at its statement snapshot; a restriction
committed after that read applies to the next order. This is documented as a
residual race rather than presented as serializable enforcement.

## 6. Trusted actual location

`AUTH_TRUSTED_COUNTRY_HEADER` names a single HTTP header, disabled by default.
When configured, `locationFromHeader` normalizes the value as ISO alpha-2 and
uses it as `location_country`; when unset, the header is ignored entirely.
Order bodies, query strings, and JSON fields are never read as location.

With a location distinct from residency, both jurisdictions must allow the
product. This catches a user resident in an allowed country but physically in a
denied one. The header is only trustworthy if a reverse proxy strips
client-supplied copies and injects its own; otherwise it is spoofable.

## 7. KYC and compliance review

- New users are `unverified`. They may authenticate, view markets, browse
  books, and read their wallet, but cannot trade or use the faucet.
- `PATCH /v1/admin/users/:userId/kyc` requires the `compliance` role, checked
  against `admin_roles` in the service transaction. The runtime cannot insert
  roles.
- A `verified` decision sets `kyc_verified_at`; any other status clears it.
- The reviewer may also record verified residency.
- A self-service residency change invalidates the prior KYC decision.
- Withdrawals remain unavailable in this release regardless of KYC.

The role is seeded as owner data for demos. In a real deployment, the identity
provider and compliance tooling own role assignment; PRAXIS exposes no
role-granting route.

KYC, residency, and restriction changes are **not** written to
`admin_audit_log`. The M3 audit trail covers market and resolution actions. A
production deployment needs a separate append-only compliance decision log with
the reviewer, prior state, new state, evidence reference, and timestamp before
real-money use.

## 8. Visibility

The catalogue route returns non-draft markets matching the effective country:

```sql
WHERE m.status <> 'draft'
  AND (m.visibility = 'global'
       OR (m.visibility = 'local' AND m.country_code = $1))
```

The same visibility predicate gates lifecycle, book, positions, and trade
routes. A hidden market returns `403 permission_denied` for detail routes and is
absent from the catalogue. Draft markets are never listed. Public hash-chain
log routes remain unauthenticated for audit transparency. A local market with a
country code is not a guarantee that trading is allowed: product policy, KYC,
restrictions, limits, and market status still apply.

## 9. Daily risk limits

Notional is computed from the user's taker legs in the current UTC day:

```sql
SELECT COALESCE(SUM(tl.price_cents::bigint * tl.quantity), 0)
  FROM trade_legs tl
  JOIN orders o ON o.id = tl.order_id
  JOIN trades t ON t.id = tl.trade_id
 WHERE o.user_id = $1
   AND tl.role = 'taker'
   AND t.created_at >= date_trunc('day', $2::timestamptz)
   AND t.created_at <  date_trunc('day', $2::timestamptz) + interval '1 day';
```

The prospective order notional (`priceCents × quantity`) is added before
deciding. `NULL` means unlimited; `0` blocks all trading. The limit counts only
taker flow, because maker fills consume no new premium at the taker price. It
does not limit exposure, position size, losses, or deposits.

## 10. API surface

Protected routes require `Authorization: Bearer <token>`:

- `GET /v1/me`, `GET /v1/me/profile`, `PATCH /v1/me/profile`,
  `GET /v1/me/wallet`
- `POST /v1/auth/revoke`, `POST /v1/auth/revoke-all`
- `PATCH /v1/admin/users/:userId/kyc` (compliance role)
- `GET /v1/markets`, `GET /v1/markets/:marketId/eligibility`
- market creation, order, cancel, lifecycle, book, positions, trades,
  balance, faucet, and all money-moving routes

System-actor-only: raw `POST /v1/ledger/transactions`,
`POST /v1/ledger/reversals`, and `GET /v1/reconciliation`.
Public: `GET /health`, `GET /v1/markets/:marketId/log`,
`GET /v1/markets/:marketId/log/verify`, and the development-only
`POST /v1/auth/dev-session`.

A request-body `actorId` is ignored everywhere. Foreign account balances return
`404` to avoid account-id enumeration; foreign positions return `403`.

## 11. Security properties and evidence

`tests/m4-auth.test.ts` covers:

1. missing/invalid/revoked/expired sessions rejected;
2. only token hashes stored;
3. body actor impersonation ignored;
4. wallet and balance scoping; raw ledger/reconciliation system-only;
5. KYC gates trading and the faucet; compliance role required;
6. residency change invalidates KYC;
7. product policy and trusted location denials; untrusted header ignored;
8. local market catalogue/detail gating;
9. restriction denial and expiry;
10. daily-limit enforcement and a concurrent two-market race.

`npm run demo:m4` demonstrates the same flow end to end and finishes with a
clean reconciliation of the M1/M2 ledger.

## 12. Rollout notes

- Set `AUTH_DEV_SESSION_ISSUER=false` and `NODE_ENV=production`; issue sessions
  only from the IdP.
- Configure `AUTH_TRUSTED_COUNTRY_HEADER` only behind a proxy that overwrites
  the header.
- Set `AUTH_SESSION_TTL_SECONDS` to the organization's session policy.
- Keep jurisdiction policies, restrictions, and admin roles owner-managed.
- Schedule expired-session cleanup and monitor `401`/`403` rates.
- Replace manual KYC with a vendor workflow that writes the same
  `kyc_status`/`kyc_verified_at` fields.

## 13. Explicit non-goals

No real deposits, withdrawals, payouts, payment processor, custody, external
identity provider, password/OAuth/MFA/email recovery, KYC document vendor,
sanctions/PEP/adverse-media screening, tax calculation, AML transaction
monitoring, rate limiting, device/session management, UI, AMM, `/quote`
endpoint, or separate simulation engine. `can_simulate` describes a viewable,
open market; simulation still uses the normal order and ledger paths.
