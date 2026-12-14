# M6 progress

## Step 4b lifecycle-view verification

**Done:** Verified the closed, disputed, resolved, and VOID market-detail pages. Fixed the VOID timeline so it shows “VOID recorded” without incorrectly labeling the same event “Resolved.” Added regression checks that HTML, JavaScript, and CSS responses are `no-store`.

**Tested:** Real-browser checks at 1366×900 and 390×844; all four pages returned HTTP 200, order entry stayed disabled, and the phone layout had no horizontal overflow. A fresh page reload showed the current order-ticket controls; the isolated test server had no console errors or failed API responses. `npm run typecheck` passed; `npm test` passed (16 files, 174 tests); fuzz passed in four deterministic batches of 50 runs (200 total); `npm run test:scale` passed (1 test).

**Not tested:** Physical phones or other browser engines; the dispute action, portfolio, admin screens, and complete settlement journey remain later steps.

## Login CSRF with stale cookies

**Done:** Reproduced login returning `403 csrf_validation_failed` when a fresh pre-auth CSRF cookie arrived beside an expired session cookie or a session cookie left by another localhost port. Login and signup now bind CSRF to the pre-auth cookie; other mutations, including session rotation, remain session-bound. Origin validation is unchanged.

**Tested:** A regression test confirmed both stale-cookie cases failed before the fix and pass after it; it also confirms the expired session is rejected by `/v1/me` and browser login responses contain no bearer token. Real-browser signup at 1366×900 and login at 390×844 succeeded after a cookie was set on port 3021 and login ran on port 3020; neither view overflowed horizontally. Typecheck passed; `npm test` passed (16 files, 175 tests); fuzz passed in four deterministic batches of 50 runs (200 total); scale passed (1 test).

**Not tested:** Physical phones or other browser engines; no application passwords or session tokens were printed.

## Step 4c order-ticket browser verification

**Done:** Verified quote confirmation, a rapid double click (one order request), safe retry after the server accepted an order but the response was replaced with a retryable failure, stale-quote detection after another tab changed the book, low-balance rejection, and cancellation of a partially filled order. The low-balance screen now shows a generic PLAY message instead of the backend's internal account identifier.

**Tested:** Browser checks at 1366×900 and 390×844; neither viewport had horizontal overflow. The order retry reused the original idempotency key and returned the accepted order without duplicating it. The stale quote was marked and disabled until refresh. The low-balance request was rejected with HTTP 422 and no order was added; cancellation released the remaining reserve. Typecheck passed; `npm test` and fuzz passed (16 files, 176 tests each); scale passed (1 test).

**Not tested:** Physical phones or other browser engines.

## Step 4d position-gated dispute action

**Done:** Added a dispute form to market lifecycle details. It is shown only when the authenticated user's current market position is nonzero, a pending proposal exists, and the dispute deadline has not passed. The form explains that the reason is public, uses the existing cookie-CSRF and idempotent dispute endpoint, and fails closed if the position read is unavailable. The backend remains authoritative for eligibility and deadline checks.

**Tested:** At 1366×900 and 390×844, the action appeared for a position holder and was absent for a user with no position; neither layout had horizontal overflow. Submitting a dispute updated the page to “Proposed · Disputed,” showed the public reason, and disabled trading. Typecheck, `npm test`, and fuzz passed (16 files, 176 tests each); scale passed (1 test).

**Not tested:** Physical phones or other browser engines.

## Step 5 portfolio and public-log verifier

**Done:** Added a self-scoped `/v1/me/portfolio` read model over existing trade legs, share balances, settlements, and M5 marks; no migration or money/permission rule changed. It calculates fee-inclusive weighted-average basis, realized sale and settlement/VOID PnL, complementary YES/NO marks, and estimated exit fees with exact rational cents. Added the responsive portfolio page with PLAY balances, positions, open sell reservations, open-order pagination and cancellation. Added `/markets/:marketId/log`, displaying the public entries and the canonical hash input, plus a browser verifier compiled from the existing canonical TypeScript verifier. The page explicitly says chain consistency is not external anchoring.

**Tested:** API tests cover multiple fills at different prices, a partial sell, actual fees, settlement, VOID proceeds, a missing mark, self-scoping, and attempts to select another user. At 1366×900 and 390×844, the portfolio and log pages had no horizontal overflow. The browser loaded a real redacted-participant log chain, verified all four entries, then rejected a tampered displayed event field (`event_mismatch`). The portfolio browser layout used a disposable fixture response for its new endpoint; the API integration test exercised the real endpoint. Typecheck passed; `npm test` and fuzz passed (17 files, 182 tests); scale passed (1 test).

**Not tested:** Physical phones or other browser engines; portfolio rendering against the live endpoint in the older demo server process.

