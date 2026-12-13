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

## Step 7 seeded signup-to-settlement journey

**Done:** Extended the disposable M6 demo-seed integration test: it provisions the accounts through the existing signup flow, creates the demo market and priced book, then drives close → resolution proposal → finalization through existing services. It checks the YES settlement price and the corresponding public lifecycle events. No money, permission, privacy, settlement, or database rules were changed.

**Tested:** Typecheck passed; fast suite passed (17 files, 184 tests); fuzz suite passed (17 files, 184 tests); scale suite passed (1 test). The seeded lifecycle integration uses the test-only database clock and a disposable database.

**Live browser journey:** On a fresh disposable database, signed up a new browser user, verified it through the existing compliance service, bought one YES share using the limit-order ticket, closed the market and proposed YES through the existing lifecycle services, and let the normal tick finalize and settle it. The browser then showed the resolved zero-share position and +0.38 PLAY realized PnL; the public verifier confirmed all five lifecycle entries. The generated test credential stayed in a temporary local file and was deleted during cleanup.

**Additional live dispute journey:** On the disposable HTTP server, the rejected dispute did not auto-finalize during the browser test; the existing tick query excludes proposals with any dispute. The existing authenticated finalize endpoint was then exercised from the browser and settled the proposal at YES/100¢ without changing lifecycle or settlement rules. Public-log verification passed after finalization. Automatic finalization after a decided dispute remains a recorded backend constraint; changing that behavior would require a settlement-logic change and is outside this UI task.

**Tested:** The market, portfolio, and verified public log were checked at 390×844 with no horizontal overflow. Admin-console writes were exercised against live HTTP endpoints at 1366×900 and 390×844; the live signup-to-settlement journey used the normal tick for its undisputed proposal.

**Not tested:** Physical phones or other browser engines.

**Local demo access:** For this work, run `npm run demo:m6:seed` only against an explicitly allowed loopback disposable `praxis_test_*` database (`M6_DEMO_SEED_ALLOW_LOCAL=1`); never point it at `praxis` or `praxis_old`. The fixture handles are `m6demo_resolver` and `m6demo_reviewer`; generated credentials are kept in the ignored `.m6-demo-credentials.json` file and must not be committed.
