# M6 Proposal: PRAXIS Play-Money Web Application

**Status:** Proposal only. No application or frontend code is authorized by this document.
**Scope:** Login-first browser experience using the existing M5 APIs plus the specific backend work listed below.
**Design references:** [Market list](design/Market%20list.png) and [Market page](design/Market%20page.png). Keep their dark, compact visual style; the unsupported controls and claims in the mockups are not part of M6.

---

## 1. Product and technical boundaries

- Every browser visitor must log in or sign up before seeing a market page. `/` redirects to login; after authentication, return to the requested page. Login and signup are the only normal unauthenticated browser screens.
- This is a play-money demo. Show **PLAY MONEY — no cash value** in the application shell and near order confirmation and balances. Do not imply that balances can be deposited or withdrawn.
- Build the screens around the actual M5 market states, limit-order API, history limits, and lifecycle data below. Do not add a control the backend cannot honor.
- Use bounded polling first. Do not add SSE, replay buffers, market images, or an activity ticker in M6.
- Enforce market visibility on the server for every market list, polling feed, and market-specific read. A hidden market must not leak its ID, title, trades, book, history, or log to an unauthorized user.

### Existing behavior and M6 work

| Area | Existing support | M6 proposal |
|---|---|---|
| Markets and read data | M5 provides market list/detail, order book, trades, price history, lifecycle, and public-log reads. Market visibility is enforced by the API. | Reuse these APIs. Cover every market-specific polling/read path with visibility tests. Do not create a cross-market activity feed. |
| Orders | M2 supports **limit orders** with a price and quantity. The quote API also takes a limit price and quantity. | Keep the order ticket limit-only. For buys, the existing quote endpoint accepts `budgetCents` instead of `quantity` and returns the maximum whole-share quantity using the limit price plus the existing per-share fee reserve. `requiredAvailableCents` includes all quoted shares; `resting.reservedCents` shows the reserve for any unfilled shares. Sells remain share-quantity based because they reserve shares, not cash. Confirm the exact quote before submission. |
| Chart | M5 history takes a bounded `from`/`to` range, supports `1m`, `5m`, `15m`, `1h`, `6h`, and `1d` buckets, and limits windows to 90 days and dense results to 1,000 buckets. | Offer `1D`, `7D`, `30D`, and `90D`, mapping each to a bucket that stays within the API limit. Remove `All`; unlimited history is not supported. Show a no-trades state instead of inventing prices for empty periods. |
| Faucet | `POST /v1/ledger/faucet-grants` already exists. Current grant configuration does not match the M6 policy below. | Reuse this route; do not add another faucet endpoint. Change its policy and add the balance threshold check described in section 3. |
| Portfolio and orders | The M5 order APIs place and cancel orders; the M6 proposal needs a user's consolidated positions and open-order view. | Add self-scoped position and order read models if no existing route provides them. Derive the user from the authenticated session; never accept another user's ID as the account selector. |
| Dispute eligibility | The database currently allows a dispute from a user with either a nonzero position **or any trade history** in that market. | M6 must require a current nonzero position in the API/database as well as hiding the UI action from users with no position. A past trade after selling all shares is not enough. |
| Lifecycle/admin | Existing lifecycle operations support resolution proposals, dispute decisions, and emergency VOID with role checks. | Build a small role-protected admin interface on those operations; do not create a second lifecycle mechanism. |
| Streams | There is no M6 requirement for SSE. | Poll first. Defer SSE and replay to a later proposal. Any later stream must enforce market visibility and have visibility, reconnect, and hidden-ID leak tests before release. |

### Explicitly excluded

- Market images and an `image_url` migration.
- Activity ticker or a new platform-wide trades feed.
- SSE, authenticated or public, and SSE replay.
- “Market” orders. They are not supported: the backend only accepts priced limit orders. A true market order would need explicit price/slippage protection, immediate-or-cancel or fill-or-kill behavior, remainder handling, reservation and fee rules, and corresponding API, schema, and concurrency tests. Do not label a marketable limit order as a market order.
- An “All” chart range. The existing history API is capped at 90 days.

