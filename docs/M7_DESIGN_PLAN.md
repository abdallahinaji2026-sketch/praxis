# M7 Design Plan — Quiet Terminal

Branch: `m7-design` (from merged `main` at `b541eea`). Do not merge as part of this work.
Original design scope: `web/` UI only (plain JS/CSS, no frameworks). The PLAY wallet usability follow-up below adds read-only account views; it keeps the existing ledger, funding policy, CLOB-only trading architecture, auth, permissions, and settlement behavior, and adds no schema migration or AMM.

## Library evaluation

**Approved implementation decisions:** adopt no UI or animation libraries; use plain JavaScript and CSS only. All listed component/gallery sites are visual references only, and their patterns are rebuilt in local CSS rather than copied. The listed animation, graphics, and video tools are evaluation-only and are not shipped.

The license and size columns below describe applicability to PRAXIS, not upstream package facts: no code or assets were reused, and no listed item adds bytes to the app. Upstream license terms and package sizes are not asserted here.

| Item | What it is | Plain-JS fit | License | Size | Decision | Reason |
|---|---|---|---|---|---|---|
| `spell.sh` | React/Tailwind copy-paste component collection (`xxtomm/spell-ui`) | Low — React + Tailwind markup | Not applicable — no source reused | 0 B added to app | reference only | Good restraint on borders and dark surfaces; rebuild ideas in our own CSS, no React copy-paste. |
| `craftwork.design/components` | Marketplace of UI kits and design assets | None — design assets, not runtime code | Not applicable — no assets reused | 0 B added to app | reference only | Visual reference only; copy no assets. |
| `ui.aceternity.com` | React/Next + Tailwind component blocks with animation | Low — React/Tailwind-oriented | Not applicable — no source reused | 0 B added to app | reference only | Borrow only subtle border/glow ideas; implement restrained CSS ourselves. |
| `cult-ui.com` | React/Tailwind component library | Low — React/Tailwind-oriented | Not applicable — no source reused | 0 B added to app | reference only | Useful menu/transition patterns rebuilt locally; no component source copied. |
| `smoothui.dev` | React/shadcn motion primitives and templates | Low — React/Tailwind-oriented | Not applicable — no source reused | 0 B added to app | reference only | Form and micro-interaction ideas only; no runtime dependency. |
| `magicui.design` | React/Tailwind animated component collection | Low — React/Tailwind-oriented | Not applicable — no source reused | 0 B added to app | reference only | Marketing-style effects are too loud for trading UI; borrow at most faint grid/hairline treatments. |
| `github.com/flohoeller/affectui` | React/shadcn AI-agent chat components | Low — React/shadcn-oriented | Not applicable — no source reused | 0 B added to app | skip | Agent/chat domain doesn't map to market, portfolio, or admin screens. |
| `motiondivision/motion` | JavaScript and React animation library | High — includes a vanilla-JS API | Not applicable — no package adopted | 0 B added to app | skip | Native CSS transitions cover the restrained micro-interactions needed here. |
| `juliangarnier/anime` | JavaScript timeline and SVG animation engine | High | Not applicable — no package adopted | 0 B added to app | skip | No timeline/choreography requirement; native CSS covers required motion. |
| `franciscop/ola` | JavaScript value-interpolation helper | High | Not applicable — no package adopted | 0 B added to app | skip | Interpolated values are unnecessary; native CSS and WAAPI are sufficient. |
| `jeremyckahn/shifty` | JavaScript tweening engine | High | Not applicable — no package adopted | 0 B added to app | skip | Low-level tweening is not needed for this interface. |
| `airbnb/lottie-web` | Runtime for Lottie JSON animations | High for JSON animations | Not applicable — no package adopted | 0 B added to app | skip | Runtime and animation assets add complexity without a UI need. |
| `konvajs/konva` | Canvas 2D scene-graph library | High | Not applicable — no package adopted | 0 B added to app | skip | The price history is a simple SVG polyline; a canvas renderer is unnecessary. |
| `jonobr1/two.js` | SVG/canvas/WebGL 2D renderer | High | Not applicable — no package adopted | 0 B added to app | skip | An additional renderer is unnecessary for the current chart. |
| `lume/lume` | Code-driven 3D scene and visual authoring toolkit | n/a — separate visual pipeline | Not applicable — no package adopted | 0 B added to app | skip (marketing check only) | Not needed for app UI or the requested marketing-clip workflow. |
| `mattdesl/gifenc` | Client/Node GIF encoder | n/a — offline clip encoding | Not applicable — no package adopted | 0 B added to app | skip (marketing check only) | Only relevant to offline GIF production; not shipped to the app. |
| `motion-canvas/motion-canvas` | Programmatic video/editor toolkit | n/a — separate editor/render toolchain | Not applicable — no package adopted | 0 B added to app | skip (marketing check only) | Separate authoring stack with no app runtime value. |
| `ManimCommunity/manim` | Python mathematical animation engine | None — Python video toolchain | Not applicable — no package adopted | 0 B added to app | skip (marketing check only) | Out of scope for the web app and not needed for this repo. |
| `remotion-dev/skills` | Agent skill docs/scripts for Remotion video work | None — markdown skills/scripts | Not applicable — no skill adopted | 0 B added to app | skip (marketing check only) | Not app code and not needed for this repo. |

