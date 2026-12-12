# M6 Frontend Proposal: Playable Play-Money Web Application

**Status:** Proposal only. No code written for M6. Approval gate document.  
**Scope Owner:** PRAXIS Frontend & Supporting Realtime APIs. Play money (`PLAY`) only.  
**Reference Designs:** `docs/design/Market page.png`, `docs/design/Market list.png`

---

## 1. Executive Summary & Objective

Milestone 5 established the read architecture for PRAXIS:
- Category/tag-filtered market catalogue with stable cursor pagination;
- Real-time implied probability derived from the effective executable book midpoint;
- Zero-leak executed trade price history with documented time buckets;
- Side-effect-free, exact-matching quote engine (`POST /v1/markets/:marketId/quote`);
- Cryptographically verifiable public resolution log (`GET /v1/markets/:marketId/log` and `/verify`).

**Milestone 6 (M6)** introduces a fully playable, responsive, dark-mode play-money web application running directly against the PRAXIS backend APIs. It turns the M5 engine into an interactive prediction market experience where users can discover markets, inspect live depth and trade history, evaluate indicative quotes, execute trades with instant feedback, track their portfolio, and inspect cryptographic resolution proofs.

Per specifications, this proposal outlines:
1. Stack choice and rationale;
2. Comprehensive list of backend API gaps and proposed contracts;
3. Screen list in build order, beginning with the **Market Detail Page**;
4. Concrete design for exposing the **Public Resolution Log as visible cryptographic proof**;
5. Rigorous testing plan (API tests and Playwright end-to-end flows);
6. Step-by-step estimated delivery schedule where every milestone ends in a clickable demo.

---

## 2. Technology Stack Choice & Rationale

| Layer | Selection | Justification |
| :--- | :--- | :--- |
| **Framework & Build** | **Vite + React 19 + TypeScript** | Instant HMR development cycles, minimal overhead, small bundle footprint. Fast build times and native ESM output. No unnecessary SSR server tier needed for this play-money application. |
| **Styling & Theme** | **Tailwind CSS v4 + Radix UI Primitives** | Matches the dark financial terminal aesthetics shown in `docs/design/Market page.png` and `docs/design/Market list.png` (deep slate `#0c0e14`, vibrant mint `#00d084` for YES/bids, neon coral `#ff4d6a` for NO/asks, crisp typography). Headless, accessible primitives for popovers, tooltips, dialogs, and tabs. |
| **State & Server Sync** | **TanStack Query (React Query v5)** | Declarative server state management, query caching, background polling, automatic stale-while-revalidate, and effortless integration with Server-Sent Events (SSE) for live market updates. |
| **Charts** | **Lightweight Charts (TradingView) / Custom SVG** | High-performance Canvas/SVG charting that renders crisp probability curves (`1D`, `7D`, `1M`, `All`) with responsive crosshairs and zero layout shift. Matches the smooth YES probability line in `Market page.png`. |
| **Icons & Micro-animations** | **Lucide React** | Lightweight, clean icon set matching modern trading interfaces (arrows, shields, external links, indicators). |
| **E2E Testing** | **Playwright Test** | Fast, cross-browser browser automation with built-in tracing, video capture, and robust waiting strategies for asynchronous quote updates, order execution, and settlement flows. |

### Why Not Next.js or Remix?
PRAXIS already has a high-performance Fastify backend service in TypeScript running on Node. Adding a Node-based SSR framework (like Next.js) would introduce a second server tier, redundant routing, and session synchronization complexity. A client-side SPA served directly or statically proxied by Fastify keeps architecture simple: **one backend server, one REST/SSE API, one static frontend bundle**.

---

## 3. API Gaps & Supporting Endpoints

While M5 provides robust discovery, read models, history, quotes, and admin queries, a client application requires endpoints for user portfolio tracking, open order management, live streaming, and self-service onboarding.