### Automatic close and finalization

The lifecycle tick already runs in the standalone server: `src/server.ts` starts `startTickLoop` before listening, and it checks due work every five seconds using the database clock. `npm run dev` uses that entry point. The tick closes open markets at `close_time` (and closes/cancels their open orders), VOID-settles a closed market that reaches `max_resolution_time` without a proposal, auto-rejects an open dispute at its decision deadline before finalizing and settling the proposal, and finalizes an undisputed pending proposal once its dispute window ends.

The automatic finalization and manual finalize operation use the same market-then-proposal lock order and recheck the database clock while holding those locks. A dispute must take those locks in the same order and be filed strictly before the dispute-window deadline; at the deadline it is too late. A timely dispute blocks automatic finalization and follows the existing review/decision-deadline flow. If a tick and manual finalize race, the first committed finalization wins and the other observes the existing settlement; a settlement row and payout are created only once. The tick is wired into the standalone server, not automatically into an app created only with `buildServer()` or embedded by another process.

Failures while processing one due market are recorded without stopping the tick from processing other due markets. The failed operation can be retried safely; proposal finalization, settlement, and payout are committed together.

### Local-only demo seed

Add `scripts/seed-m6-demo.ts`, exposed as `npm run demo:m6:seed`. It creates stable-symbol demo markets and separate creator (`market_creator`), resolver (`resolver`), reviewer (`dispute_reviewer`), and compliance (`compliance`) accounts. It also creates an unprivileged trader and market-maker account: compliance verifies the two traders through the normal KYC service, and two traders are needed to create an executed price plus resting bids and asks. The seed must set a short dispute window (one minute) **only on these demo market specs**; production markets keep their normal configured window.

The script must fail closed unless `M6_DEMO_SEED_ALLOW_LOCAL=1` is explicitly set, `NODE_ENV` is not `production`, and the target is loopback-only: the `praxis` database for local runs or a `praxis_test_` database in tests. It must reject production, remote, overridden, or mismatched database URLs before connecting or writing. Do not put demo passwords in source control; generate and persist local-only credentials in an ignored file, and display them only to the person running the script. Create accounts through signup, verify the trader accounts through the KYC service, grant roles through the audited owner-only role service, and use market/order services so balances and the public log are updated normally. Stable handles, market symbols, and idempotency keys make reruns safe without extra roles, grants, or orders.

## 2. Authentication comes before market pages

### Browser route flow

1. A logged-out visitor lands on `/login`, with a clear link to `/signup`.
2. Successful login or signup returns the visitor to the originally requested, allow-listed in-app route; otherwise send them to the market list.
3. Only authenticated users can open market list/detail, portfolio, public-log, or admin pages in the browser. The browser does not fetch those pages' data before authentication.
4. The server remains the authority for authentication, authorization, privacy, and market visibility. Hiding a link or page is not an access control.

### Separate cookie-auth milestone

Complete and test this backend/security step before building the browser trading flow:

- Browser login/signup establishes a server-side session and sets a `Secure`, `HttpOnly`, `SameSite=Lax`, host-only session cookie. Rotate the session on authentication and logout. Never put the session/bearer token in a browser-readable response body, local storage, or JavaScript state.
- Keep bearer authentication available for API clients and API tests. Tests that use bearer auth must continue to do so; do not weaken that path to make the browser cookie flow work.
- Use a separate, session-bound CSRF token for browser requests. The browser may read/send this CSRF value; it is **not** an authentication token. Bind it to the pre-login session for login/signup, rotate it as appropriate after authentication, and reject missing or incorrect tokens.
- For **every** state-changing request in cookie mode, require both a valid CSRF token and an exact allowed `Origin`. This includes signup, login, logout, `POST`, `PUT`, **`PATCH`**, and `DELETE`, including future mutation methods. Reject missing, malformed, or untrusted origins. SameSite cookies are defense in depth, not a replacement.
- Do not allow credentialed cross-origin requests from wildcard origins. Configure the exact browser origin(s); use an appropriate CSP and normal output escaping as additional XSS defenses.
- Test browser-cookie and bearer modes separately: token never returned to browser code; cookie flags and session rotation; CSRF and Origin rejection for every mutation method; login/signup CSRF; logout; and successful bearer API tests.