### Measured app asset sizes

Measured from the tracked `main` files and the current `m7-design` working tree using Python `gzip.compress` (level 9, `mtime=0`). JavaScript totals sum the three separately served modules (`app.js`, `order-ticket.js`, and `public-log-verifier.js`); each module is compressed independently before summing.

| Revision | CSS raw | CSS gzip | JavaScript modules raw | JavaScript modules gzip |
|---|---:|---:|---:|---:|
| `main` at `b541eea` | 42,219 B | 7,583 B | 180,432 B | 36,870 B |
| `m7-design` after all screen commits | 75,230 B | 11,441 B | 195,945 B | 38,990 B |
| `m7-design` after UI refinements (`90df206`) | 78,765 B | 11,988 B | 207,133 B | 41,352 B |
| `m7-design` with order-book and portfolio refinements | 79,805 B | 12,140 B | 214,134 B | 43,008 B |
| Change from `main` | +37,586 B | +4,557 B | +33,702 B | +6,138 B |

CSS and JavaScript sizes are source-asset measurements, not transfer sizes after server or proxy compression. Each JavaScript module is gzip-measured independently before summing.

## One-page design plan

**Direction.** Apple-like restraint applied to a prediction-market terminal: deep near-black canvas, fine hairline borders, generous whitespace, one typeface family, one accent colour. Prices and probabilities are the loudest elements; chrome stays quiet. No heavy gradients, glass-card excess, count-up numbers, or decorative motion.

**Tokens.** Canvas `#090a0c`, surface `#111316`, raised `#171a1e`, border `rgba(255,255,255,.08)` (strong `#2b3037`), text `#f4f5f7`, muted `#9ba1aa`, subtle `#7d858f`; accent mint `#66e3b4` (ink `#052319` on filled buttons); NO/neutral ivory `#ece7db`; red `#ff6b6b` reserved only for errors, destructive actions, and losses. Single system-sans stack (`-apple-system, "SF Pro Text", "Segoe UI", system-ui, sans-serif`) with `font-variant-numeric: tabular-nums` — no monospace family and no web-font download. 8-pt spacing rhythm, max width 1240 px, radii 10/14/18 px, borders carry structure instead of shadows. Focus ring: 2 px mint, 2 px offset, everywhere.

**Shell & responsive.** Sticky top bar collapses to two compact rows at ≤760 px: wordmark + balance/logout, then horizontally scrollable nav pills; all existing element IDs and logout IDs stay intact. Mobile-first checks at 390 px, desktop at 1440 px; no page-level horizontal overflow, wide tables scroll inside their own panel. The "PLAY MONEY — no cash value" badge becomes a compact quiet pill.