### 3.1 Portfolio & Position Aggregation (`GET /v1/me/positions`)
* **Current state:** `GET /v1/markets/:marketId/positions` only returns positions for a single specified market.
* **Gap:** The user cannot view their total positions, market breakdown, cost basis, or unrealized PnL without querying every market individually.
* **Proposed Route:** `GET /v1/me/positions`
  * **Auth:** Authenticated user session.
  * **Response:**
    ```json
    {
      "positions": [
        {
          "marketId": "uuid",
          "symbol": "US-FED-26DEC",
          "question": "Will the Fed cut rates at the December 2026 meeting?",
          "status": "open",
          "closeTime": "2026-12-16T19:00:00Z",
          "outcome": "YES",
          "balanceShares": "158",
          "currentPriceCents": 62,
          "currentValueCents": "9796",
          "costBasisCents": "10000",
          "unrealizedPnlCents": "-204",
          "claimablePayoutCents": "0"
        }
      ],
      "totals": {
        "investedCents": "10000",
        "currentValueCents": "9796",
        "unrealizedPnlCents": "-204"
      }
    }
    ```

### 3.2 User Order Management (`GET /v1/me/orders`)
* **Current state:** M2/M4 provides `POST /v1/orders` and `POST /v1/orders/:orderId/cancel`. There is no authenticated endpoint to list the current user's resting orders across markets.
* **Gap:** The UI cannot display an "Open Orders" tab or allow users to cancel active limit orders without storing IDs client-side.
* **Proposed Route:** `GET /v1/me/orders?status=open,partially_filled&marketId=...&limit=25`
  * **Auth:** Authenticated user session.
  * **Response:** Cursor-paginated list of orders with `id`, `marketId`, `symbol`, `side`, `outcome`, `priceCents`, `initialQuantity`, `remainingQuantity`, `status`, `createdAt`.

### 3.3 Real-Time Updates via Server-Sent Events (SSE) (`GET /v1/events`)
* **Current state:** Clients must poll `GET /v1/markets/:marketId`, `GET /v1/markets/:marketId/book`, and `GET /v1/me/wallet`.
* **Gap:** Order book updates, trade executions, and market status transitions feel sluggish when polled; polling also creates unnecessary database read traffic.
* **Proposed SSE Route:** `GET /v1/events?channels=market:{marketId},user`
  * **Protocol:** Server-Sent Events (HTTP text/event-stream), multiplexed over HTTP/1.1 or HTTP/2.
  * **Events Emitted:**
    * `book_update`: `{ marketId, bookVersion, bestBidCents, bestAskCents, impliedProbabilityBps, depth }`
    * `trade_executed`: `{ marketId, tradeId, at, priceCents, outcome, quantity, takerOutcome }`
    * `lifecycle_transition`: `{ marketId, status, closeTime, resolvedAt, resolution }`
    * `user_order_fill`: `{ orderId, marketId, filledQuantity, remainingQuantity, feeCents }`
    * `user_balance`: `{ availableCents, reservedCents }`
  * **Reconnection:** Standard `Last-Event-ID` tracking for message deduplication. Graceful fallback to TanStack Query polling (every 3 seconds) if SSE connection fails or disconnects.

### 3.4 Self-Service Play-Money Faucet (`POST /v1/me/faucet`)
* **Current state:** `POST /v1/ledger/faucet-grants` is an internal ledger route.
* **Gap:** New play-money users need an explicit onboarding button to request an initial `1,000.00 PLAY` or claim daily replenishment if their balance runs dry.
* **Proposed Route:** `POST /v1/me/faucet`
  * **Auth:** Authenticated user session.
  * **Rules:** Grants `100,000` cents (`1,000.00 PLAY`) up to once per 24 hours per account if available cash is below `50.00 PLAY`.

### 3.5 Global Platform Activity Feed (`GET /v1/activity`)
* **Current state:** Trades are only listed per market (`GET /v1/markets/:marketId/trades`).
* **Gap:** The home page "Trending / Hot Topics" sidebar needs recent platform-wide trades to calculate 24h category velocity and show live activity ticker.
* **Proposed Route:** `GET /v1/activity?limit=20`
  * Returns recent anonymized executed trades across all public markets.

---

## 4. Screen List & Build Order