## 3. PLAY grants and rate limits

Use the existing `POST /v1/ledger/faucet-grants` endpoint for self-service top-ups. Signup and top-up are different grant events, but do not add a second top-up route.

- **Signup:** grant exactly **1,000 PLAY = 100,000 cents** once when an account is created.
- **Top-up:** grant exactly **100 PLAY = 10,000 cents**, no more than once per user per UTC day.
- A top-up is allowed only if the user's **available + reserved** PLAY balance, measured before the grant, is strictly below **50 PLAY = 5,000 cents**. A balance of exactly 50 PLAY is not eligible. The balance check and daily limit must be concurrency-safe; concurrent or retried requests must not create extra grants.
- Retain server-side per-user and per-IP rate limiting. The daily grant limit is a business rule, not a substitute for request throttling. Return a clear validation/limit response and never report success without a ledger grant.
- Update signup and faucet configuration and tests; the existing values are lower and do not implement this policy. Browser retries must reuse an idempotency key.

Test signup amount, exact fixed top-up amount, UTC-day boundary, below/at/above-threshold balances, reserved balance inclusion, concurrent claims, duplicate requests, and per-user/IP throttling.

## 4. Screens and interaction

### Login and signup

Use the same dark theme as the supplied mockups, but make authentication the first browser experience. Signup explains the play-money grant and that PLAY has no cash value. Do not show markets, balances, or private account data before login.

### Market list (`/`)

- Use the supplied market-list design as a visual reference: clear market questions, prominent probability, YES/NO prices, close time, category filters, search, and sort.
- Search uses the existing `GET /v1/markets` route, matching the question or symbol after the server's visibility filter; cursor state is bound to the search text.
- Remove the market images, hot-topic/activity ticker, and one-click order placement from cards. Market cards navigate to market detail; placing an order requires the full quote and confirmation.
- Show an empty state when no visible markets match, loading placeholders while fetching, and a recoverable error with retry. Do not reveal hidden-market names or IDs in counts, error text, search suggestions, or filters.

### Market detail (`/markets/:marketId`)

- Match the supplied market-page layout: a large probability number and YES/NO price bar; a status strip; a responsive chart and order book; an order ticket; and rules/source information.
- Use the server's probability when available. If there is no usable market price, show `—`/“No price yet,” not a made-up 50%. Label probability as a market price/estimate, not a guaranteed forecast.
- The order ticket supports Buy/Sell and YES/NO at a limit price. Buys use a PLAY budget and quick-amount chips (10, 50, 100, and 500 PLAY); sells use whole-share quantity because they reserve shares rather than cash. Display quoted whole shares, average price, fees, immediate cost/proceeds, gross payout if all shares win, and required cash reserve including the fee buffer. Require explicit confirmation of the current quote; refresh it if the book changes, and send its book version so the server rejects a stale confirmation atomically. Until the portfolio step, show the user's open orders on market detail so they can cancel them there. The UI must not call this a “Market” order.
- Show order-book depth and executed-trade history from the existing APIs. Poll at a bounded interval, allow only one in-flight request per resource, pause or slow polling in a background tab, and respect server throttling/`Retry-After`. No scrolling live ticker.
- Show the market rules, primary and fallback sources, scheduled close time, proposal evidence, and resolution/VOID times from lifecycle data. Give timestamps a clear timezone.
- Show **Dispute this proposal** only to a logged-in user with a current nonzero position in that market, while a proposal exists and the server's dispute window is open. Explain the deadline and that the reason is included in the public lifecycle log. The server/database must independently check current holdings and reject ineligible or late disputes; client-side hiding alone is not authorization.

### Real status strip and lifecycle states

`disputed` is a dispute state, not a `market_status`. Display the actual market status (`draft`, `open`, `closed`, `proposed`, `resolved`, `voided`) and a separate dispute label where applicable. For example, an open dispute appears as **Proposed · Disputed**, not as a fabricated market status.