**Screens / order of work.**
1. **Market detail** (first): full-width probability hero with oversized percentage, question, category/meta, and Yes / No price buttons that prefill at the effective best ask (or clearly labeled estimate fallback; quote invalidated — still requires Get quote → review → confirm). Signature resolution status strip directly below hero: status, dispute state, plain-language summary, close time, primary resolution source, dispute window/deadline, public-log link, accent rail. Below: two-column data grid; left = price history, order book, trades; right = order ticket, open orders, rules, timeline. On phone, trade entry opens in a native bottom-sheet dialog from a fixed action bar.
2. **Market list**: editorial page header, search field, horizontal category filter rail, sort control, rich market cards (status, question, big estimate, YES/NO split price row, YES top-of-book bid/ask and spread, 24h probability-point change when available, close metadata) in a responsive 1/2/3-column grid; skeletons and empty/error states restyled. Historical series remain on market detail; the list does not issue one history request per card.
3. **Order ticket** (dedicated pass): segmented Buy/Sell and YES/NO controls, crisp amount inputs with unit affixes, quick-amount chips (10/50/100/500 PLAY), primary Get quote, receipt-style quote review, prominent stale-quote / book-changed warnings, full-width confirm button. Confirm-before-order and fresh-quote check remain exactly as implemented; states never hidden or delayed by animation.
4. **Login + signup**: split editorial layout on desktop (headline + example market card with probability bar), form card; single column on phone; grant note and password hint highlighted calmly.
5. **KYC**: narrow centered column, 3-step status rail (Details → Review → Verified), status card, clean form fields, visible notices/errors.
6. **Portfolio**: balance hero cards (available/reserved) with explicit allocation/reservation explanations, position cards with tidy metric grids and estimated-PnL labels, open-order rows with safe cancel action, refresh/load-more.
7. **Public log**: ledger-style entries with sequence pill, event title, actor, payload disclosure blocks, hash canonical inputs; verification controls and honesty caveat prominent.
8. **Admin**: calm console layout with section cards, scroll-contained tables, consistent form controls and queues; mobile stacks cleanly.
9. **Error/loading states** across pages unified with the same tokens.

**Motion.** CSS transitions only: restrained press/hover feedback and skeleton treatment. No number tweening, blocking overlays, or delayed content. `prefers-reduced-motion: reduce` disables transitions/animations and smooth scroll while leaving all state changes instantaneous and readable.

**Accessibility & behavior invariants.** Semantic buttons for Yes/No prices, ≥44 px touch targets on phone, visible labels alongside colour, contrast ≥4.5:1 for body text, keyboard reachable controls, `aria-live`/alert regions preserved. Backend, money, auth, permissions, migrations, and settlement untouched. Confirm-before-order, quote refresh, stale-quote disable, idempotency, and error handling stay unchanged.

**Delivery & verification.** Branch `m7-design` (not merged). Each screen has a separate commit and 1440 px + 390 px screenshots under `docs/design/m7/`. Source-asset size measurements above compare `main` at `b541eea` with the completed screen commits.

### Priority usability refinements

- The resolution strip exposes close time, primary source, and the configured dispute window or active proposal deadline. Existing rules and lifecycle panels remain available for the full details.
- Outcome shortcuts distinguish a best available ask from an estimate and prefill only; the user must still request and review a fresh quote before placing an order.
- On phone, the ticket is opened from a fixed trade action bar in a native dialog sheet. It remains keyboard dismissible and does not animate or delay quote/confirm actions.
- Market cards show available YES top-of-book bid/ask, spread, and 24h probability-point movement without adding per-card history requests. The detail page remains the source for full price history.
- Market-list search, category, supported sort, and open/history status filters sync to the URL and restore on browser navigation. The history filter uses existing resolved/voided catalogue statuses. Cards stretch their content rows so footers align across a desktop grid. The existing catalogue API supports `recent`, `closing_soon`, `volume_24h`, and `symbol`; liquidity and “most contested” sorting are not exposed without backend changes.
- Portfolio balances explain what is available versus reserved, and unrealized PnL is explicitly marked as an estimate.
- Follow-up screenshots: `priority-market-detail-1440.png`, `priority-market-detail-390.png`, `priority-order-sheet-390.png`, `priority-market-list-1440.png`, `priority-market-list-390.png`, `priority-portfolio-1440.png`, and `priority-portfolio-390.png` in `docs/design/m7/`.

**Validation results.** After the priority UI refinements, `node --check web/app.js`, `npm run typecheck`, and `git diff --check` passed. Playwright verification against an isolated mock API confirmed that search, category, sort, and open/history filters update and restore from the URL; the history filter showed resolved results, and back navigation restored the selected filter. No horizontal overflow was measured at 390 px or 1440 px. The screenshots use mock market data and do not represent a database-backed journey.

### Order-book and portfolio additions

- The market detail book renders cumulative depth bars for existing bid/ask levels; open orders retain the existing cancel endpoint and now have specific accessible cancel names. No API or trading behavior changed.
- Portfolio now offers a client-side CSV download for available/reserved balances, positions, and open orders, with formula-safe text fields. Its summary reports open-position count and exact aggregate realized PnL; unrealized PnL remains labeled as an estimate.
- A Brier score is intentionally not shown: the current API does not expose a user's forecast history. Scoring market prices or fills as personal forecasts would be misleading, and adding forecast storage would cross the UI-only scope.
- Real-browser screenshots are in `docs/design/m7/`: `browser-order-book-open-orders-390.png`, `browser-order-book-open-orders-1440.png`, `browser-portfolio-export-390.png`, `browser-portfolio-export-1440.png`, `browser-public-verifier-390.png`, and `browser-public-verifier-1440.png`.