Following the requirement to prioritize the **Market Detail Page**, the build order is structured around the primary decision-and-action center first, followed by discovery, proof verification, portfolio management, and authentication.

```mermaid
flowchart TD
    S1["Screen 1: Market Detail Page<br/>(Core Trading & Quotes)"] --> S2["Screen 2: Market Discovery / Home<br/>(Browse, Search, Filter)"]
    S2 --> S3["Screen 3: Public Resolution Log<br/>(Cryptographic Proof Viewer)"]
    S3 --> S4["Screen 4: Portfolio & Wallet<br/>(Positions, PnL, Open Orders)"]
    S4 --> S5["Screen 5: Auth & Faucet Modal<br/>(Signup, Login, Play Grant)"]
```

---

### Screen 1: Market Detail Page (`/markets/:marketId`) — BUILD FIRST
*Direct visual reference: `docs/design/Market page.png`*

The centerpiece of the entire application. Designed for immediate comprehension of odds, executable depth, and risk.

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ PRAXIS   [Search markets...                 ]                Markets   Portfolio   1,000.00 PLAY │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ MACRO • FOMC • US-FED-26DEC                                                                      │
│ Will the Fed cut rates at the December 2026 meeting?                       62% chance YES        │
│ [• Open] [Closed] [Proposed] [Dispute window] [Resolved]             [YES 62%   ][   NO 38%]     │
│ Closes Dec 16, 2026   24h volume 1,240,500 PLAY   Spread 1¢      Public resolution log: proof ↗  │
├────────────────────────────────────────────────────────┬─────────────────────────────────────────┤
│ YES probability                         1D 7D 1M All   │ [Buy] [Sell]                            │
│ ┌────────────────────────────────────────────────────┐ │ [  Yes 63¢  ]       [  No 38¢  ]        │
│ │                     /\                             │ │ Market · Limit                          │
│ │  \                 /  \             /─────────     │ │ Amount                      Avail 1,000 │
│ │   \──/\           /    \───────────/               │ │ [ 100.00                               ] │
│ └────────────────────────────────────────────────────┘ │ [+10]  [+50]  [+100]  [+500]            │
│                                                        │ ─────────────────────────────────────── │
│ Order book                            YES · price in ¢ │ Average price                     63.2¢ │
│ Ask                            65               14,200 │ Shares                              158 │
│ Ask                            64                9,150 │ Fee                           0.00 PLAY │
│ Ask                            63                5,840 │ Total cost                  100.00 PLAY │
│ ────────────────────────────────────────────────────── │ Max payout                  158.00 PLAY │
│ Last trade                     62¢                     │ Profit if YES                +58.00 PLAY│
│ ────────────────────────────────────────────────────── │ ┌─────────────────────────────────────┐ │
│ Bid                            62                7,920 │ │              Buy YES                │ │
│ Bid                            61               12,850 │ └─────────────────────────────────────┘ │
│ Bid                            60               18,400 │ "This quote is exact for current book.  │
│                                                        │ If book moves, you confirm new price."  │
│ Rules and sources                                      └─────────────────────────────────────────┘
│ Resolves YES if FOMC lowers target range by at least 25 bps. Otherwise NO.                       │
│ SOURCE: Federal Reserve Board, official statement    CLOSE TIME: Dec 16, 2026, 2:00 PM EST       │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

#### Components & Behaviors:
1. **Header & Context:**
   - Category and tag pills (`MACRO • FOMC • US-FED-26DEC`).
   - Market question in bold header typography.
   - **Lifecycle Status Bar:** Horizontal pill sequence (`Open`, `Closed`, `Proposed`, `Dispute window`, `Resolved`) reflecting `status`, with active phase highlighted in green dot/pill.
   - **Key Metrics:** Close time (with humanized countdown), 24h executed volume (`PLAY`), best spread.
   - **Odds Display:** Large `62% chance YES` with segmented dual probability bar (YES green vs. NO red).
   - **Public Proof Link:** Prominent clickable link with external icon: *"Public resolution log: every step hash-chained ↗"*.
