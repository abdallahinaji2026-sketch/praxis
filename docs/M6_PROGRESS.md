# M6 progress

## Step 4b lifecycle-view verification

**Done:** Verified the closed, disputed, resolved, and VOID market-detail pages. Fixed the VOID timeline so it shows “VOID recorded” without incorrectly labeling the same event “Resolved.” Added regression checks that HTML, JavaScript, and CSS responses are `no-store`.

**Tested:** Real-browser checks at 1366×900 and 390×844; all four pages returned HTTP 200, order entry stayed disabled, and the phone layout had no horizontal overflow. A fresh page reload showed the current order-ticket controls; the isolated test server had no console errors or failed API responses. `npm run typecheck` passed; `npm test` passed (16 files, 174 tests); fuzz passed in four deterministic batches of 50 runs (200 total); `npm run test:scale` passed (1 test).

**Not tested:** Physical phones or other browser engines; the dispute action, portfolio, admin screens, and complete settlement journey are later steps. A stale-cookie/CSRF issue observed on an earlier local browser host remains unverified; no authentication behavior was changed.

## Deferred work

**Step 4d — not implemented:** The current-position rule is already enforced by the API and database, with a regression test in `tests/m6-self-read-models.test.ts`. The browser action would file a dispute and can change whether/how a market settles. It is deferred under the instruction not to change money-affecting behavior.

**Step 5 — not implemented:** Portfolio cost basis and PnL are money calculations; the public-log verifier is a tamper/security surface. Both are deferred under the same safety instruction.

**Step 6 — not implemented:** Admin resolution, dispute decisions, and VOID actions can affect settlement and are role-protected. The admin screens and full journey are deferred.

Steps 1 through 4c were already present on `m6-web` before this work. No unrelated implementation work remains in the requested sequence that avoids these money, privacy, and security-sensitive behaviors.