### Browser journey, accessibility, and demo setup

The Playwright Chromium journey (`npm run test:e2e`) exercises signup/session, KYC submission, market search/filtering, order quote/review/placement, open-order cancellation, portfolio CSV download, market resolution, settled portfolio state, and public-log verification in a real browser. It creates a unique `praxis_test_*` database, applies migrations and test fixtures, starts an in-process server on an available localhost port, and drops only that test database during cleanup. It does not write to `praxis` or `praxis_old`. Signup passwords are random, held in memory, and never printed; Playwright failure screenshots and traces are disabled.

On Windows, start the dedicated Postgres service, install the browser once, then run:

```powershell
docker compose up -d db
npm install
npx playwright install chromium
npm run test:e2e
```

Set `$env:UPDATE_M7_SCREENSHOTS = "1"` before `npm run test:e2e` to regenerate the six browser screenshots. The browser test checks no horizontal overflow on the market list, market detail, portfolio, and public verifier at 390 px and 1440 px; it checks keyboard focus visibility, the 2 px focus outline, accessible cumulative-depth labels, and the named cancel action. Download assertions verify the portfolio CSV contents.

For an interactive local demo, set a free port and run `npm run demo:m6:fresh`; it creates a uniquely named `praxis_test_*` database, migrates it, seeds realistic markets and demo accounts, then serves the app until Ctrl+C. It prints only the URL and seeded handles. Passwords are written to the ignored `.m6-demo-credentials.json` file and are never printed. Stop the server, then run `npm run demo:m6:clean` to drop only the database recorded in the ignored `.m6-demo-state.json`. Both commands restrict database connections to loopback and never connect to `praxis` or `praxis_old`.

```powershell
$env:M6_DEMO_PORT = "3211"
npm run demo:m6:fresh
# Press Ctrl+C to stop the server, then:
npm run demo:m6:clean
```

The browser journey remains the safe automated path: fixtures disclose fictional PLAY balances and use their own isolated test database. The legacy `npm run demo:m6:seed` is not used here because it is restricted to the `praxis` database; do not run it for this isolated verification.

`.gitattributes` enforces LF for the verifier source, served verifier, and related tests; the shell test compares generated and served verifier text after newline normalization.

`tests/m7-signup-settlement.test.ts` complements the browser journey with an HTTP-level cookie-auth flow through signup, KYC approval, a YES/NO trade, market close, resolution proposal, scheduled settlement, and the user's settled portfolio and payout. It uses Fastify `server.inject` and the scheduler in the unique `praxis_test_*` database harness.

### Final release verification

On code commit `d28cff1`, all checks passed: `npm run typecheck`; `npm test` (195 tests); `npm run test:fuzz` (195 tests); `npm run test:scale` (1 test); and `npm run test:e2e` (1 browser journey, including settled portfolio verification). The browser run also verified zero horizontal overflow at 390 px and 1440 px on the market list, market detail, portfolio, and public verifier; keyboard focus styling and accessible labels passed. Desktop and phone screenshots were visually inspected. No test failures.

The interactive demo was started on `http://localhost:3211`; `/health` returned `PLAY`, the homepage returned 200, and a headless Chromium login with the seeded trader rendered all three sample markets and the play-money disclosure. The server is being left running for manual testing. Not yet tested: `npm run demo:m6:clean` (run it after stopping the server). A Brier score is not available without user forecast-history data.

### Resume session verification (branch `m7-design`, after `770d0f3`)

Screens reviewed in a real headless Chromium at 1440 px and 390 px against the isolated `praxis_test_ca324151e49a410c` database: login, signup, market list, market detail, order ticket (including the phone bottom-sheet dialog), portfolio, public log, admin, and KYC. All 24 captures reported zero horizontal overflow, zero page errors, and zero unexpected HTTP errors. One design fix landed: the KYC status rail now marks the active step (`aria-current="step"` with a filled accent marker) instead of showing three identical checks. The phone order-ticket dialog was verified to open as a modal, move focus to the limit-price input, close on Escape with focus returned to the trigger button, and complete a quote → review flow without overflow. The play-money label is visible on every screen at both widths.

Final asset sizes: CSS 80,030 B raw / 12,187 B gzip; JavaScript modules 214,173 B raw / 43,058 B gzip (vs `main` at `b541eea`: 42,219 / 7,583 and 180,432 / 36,870).