2. **Chart Widget:**
   - Interactive historical probability line chart driven by `GET /v1/markets/:id/history`.
   - Time window selectors (`1D`, `7D`, `1M`, `All`) switching buckets (`1m`, `5m`, `1h`, `1d`).
   - Crosshair showing exact timestamp and last executed price.
3. **Effective Order Book Ladder:**
   - Real-time bids and asks from `pricing.book` (capped at 20 levels).
   - Relative depth background bars proportional to total volume at each price level.
   - Prominent divider showing `Last trade 62¢` with price and spread indicator.
4. **Interactive Trade Slip / Quote Widget:**
   - `Buy` vs. `Sell` tabs.
   - Outcome toggle: `Yes 63¢` (mint accent) vs. `No 38¢` (coral accent).
   - Execution mode: `Market` (fill immediate book) or `Limit` (custom price).
   - Amount input with quick-add chips (`+10`, `+50`, `+100`, `+500`).
   - **Live Quote Engine Integration:** Debounced call to `POST /v1/markets/:id/quote` on every keystroke:
     - Calculates exact `Average price`, `Shares`, `Fee`, `Total cost`, `Max payout`, and `Profit if YES`.
     - Warns if quote has partial fills or if residual would rest on book.
   - Single-click action button (`Buy YES` / `Buy NO`).
   - Immediate feedback with trade confirmation toast and balance update.
5. **Rules & Sources Card:**
   - Explicit primary and fallback source links.
   - Tie-break, postponement, and cancellation void rules from `market_specs`.

---

### Screen 2: Market Discovery & Home Page (`/` or `/markets`)
*Direct visual reference: `docs/design/Market list.png`*

The entry point for exploring active prediction markets, identifying market momentum, and understanding market integrity.

#### Components:
1. **Top Navigation Bar:**
   - PRAXIS logo.
   - Global search bar with autocomplete across symbols, questions, and tags.
   - Quick navigation: `Markets`, `Portfolio`.
   - User wallet balance pill: `1,000.00 PLAY` with quick-faucet reload popover.
2. **Taxonomy Navigation Tabs:**
   - `Trending`, `New`, `Politics`, `Economy`, `Crypto`, `Tech`, `Sports`, `Elections`, `Culture`.
   - Driven by `GET /v1/categories` and `GET /v1/tags`.
3. **Market List Grid/Table:**
   - Filterable by Status (`Open`, `Closed`, `Resolved`).
   - Sortable dropdown: `24h volume` (default), `Closing soon`, `Recent`, `Symbol`.
   - Each row/card displays:
     - Full question and symbol.
     - 24h volume formatted with `PLAY` denomination and close date.
     - Implied probability percentage in large typography (or `—` / `No price yet` if no trades/book exist).
     - Direct quick-action quote buttons (`Yes 63¢`, `No 38¢`) that open the market with outcome pre-selected.
   - Keyset infinite scroll / "Load more" using `nextCursor`.
4. **Right Sidebar Widgets:**
   - **Hot Topics Card:** Highest-volume tag categories (e.g., `Fed: 1.2M PLAY`, `Crypto: 864K PLAY`, `Tech: 412K PLAY`).
   - **"How markets resolve" Card:** Explanatory callout: *"Every step is written to a public, hash-chained log. Nobody, including PRAXIS, can change it afterwards."* with direct link to explanation modal.

---

### Screen 3: Public Resolution Log & Cryptographic Proof Viewer (`/markets/:marketId/log`)
*Visible Proof of PRAXIS Invariant Architecture*

The public resolution log is PRAXIS's defining integrity mechanism: every proposal, dispute, finalization, and settlement is written to an immutable, hash-chained ledger. The UI must turn this backend cryptographic feature into an intuitive, accessible visual proof.

#### UX & Visual Presentation:
1. **Interactive Hash-Chain Timeline:**
   - Vertical timeline visualization of `public_log_entries`:
     - **Node 1 (`market.opened`):** Genesis sequence `#1`, timestamp, market creator bot ID, initial spec snapshot hash.
     - **Node 2 (`market.closed`):** System close triggered by `close_time`.
     - **Node 3 (`resolution.proposed`):** Resolver bot outcome proposal (`YES` / `NO`), evidence URL link, proposal rationale.
     - **Node 4 (`dispute.opened` or `dispute.bypassed`):** Dispute window status and reviewer actions.
     - **Node 5 (`market.finalized` / `market.settled`):** Final payout settlement execution and cleared collateral.