Display the source/evidence and relevant time from the actual lifecycle record: scheduled close, proposal time and dispute-window end, decision time, `resolvedAt`, or `voidedAt`. When a market is voided, label it **VOID / Voided**, show the void reason, source (`proposal`, `dispute`, `timeout`, or `emergency`), void price, and time. Do not present VOID as a YES or NO win.

| UI condition | Required behavior |
|---|---|
| Loading | Accessible skeletons; do not show stale values as current without labeling them. |
| Empty/no trades | Explain there is no price history yet; probability and chart remain unavailable rather than fabricated. |
| Error | Plain-language error, retry, and no success-shaped fallback data. |
| Closed | Keep rules, history, and lifecycle readable; disable new orders and explain that the close time has passed. |
| Disputed | Prominently show the open dispute, proposal, deadline/status, and that trading is unavailable where the server says so. |
| VOID/voided | Show VOID outcome, void record, source/reason/time, and settlement information; disable trading. |

### Public log (`/markets/:marketId/log`)

Show the public event sequence, previous-hash links, event times, and a **Verify chain consistency** action. Explain in plain language that verification detects inconsistency in the data received, but does not establish that the operator never rewrote the database. Stronger tamper evidence requires publishing/anchoring log heads outside the operator's control.

Do not call the log a “proof” without that limitation. Respect the same market-visibility checks and API rate limits as other market reads; keep any server-side log-verification route rate-limited too.

### Portfolio (`/portfolio`)

Show available and reserved PLAY, each market/outcome position, open sell reservations, cost basis, mark, realized and unrealized PnL, and open limit orders with cancel actions. Use self-scoped APIs only. Empty, loading, and error states should explain what is missing without exposing another user's data.

### Admin lifecycle (`/admin`)

Provide a minimal role-protected console using the existing lifecycle operations:

- **Propose resolution:** enter YES/NO/VOID, evidence URL, and notes. For VOID, explain that the existing server derives the settlement price from the market's configured cancellation policy; do not accept a user-selected price.
- **Review dispute:** list open disputes; reject with reasoning or uphold with a selected outcome and reasoning.
- **Emergency VOID:** enter a reason, show the selected market and consequences, and require explicit confirmation before calling the existing operation.

Only show actions to users with the relevant server-assigned roles; every operation must still be rejected server-side for an unauthorized user. Do not provide UI to grant roles or edit/delete public-log history. For the demo, use pre-provisioned role accounts/test fixtures and explain how to sign into them; do not add a bypass or self-service admin signup.

## 5. Design and responsive behavior

- Retain the supplied design tokens: background `#0E0F11`, card `#16181B`, border `#25282D`, text `#ECEDEE`, muted `#8B9097`, YES `#4FC9A0`, NO `#F07A8C`; use Inter for UI and JetBrains Mono for tabular values.
- Keep the probability visually dominant on desktop. Keep the order ticket beside the chart/book on wide screens; on phones stack the question/probability, status, chart, book, rules, and order ticket in a readable order.
- On phone widths, use full-width controls and chips, avoid horizontal page scrolling, keep the current status and PLAY-money label visible, and do not let a sticky trade action obscure the quote or confirmation details.
- Support keyboard operation, visible focus, screen-reader labels for prices/statuses, and non-color status cues. Do not encode YES/NO or success/error by color alone.

## 6. PnL definition

Calculate money in integer cents; do not use floating-point arithmetic for ledger or PnL calculations. Keep positions separate by market and outcome.

- **Cost basis:** weighted-average acquisition cost for the remaining shares of one market/outcome. Each buy adds its principal plus the actual fee paid for that fill. An executed sale removes the weighted-average basis for the shares sold.
- **Realized PnL:** sale proceeds after actual fees, minus the basis removed for those shares. Include settlement/VOID proceeds and the remaining basis when a market settles; do not count an open order as a filled position.
- **Unrealized PnL:** current marked value of remaining shares, minus remaining fee-inclusive basis, and minus an estimated taker fee to exit at the mark. Show the mark and estimated exit fee separately and label this as an estimate; it is not guaranteed proceeds.
- Mark YES at the current YES price and NO at its complement when an M5 price is available. If no reliable mark exists, show PnL as unavailable rather than zero. Round only for display; expose exact integer-cent amounts to calculations.