**Recorded backend constraint for the admin step:** The existing resolution proposal API does not accept a user-selected VOID price; it derives the settlement price from the market's recorded cancellation policy. The UI must explain and use that server-determined price rather than introduce a settlement-rule change.

## Step 6 admin lifecycle console

**Done:** Added `/admin` navigation and a role-gated lifecycle console. A new authenticated `GET /v1/me/admin-roles` read exposes only the current user's assigned roles; it does not accept another user selector or grant roles. Resolver/system accounts can propose a resolution, and dispute-reviewer/system accounts can review open disputes and emergency-VOID eligible markets. Actions use the existing lifecycle APIs, require explicit VOID confirmation, and retain the same idempotency key on retry. Admin writes now use the shared cookie-auth CSRF headers. The emergency VOID selector offers only open/closed markets accepted by the existing lifecycle. VOID explanations state that the server applies the market's configured cancellation policy; no custom price or settlement-rule change was added.

**Tested:** Browser-tested at 1366×900 and 390×844. Fixture-backed browser reads rendered all four sections, confirmed the VOID proposal explanation, submitted proposal/dispute/VOID forms with the expected API paths and idempotency headers, and showed no phone-width overflow. A no-role fixture rendered no action sections. In a live disposable browser session, a resolver proposal succeeded, a trader dispute was filed and rejected by a reviewer, and emergency VOID succeeded for an open market at the server-derived 50¢ price. An initial VOID attempt for a proposed market returned 422 under existing lifecycle rules; the selector was narrowed accordingly. Public-log verification passed after settlement for the disputed market (7 entries) and for the VOID market (3 entries). The role endpoint integration test covers authenticated role results, no-role results, anonymous rejection, and rejecting a cross-user selector.

**Not tested:** Physical phones or other browser engines.

## Step 7 seeded lifecycle integration (historical mixed-path browser run)

**Done:** Extended the disposable M6 demo-seed integration test: it provisions the accounts through the existing signup flow, creates the demo market and priced book, then drives close → resolution proposal → finalization through existing services. It checks the YES settlement price and the corresponding public lifecycle events. No money, permission, privacy, settlement, or database rules were changed.

**Tested:** Typecheck passed; fast suite passed (17 files, 184 tests); fuzz suite passed (17 files, 184 tests); scale suite passed (1 test). The seeded lifecycle integration uses the test-only database clock and a disposable database.

**Earlier mixed-path journey (not qualifying evidence for the requested no-service-call closeout):** On a fresh disposable database, a new user was signed up in the browser, then KYC verification and market close/proposal used compliance/lifecycle services rather than browser screens; the order was placed through the order ticket, and the normal tick finalized and settled the proposal. This demonstrates the underlying service path only. It does not demonstrate a complete browser journey and must not be treated as one.

**Earlier mixed-path dispute check:** On a disposable HTTP server, the rejected dispute did not auto-finalize because the existing tick query excludes proposals with any dispute. An earlier run manually exercised the existing finalize endpoint from the browser. The current closeout rerun below intentionally did not do that; automatic finalization after a decided dispute remains a product gap unless a reviewer-facing control is added or settlement behavior is changed with approval.

**Tested:** The market, portfolio, and verified public log were checked at 390×844 with no horizontal overflow. Admin-console writes were exercised against live HTTP endpoints at 1366×900 and 390×844; the live signup-to-settlement journey used the normal tick for its undisputed proposal.

**Not tested:** Physical phones or other browser engines.

**Local demo access:** For this work, run `npm run demo:m6:seed` only against an explicitly allowed loopback disposable `praxis_test_*` database (`M6_DEMO_SEED_ALLOW_LOCAL=1`); never point it at `praxis` or `praxis_old`. The fixture handles are `m6demo_resolver` and `m6demo_reviewer`; generated credentials are kept in the ignored `.m6-demo-credentials.json` file and must not be committed.

## M6 closeout rerun

**Dispute-form finding:** The missing form was expected deadline/eligibility behavior, not a UI bug. In the eligible case, the market page loaded at `2026-12-13T17:59:51.600Z`, before the proposal's `2026-12-13T18:03:42.728Z` dispute deadline; the account held one YES share and the form appeared. In the expired control, the page loaded at `2026-12-13T18:08:33.859Z`, 203,656 ms after the `2026-12-13T18:05:10.203Z` deadline. The market had resolved at `18:05:13.162Z`, the current-positions response was empty, and the form was absent. No dispute-visibility fix was warranted.