2. **Cryptographic Link Visualization:**
   - Between each node, a stylized chain link showing `previous_hash` connecting into the current entry's `entry_hash`.
   - Hovering over a hash highlights the source fields (actor, event, payload) that produced it.
3. **One-Click In-Browser Verification Button:**
   - Prominent **"Verify Cryptographic Chain"** button.
   - When clicked, a browser WebCrypto runner executes client-side:
     - Fetches all log entries via `GET /v1/markets/:id/log?limit=500`.
     - Recomputes SHA-256 over canonical JSON payloads in the browser JS thread.
     - Reconstructs the hash chain from sequence `1` to `headSequence`.
     - Compares calculated hashes with recorded `entry_hash` and matches against `/v1/markets/:id/log/verify`.
   - Animates a green verification shield: **"Cryptographically Verified: All 5 log entries are unaltered and sequence-continuous"**.

---

### Screen 4: User Portfolio & Orders (`/portfolio`)
*Tracking Holdings, Open Orders, and Performance*

#### Components:
1. **Portfolio Summary Ribbon:**
   - Available cash (`PLAY`), Reserved cash in open orders, Total portfolio value.
   - Realized and unrealized PnL with percentage change.
   - Claim Winnings button (active when resolved markets have unclaimed share balances).
2. **Positions Tab:**
   - Table of active positions across markets:
     - Market question and symbol.
     - Outcome held (`YES` or `NO`).
     - Number of shares owned.
     - Average entry price vs. current market probability.
     - Current value (`shares * currentPrice`).
     - Unrealized return (`+58.00 PLAY (+58%)`).
     - One-click "Trade / Close" button linking to trading widget.
3. **Open Orders Tab:**
   - Table of all resting limit orders (`status IN ('open', 'partially_filled')`):
     - Date placed, market symbol, side (`Buy`/`Sell`), outcome, limit price, filled/total quantity.
     - One-click `Cancel` button calling `POST /v1/orders/:orderId/cancel` with immediate row update.
4. **Settled History Tab:**
   - Historical ledger of settled positions and payout credits.

---

### Screen 5: Authentication & Faucet Modal
*Frictionless Play-Money Onboarding*

#### Components:
1. **Sign Up / Log In Modal:**
   - Minimalist form: Username / Handle and Password (minimum 12 chars).
   - First-party authentication hitting `POST /v1/auth/signup` and `/v1/auth/login`.
   - Immediate session token generation stored in local storage and in-memory auth context.
2. **Automatic Starter Grant:**
   - Upon signup, automatically triggers `POST /v1/me/faucet` to deposit `1,000.00 PLAY` into the user's available cash balance.
   - Welcomes user with celebratory toast: *"Welcome to PRAXIS! 1,000 PLAY credited to your wallet."*

---

## 5. Surfacing the Public Resolution Log as Visible Proof