Checks run in this session, all passing: `npm run typecheck`; `npm test` (195 tests); `npm run test:fuzz` (195 tests); `npm run test:scale` (1 test); `npm run test:e2e` (1 browser journey covering signup, KYC submission and approval, order quote/placement, portfolio export, market resolution, settled portfolio state, and public-log verification). Desktop and phone screenshots for every screen are stored in `docs/m7-screenshots/`. Not tested in this session: the `rejected` KYC state in a browser, `npm run demo:m6:clean`, and assistive-technology interaction beyond keyboard/focus checks. No animation library was added; motion remains CSS-only.

### UX audit and easing pass (`ed91fc3`)

A Playwright audit of all screens at 1440 px and 390 px checked contrast, touch-target sizes, form labels, heading order, live regions, keyboard focus and transition tokens. Result: zero contrast failures, zero unlabeled controls (the admin fields use implicit label wrapping), zero heading-order skips, and one `h1` per screen. Changes made:

- Added a "Skip to content" link (first tab stop, focuses `<main id="main-content">`) and marked each screen's `<main>` as the skip target.
- Unified keyboard focus: form inputs, search, order-ticket fields, dispute textarea and admin controls now use the same 2 px mint outline with 2 px offset as buttons and links, replacing the fainter glow-only treatment.
- Raised phone touch targets on the most-used controls: header nav 38 px, logout/search/filter chips 40 px, chart range buttons 38 px, back/verify/cancel controls and source links 36–40 px.
- Portfolio position metrics now use two columns at 390 px, shortening the phone page; the four summary hero cards stay single-column so large values do not wrap.
- Added `--ease-out: cubic-bezier(0.16, 1, 0.3, 1)` for the 220 ms entrance reveal; all other transitions stay on `--ease`. No animation library was added, and `prefers-reduced-motion` still disables transitions, animations and transforms.

### PLAY wallet usability follow-up

- The signed-in header now shows ledger-backed available and reserved PLAY on market, detail, portfolio, KYC, admin, help, and authenticated public-log pages. It refreshes after account actions and polls while the page is visible.
- Signup displays the server-returned PLAY grant before continuing to the app, without storing it in browser storage. Portfolio activity reads grants and settlements from the cash ledger, orders from order events, and fills from executed trade legs; it does not calculate or store another balance.
- “Get more PLAY” posts only to the existing ledger faucet endpoint. `/v1/me/wallet` now explains eligibility using the existing daily grant, deposit permission, and under-50-PLAY total-balance rules; rate-limit responses surface their retry time.
- The database-backed HTTP and Chromium journeys verify signup grant, KYC, buy/cancel reserved-balance changes, and a resolved settlement balance change. Generated screenshots include `docs/design/m7/browser-play-grant-confirmation-390.png`, `browser-play-wallet-signup-390.png`, `browser-play-wallet-order-390.png`, and `browser-play-wallet-settled-390.png`.

Final asset sizes after `ed91fc3`: CSS 81,621 B raw / 12,441 B gzip; JavaScript modules 214,461 B raw / 43,121 B gzip; `web/index.html` 907 B. Re-verified after the pass: `npm run typecheck`; `npm test` (195 passed); `npm run test:fuzz` (195 passed); `npm run test:scale` (1 passed); `npm run test:e2e` (1 browser journey passed). All 24 screenshot captures reported zero horizontal overflow, zero page errors and zero unexpected HTTP errors; screenshots in `docs/m7-screenshots/` were refreshed for the changed phone layouts.

### Session verification (`1f3da98`)

The pending PLAY wallet work was reviewed as a diff, then committed as `1f3da98` after re-verification in this session: `npm run typecheck` passed; the full vitest suite (19 files, 197 tests, including the database-backed signup-to-settlement HTTP journey asserting the signup grant, faucet eligibility fields, activity ledger rows for order/fill/settlement, and settled balance growth) passed; and the Playwright Chromium journey (`npm run test:e2e`) passed against its isolated `praxis_test_*` database with no fake or intercepted data — signup, signup grant notice, KYC submit/approval, order placement changing reserved balance, cancellation releasing it, settlement increasing available balance, PLAY activity rows, and public-log verification all asserted in a real browser. PLAY wallet screenshots were regenerated during the run (`browser-play-grant-confirmation-390.png`, `browser-play-wallet-signup-390.png`, `browser-play-wallet-order-390.png`, `browser-play-wallet-settled-390.png`).

