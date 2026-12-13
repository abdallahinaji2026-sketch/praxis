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

**Next:** Build role-gated admin lifecycle screens and validate the signup-to-settlement journey.