**Live browser coverage:** On a fresh disposable `praxis_test_*` database, signup was completed in the browser and the normal `/v1/me` response showed `kycStatus: unverified`; the page had no KYC/identity control. After seeding, proposal, dispute submission, reviewer rejection, emergency VOID, portfolio, and public-log verification were exercised through the normal UI, without intercepted responses or direct lifecycle-service calls. The disputed proposal remained proposed after rejection; a separate undisputed control market was auto-settled by the normal tick. The public verifier passed for the disputed market (5 entries), the settled control market (5), and the VOID market (3). The reviewer console, trader market page, and portfolio rendered at desktop width; admin, market, and portfolio pages had no horizontal overflow at 390×844. The reviewer page reported no console errors.

**Journey not completed:** The requested signup → KYC → order → close → proposal → dispute → decision → settlement chain could not be completed without bypassing missing product UI. The fresh signup stopped at KYC; the seeded positions were test setup, not an order by that signup account in the browser. A close screen is absent. After a dispute decision, the tick does not finalize disputed proposals and there is no finalize screen; the closeout did not call the finalize endpoint as a workaround.

**Product gaps and proposed fixes (no backend or rule changes made):**
- KYC has an admin `PATCH /v1/admin/users/:userId/kyc` endpoint but no user submission screen/endpoint or reviewer queue/read screen. Add the user-facing submission flow and a privacy-reviewed reviewer queue; any new KYC read endpoint or permission/privacy changes need approval.
- Market close has `POST /v1/markets/:marketId/close` but no close screen. Add a market-creator control using the existing endpoint and its existing role checks.
- Finalization has `POST /v1/markets/:marketId/finalize` but no reviewer screen after a dispute decision; the current tick excludes proposals with disputes. Add a reviewer-facing finalize control using the existing endpoint. Changing automatic settlement behavior is a settlement-rule change and needs approval.

**Portfolio hand calculation:** The live portfolio showed 991.70 PLAY available and 2.10 PLAY reserved. Starting from the 1,000.00 PLAY grant: `1,000.00 − 6.00` (10 YES shares at 60¢ in the seeded market) `− 0.60` (one disputed-market YES share) `− 0.60` (one expired-control YES share) `− 2.10` (open buy reserve: 5 × 40¢ plus 0.10 fee buffer) `+ 1.00` (control-market settlement payout) `= 991.70 PLAY available`. Available plus reserved cash is 993.80 PLAY. The control settlement realized `1.00 − 0.60 − 0.00 actual fees = +0.40 PLAY`. The ten-share holding's unrealized estimate was `5.00 mark − 6.00 basis − 0.18 estimated exit fee = −1.18 PLAY`; the disputed share was `0.60 mark − 0.60 basis − 0.02 estimated exit fee = −0.02 PLAY`. Actual fees paid on the displayed fills were 0.00 PLAY; the 0.10 is an unspent reserve buffer, and the 0.18/0.02 are estimated exit fees. This is not a final post-dispute wallet balance: that position remained unsettled and the open order remained reserved.

**Authorization and validation:** Added an integration test that checks an ordinary user receives `403 admin_role_required` from every `/v1/admin/*` and KYC endpoint, plus the market creator, resolver, and reviewer lifecycle write endpoints. `/v1/me/admin-roles` returns 200 with an empty role list. Typecheck passed; fast tests passed (17 files, 187 tests); fuzz passed (17 files, 187 tests); scale passed (1 test).

**Not tested:** The complete requested browser journey, the signup user's order, KYC, manual market close, post-dispute settlement, physical phones, or other browser engines.

## M6 workflow screens

**Implemented:** Added user residency/KYC submission and status, a compliance-only review queue with only user ID and residency country/region, market close controls for the existing market-creator/system roles, and a manual finalization queue/button under the existing endpoint permissions. No migration or changes to eligibility, settlement, or permission rules were needed. Extended disposable demo seeding so every demo market has executable order books.

**Fixes found during verification:** Decided disputes were omitted from the finalization queue because opening a dispute changes its proposal status from `pending` to `disputed`; the queue now includes both states. The live browser also found that `/kyc` was missing from the protected web-shell routes; added that route and regression coverage.

**Tested:** Full fast suite passed (18 files, 190 tests); scale passed (1 test); fuzz passed in four serial deterministic batches of 50 (200 cases). The protected web-shell tests passed (12 tests), including unauthenticated redirects and authenticated `/kyc` serving. Typecheck and browser JavaScript syntax checks passed. Demo setup and a signup succeeded in a fresh `praxis_test_*` database; that database, the temporary credentials file, and the server were cleaned up.

**Failed / incomplete:** The browser's `/kyc` page continued to display the earlier 404 after the server restart, despite the route regression test passing. A browser interaction was interrupted by active user input. The journey stopped after the first signup; KYC submission/approval, order, close, proposal, dispute, reviewer decision, manual finalization, portfolio/log verification, desktop/phone checks, and final wallet calculations were not completed. No direct service calls were used after demo seeding, and no migration was applied.