The M6 position read model should return enough fill/fee and mark data to implement this definition consistently. Add server/API and browser tests with partial fills, partial sells, fees, no-price positions, and final settlement.

## 7. Public-log verification details

The current hash implementation is in `migrations/009_m3_invariants.sql`; it is **not** the simpler concatenation of `sequence`, `event_type`, `actor_id`, payload, and previous hash described in the old proposal.

The database hashes SHA-256 over UTF-8 bytes of the PostgreSQL text representation of a `jsonb_build_object` containing version `1`, market ID, sequence, event type, actor, payload, previous hash, and creation time. The timestamp is formatted in UTC with microsecond precision. The payload is JSONB. PostgreSQL's JSONB text serialization is part of the bytes being hashed, so ordinary browser `JSON.stringify` is not a safe substitute.

For a participant event, the stored `actor_id` is redacted (`NULL`), and the hashed actor is `{kind: "participant", label: "market participant"}`. The browser must use that exact actor object; it must not insert the redacted ID or substitute `{id: null, role: null}`. Other actor forms hash their actual kind, ID, and role.

**M6 implementation requirement:** have the API return a versioned `hashInput` string/bytes generated by the same database-side canonicalization used by the hash function, alongside the entry fields, hash, and previous hash. The browser parses `hashInput` and, **before hashing**, checks that every field matches the entry being displayed: market ID, sequence, event type, actor, payload, previous hash, and creation time. Also check the version and reject missing, extra, malformed, or mismatched fields. Use lossless parsing for 64-bit sequence values; ordinary JavaScript number parsing can silently round large integers. For a participant entry, compare the exact redacted participant actor object, not the underlying identity.

Only after all fields match should WebCrypto hash the exact UTF-8 `hashInput` bytes and verify the entry hash and chain links. Do not independently recreate PostgreSQL JSONB formatting in JavaScript. Keep the participant preimage redacted.

Test vectors must be generated from the real database function and cover participant events with redacted IDs, admin/system actors, nested payloads, Unicode and escaping, numeric values, and microsecond timestamps. Assert browser SHA-256 matches the database entry hash and that changing **each displayed field** (market, sequence, event, actor, payload, previous hash, or time) while keeping the original `hashInput` makes verification fail before hash acceptance. Also test malformed/missing fields and changed chain order/head.

The UI must say that a valid chain is internally consistent, **not externally anchored**. An operator able to rewrite the database and recompute the chain can replace its history; independent anchoring is future work.

## 8. Visibility, privacy, and testing requirements

### Market visibility

- Apply the existing server-side visibility rule to the market list/search and every market-specific polling/read request: detail, book, trades, history, lifecycle, and both public-log read/verification routes.
- Add tests proving a user who cannot see a local market cannot discover its ID/title in lists or search and cannot read its book, trades, history, lifecycle, or log. Also verify the allowed user can read it.
- If an aggregate polling feed is introduced later, filter each included market using the same server-side rule and test that hidden IDs/events never appear. The M6 proposal does not add one.
- Any future SSE implementation must apply visibility to initial subscriptions, each emitted event, and reconnect/replay; add hidden-market and reconnect tests before enabling it.

### API and browser tests