A central architectural differentiator of PRAXIS is that resolution is not an opaque administrative decree; it is a verifiable cryptographic chain. M6 surfaces this across three distinct touchpoints:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        CRYPTOGRAPHIC VERIFICATION                      │
│                                                                        │
│   Genesis [Seq #1: market.opened]                                      │
│     Hash: a7f89b...                                                    │
│         │                                                              │
│         ▼ (previous_hash verified)                                     │
│   Phase 2 [Seq #2: market.closed]                                      │
│     Hash: 3c4d1e...                                                    │
│         │                                                              │
│         ▼ (previous_hash verified)                                     │
│   Phase 3 [Seq #3: resolution.proposed (YES)]                          │
│     Evidence: https://federalreserve.gov/releases/...                  │
│     Hash: 8b1f20...                                                    │
│         │                                                              │
│         ▼ (previous_hash verified)                                     │
│   Phase 4 [Seq #4: market.settled]                                     │
│     Final Payout: 100¢ per YES share                                   │
│     Hash: e99a02...                                                    │
│                                                                        │
│   [ ✓ Verified: 4/4 entries match SHA-256 chain. Zero tampering. ]     │
└────────────────────────────────────────────────────────────────────────┘
```

1. **Top-Level Proof Indicator on Market Page:**
   - Next to market metadata, a badge: `Public resolution log: 7 entries [Hash: 8b1f20...] ↗`.
   - Clicking opens the full verification drawer.
2. **Direct Evidence Linking:**
   - For proposed/resolved markets, the source evidence URL (`primarySourceUrl` or dispute URL) is presented side-by-side with the resolution payload.
3. **Client-Side Verification Algorithm:**
   - The browser calculates:
     $$\text{expectedHash} = \text{SHA256}(\text{sequence} + \text{eventType} + \text{actorId} + \text{canonicalJson(payload)} + \text{previousHash})$$
   - Matches every entry against the next entry's `previous_hash` up to `head_hash`.
   - Demonstrates to users that even the database operators cannot rewrite market history without breaking the cryptographic chain.

---

## 6. Testing Plan

To guarantee system integrity and prevent regressions across the frontend-backend boundary, M6 incorporates a two-layer automated testing strategy:

```mermaid
flowchart LR
    API["Layer 1: Backend API Tests<br/>(Vitest + Postgres)"] --> E2E["Layer 2: Playwright E2E Tests<br/>(Headless Chromium)"]
    E2E --> Flow["Signup → Faucet → Discovery →<br/>Quote → Order Match → Settlement → Proof"]
```

### 6.1 Backend API Tests for New Endpoints
* **Positions & Portfolio (`tests/m6-portfolio.test.ts`):**
  - Verify `GET /v1/me/positions` aggregates positions across multiple markets correctly.
  - Verify cash calculations, unrealized PnL, and exclusion of zero-balance accounts.
  - Verify wrong-user isolation: User A cannot read User B's portfolio.
* **Orders Management (`tests/m6-orders.test.ts`):**
  - Verify `GET /v1/me/orders` returns only caller's orders.
  - Verify filtering by status (`open`, `partially_filled`, `filled`, `cancelled`).
  - Verify cursor pagination stability.
* **Realtime SSE (`tests/m6-events.test.ts`):**
  - Verify client receives `book_update` upon order placement.
  - Verify client receives `trade_executed` upon execution fill.
  - Verify client receives `lifecycle_transition` on market resolution.
* **Faucet Rate Limits (`tests/m6-faucet.test.ts`):**
  - Verify 24-hour claim window and balance threshold gates.

### 6.2 Playwright End-to-End Automation (`tests/e2e/lifecycle.spec.ts`)
A complete browser automation test running headless Chromium against a live Fastify backend and Vite dev server, exercising the full lifecycle:

1. **User Signup & Faucet:**
   - Navigate to `/`.
   - Open Sign Up dialog, submit unique username & password.
   - Assert wallet pill updates to `1,000.00 PLAY`.
2. **Market Discovery:**
   - Filter by category `Economy`.
   - Click on market row `"Will the Fed cut rates at the December 2026 meeting?"`.
   - Assert URL navigates to `/markets/:marketId`.
3. **Interactive Quoting:**
   - Type `100` into Amount input.
   - Wait for `/v1/markets/:marketId/quote` response.
   - Assert UI displays calculated shares (e.g. `158`), average price (`63.2¢`), and total cost (`100.00 PLAY`).
4. **Order Placement & Book Update:**
   - Click `Buy YES`.
   - Assert trade success toast appears.
   - Assert available balance decreases to `900.00 PLAY`.
   - Assert resting shares appear in order book or position widget.
5. **Market Settlement Flow:**
   - Test harness helper invokes lifecycle backend commands:
     - Closes market (`POST /v1/markets/:id/close`).
     - Proposes resolution outcome `YES` (`POST /v1/markets/:id/proposals`).
     - Finalizes and settles market (`POST /v1/markets/:id/finalize`).
6. **Portfolio Settlement Verification:**
   - Navigate to `/portfolio`.
   - Assert settled position displays `YES Won`.
   - Assert wallet balance increases by payout (`+158.00 PLAY`).
7. **Cryptographic Proof Verification:**
   - Navigate back to market page or click resolution proof link.
   - Click `Verify Cryptographic Chain`.
   - Assert browser verification completes and green verification badge is rendered.

---

## 7. Estimated Implementation Steps (Demo at Every Step)

Each step is strictly scoped, independently testable, and concludes with a clickable browser demo.

| Step | Milestone Scope | Clickable Demo Deliverable |
| :---: | :--- | :--- |
| **Step 1** | **Frontend Shell & Market Detail Page UI**<br/>- Vite + React 19 + Tailwind setup.<br/>- Static dark financial theme layout matching `Market page.png`.<br/>- Mock order book ladder, probability chart component, and trade slip. | **Demo 1: Interactive Market Detail Shell**<br/>Open `http://localhost:5173/markets/demo`. Click Buy/Sell tabs, toggle Yes/No, type amounts, inspect responsive order book bars and probability chart. |
| **Step 2** | **Live M5 Market Detail & Reactive Quote Engine**<br/>- Wire `GET /v1/markets/:id`, `/history`, and `POST /v1/markets/:id/quote`.<br/>- Real chart rendering from executed trade history buckets.<br/>- Dynamic quote breakdown (price, shares, fees, max payout) updating on input. | **Demo 2: Live Market & Real-Time Quoting**<br/>View real market data loaded from Postgres. Change amount in trade box and observe exact quotes calculated on the fly by the backend engine. |
| **Step 3** | **Auth, Wallet Faucet, and Live Order Placement**<br/>- First-party signup/login modals.<br/>- 1,000 PLAY starter faucet button.<br/>- Live order placement (`POST /v1/orders`) and order cancellation. | **Demo 3: Playable Trading Loop**<br/>Sign up a new account, claim 1,000 PLAY, execute a live Buy order against resting makers, watch the order book move, and see wallet balance update. |
| **Step 4** | **Market Discovery Home Page**<br/>- Category/tag tabs (`Trending`, `Economy`, `Politics`) matching `Market list.png`.<br/>- Keyset pagination, search filter, and volume sorting.<br/>- Sidebar hot topics and resolution explainer card. | **Demo 4: Full Discovery Experience**<br/>Browse the market catalogue, filter by tags, search questions, sort by 24h volume, and click through to any market. |
| **Step 5** | **Public Resolution Log & In-Browser Proof Verifier**<br/>- Timeline view of hash-chained resolution events.<br/>- WebCrypto client-side SHA-256 chain verification engine.<br/>- Visual validation report and link to external evidence. | **Demo 5: Cryptographic Proof Verification**<br/>Resolve a test market, view its public resolution log, and click "Verify Cryptographic Chain" to watch the browser verify every hash link in real time. |
| **Step 6** | **Portfolio Management & Realtime Updates (SSE)**<br/>- Backend routes: `GET /v1/me/positions`, `GET /v1/me/orders`, SSE `GET /v1/events`.<br/>- Portfolio dashboard: PnL, holdings, active orders, settlement history.<br/>- Server-Sent Events push for instant book and balance updates. | **Demo 6: Complete Playable Platform**<br/>Full end-to-end web app with live book streaming, active position tracking, limit order cancellations, and settlement payout collections. |
| **Step 7** | **Playwright E2E Test Suite & Hardening**<br/>- Automated headless test covering signup → quote → trade → settle → proof.<br/>- Error boundary hardening, responsive mobile polish. | **Demo 7: Green CI & Automated Verification**<br/>`npm run test:e2e` executing the complete user journey in headless Chromium with passing assertions. |

---

## 8. Summary of Deliverables & Approval Gate

* **Proposal Document:** `docs/M6_FRONTEND_PROPOSAL.md` (this file).
* **Code Implementation:** **Zero M6 code has been written.** Awaiting user review and formal approval.
* **Next Immediate Action upon Approval:** Begin **Step 1** (Initialize frontend app directory, dark theme system, and the Screen 1 Market Detail Page shell).