Still not exercised in this session: a manual interactive demo run (`npm run demo:m6:fresh`) against a locally served instance, full-width (1440 px) recaptures of the four new PLAY screenshots (the journey captures them at 390 px), and assistive-technology testing beyond keyboard/focus checks. No money, matching, or settlement logic was modified for design; the only backend additions are the read-only `/v1/me/activity` endpoint, faucet eligibility fields on the existing wallet response, and reuse of the existing `SELF_SERVICE_FAUCET_BALANCE_CAP_CENTS` constant.

### Before/after screenshot review and fresh demo journey

Every screen was captured at 390 px and 1440 px from `main` at `b541eea` (separate detached worktree with its own junctioned `node_modules`, its own disposable `praxis_test_m6demo_*` database on port 3212, cleaned afterwards) and from `m7-design` (port 3211). The result is 33 before screenshots in `docs/design/m7/shots-before/` and 40 after screenshots in `docs/design/m7/shots/`, combined side by side in `docs/design/m7/before-after.html` (20 screens × 2 widths). Seven before slots are marked "Not available on main" because those states did not exist there: signed-in and anonymous help (×2 widths), anonymous public log (×2 widths), and the 390 px order-ticket dialog (main had no mobile ticket dock; its ticket was inline). The comparison page was verified in Chromium: 73 images loaded, 0 broken, 7 expected placeholders, no horizontal overflow, no console errors.

Capture and page-build scripts: `scripts/capture-m7-shots.mjs` (login, signup, market list/detail, order ticket, public log, portfolio, KYC, admin, help, anonymous screens, route-intercepted loading/empty/error states, fresh-signup empty portfolio, and KYC pending/rejected through the real compliance admin flow) and `scripts/build-m7-compare.mjs`. Loading and error shots use Playwright request interception; everything else runs against the real demo server and database.

Visual problems found while opening every screenshot and fixed in this pass:

- The signed-in desktop header (761 px and wider) overflowed and overlapped at 1440 px: wallet balances, "Get more PLAY", and the faucet explanation collided with the nav and search. Signed-in headers now use a two-row grid: brand, search, nav, PLAY label, handle, and logout on row one; a full-width wallet row (Available / Reserved, "Get more PLAY", and status) on row two. Public headers and the stacked phone header keep their existing layout, and there is no horizontal overflow at 390 px or 1440 px.
- The signed-in help page still showed anonymous "Log in" and "Create an account" calls to action in Next steps. It now shows "Browse markets" and "Open portfolio" with signed-in copy.
- The KYC progress rail labelled its first completed step "Not submitted" (so a verified account showed "✓ Not submitted"). Step labels are now "Details → Review → Verified" while the status card still reads "Not submitted" when unverified.

Fresh demo journey (`M6_DEMO_PORT=3211 npm run demo:m6:fresh`, disposable database `praxis_test_m6demo_1a5eca11ceeb4a92bd7fcd3be4dc8426`): an 18-step Playwright click-through passed with zero console errors, zero page errors, and zero unexpected HTTP errors. It covered the anonymous login gate and public help, anonymous public-log chain verification, seeded-trader header wallet matching portfolio balances (975.70 available / 6.30 reserved), portfolio privacy toggle (header and cards), sell-at-best-bid prefill, non-admin boundary, signed-in help links, 390 px overflow checks, signup → 1,000.00 PLAY grant and capped faucet explanation, fresh portfolio/PLAY activity, KYC submit → pending, buy order quote → confirm (2 resting shares) → cancel releasing reserved PLAY back to 1,000.00, compliance rejection in the admin console, applicant edit/resubmit, and compliance approval → verified. The server was then stopped and `npm run demo:m6:clean` dropped only the recorded demo database.

Checks after these changes, all passing: `node --check web/app.js`; `npm run typecheck`; `npm test` (19 files, 197 tests); `npm run test:fuzz` (19 files, 197 tests); `npm run test:scale` (1 test); `npm run test:e2e` (1 browser journey).

Still untested: screen-reader/assistive-technology interaction beyond keyboard, focus, and automated accessibility checks; a successful "Get more PLAY" grant clicked in the browser (every demo and fresh signup account starts at 1,000 PLAY, above the 50 PLAY balance cap, so the button is correctly disabled with the cap explanation; the faucet endpoint and policy are covered by the HTTP tests); browsers other than Chromium and real devices beyond viewport emulation; and a human visual review of the before/after page (every PNG was opened and inspected by the agent). `main` is untouched and `m7-design` is not merged.