- Cookie security: all mutation methods including PATCH require valid CSRF and Origin; browser responses never expose the authentication token; bearer API tests remain supported.
- Faucet policy: signup/top-up amounts, balance threshold including reservations, UTC daily boundary, fixed grant, idempotency, concurrency, and rate limits.
- Market reads: visibility matrix above, cursor validation/errors, history boundary and bucket limits, throttling, and no cross-user identity/KYC/balance/order/restriction data.
- Orders: limit-only UI and exact quote confirmation; reject stale/changed quotes and disabled/closed/disputed/voided market trading. Test that budgets include actual fee rules and reservations.
- Portfolio/PnL: all fields are scoped to the logged-in user; fee-inclusive cost basis, realized/unrealized values, rounding, and settlement.
- Log verifier: parse `hashInput`, compare every field with the displayed entry, then hash; database-generated vectors, redacted participant actor behavior, malformed inputs, and a mismatch test for every field described above; rate-limit log reads and any server-side verification route.
- Disputes: the button is absent for a user with no current position; the backend rejects a direct dispute request from a user who has only past trade history or no position.
- Lifecycle admin: role enforcement, valid proposal/dispute/decision/VOID transitions, clear errors for invalid or late actions, and idempotent browser retries.
- Playwright journeys: unauthenticated redirect → signup/login → visible market → quote and limit order → portfolio → close/proposal/dispute/settlement or VOID → verify public log. Include phone viewport and empty, loading, error, closed, disputed, and VOID states.

## 9. Delivery order

Each substep has a concrete command or browser action so it can be reviewed on its own.

| Step | Scope | Runnable or clickable acceptance |
|---|---|---|
| 1 | Cookie-auth backend: browser session cookie, CSRF, exact Origin checks, and token non-disclosure. Keep bearer API auth intact. | Run `npm run typecheck`, `npm test`, and `npm run test:fuzz`; the cookie-auth tests cover POST/PUT/PATCH/DELETE and bearer compatibility. |
| 2a | Local-only demo seed with separate creator, resolver, reviewer, compliance, trader, and market-maker accounts and demo-only short dispute windows. | Set `M6_DEMO_SEED_ALLOW_LOCAL=1`, run `npm run demo:m6:seed`, sign in with the printed local-only credentials, and confirm a second run is safe. |
| 2b | Self-scoped positions and open-order read models; current-position dispute eligibility in API/database. | Run `npm test`; query `/v1/me/positions` and `/v1/me/open-orders` as the trader, verify another account cannot be selected, and attempt a dispute with a current position and after selling all shares. |
| 2c | Budget-based limit quote and the requested signup/top-up faucet policy. | Run `npm test`; quote a fixed PLAY budget, then exercise below/at/above threshold and same-day top-up attempts. |
| 2d | Database-produced log `hashInput` and browser field-by-field verifier. | Run `npm test`; open a seeded market log, click **Verify chain consistency**, then run mismatch tests for each displayed field. |
| 2e | Automatic finalization/settlement of undisputed proposals after the dispute window, with deadline locking, retries, and per-market failure isolation. | Run `npm test -- tests/m3-lifecycle.test.ts`; verify no early finalization, an open dispute blocks it, a deadline dispute is rejected consistently, tick/manual races settle once, failures do not block other markets, VOID settles, and `reconcile()` passes. |
| 3 | Login/signup and protected application shell. | Open `/` in a private browser window, confirm redirect to login, sign up, and land in the protected shell. Step 4a adds the market list. |
| 4a | Responsive market list, filters, search, empty/loading/error states. | Sign in as the seeded trader, open `/`, filter/search visible markets, and check the phone viewport. |
| 4b | Market detail reads: probability, bounded chart ranges, order book, sources, status strip, and lifecycle states. | Open each seeded market and confirm the no-trades, closed, disputed, resolved, and VOID views; confirm no `All` range or market images. |
| 4c | Limit-only order ticket, budget chips, exact quote confirmation, stale-quote rejection, and cancel flow. | On an open seeded market, select YES/NO, choose a budget chip, review fee/shares, confirm a limit order, then cancel it from **Your open orders** on market detail. |
| 4d | Position-gated dispute action and lifecycle/status refresh. | As a trader holding shares, open the dispute during the demo window; sign in as a user with no position and confirm the button is absent. |
| 5 | Portfolio and public-log verifier. | Open `/portfolio`, compare fee-inclusive position/PnL values to API test fixtures, and verify a redacted participant log entry in the browser. |
| 6 | Admin lifecycle screens and complete browser journey. | Sign in separately as creator/resolver/reviewer, propose and decide a resolution or VOID, and run the Playwright lifecycle suite. |

No frontend or application changes are included in this proposal revision.
