# M5 - Transparency and read APIs

**Status:** proposal only. No M5 code has been written. This document is the
approval gate.

**Scope owner:** PRAXIS backend. Play money only. No UI.

This proposal covers the M5 transparency/read-API milestone:

- categories and tags, plus a filtered, sorted, cursor-paginated market list;
- a market read model with implied probability, 24-hour change, volume, spread,
  effective depth at 1/2/5 cents, close time, status, sources, and a public-log
  link;
- price history built only from executed trades, with documented buckets and no
  participant identities;
- a side-effect-free `POST /v1/markets/:marketId/quote` that uses the engine's
  matching and fee rules;
- a deterministic 0-100 resolution-risk score with a documented formula and
  spec version;
- admin read APIs with a role check on every endpoint and wrong-role tests;
- read rate limits, cursor pagination, indexes, a query plan at 10,000 markets,
  and no N+1 query patterns.

It does **not** implement the older `docs/M5_MARKET_INTEGRITY_PROPOSAL.md`
(surveillance rules, alerts, cases, compliance decisions, and restriction
workflow). That document remains untouched and separate. It also does not add
real money, an AMM, a house book, a UI, or a new write path that moves money.

## 1. Fixed decisions

| Decision | Value |
| --- | --- |
| Currency | PLAY only. Every cent and share value is an integer string in JSON. |
| Probability representation | Integer basis points (`0..10000`), never a JSON float. |
| Money arithmetic | `BIGINT` / `bigint`; no floating point in a money path. |
| Price history source | Executed `trades` and `trade_legs` only. No orders, no quotes, no synthetic points. |
| Missing price | `null`, never a fabricated 50-cent price or 50% probability. |
| Quote writes | None. Quote runs in a read-only transaction and never reserves, cancels, trades, or logs. |
| Quote authority | Indicative only. Placement rechecks permission, balance, shares, market state, and concurrency. |
| Categories/tags | Curated taxonomy seeded by migration and owner data. No runtime taxonomy CRUD. |
| Category/tag assignment | Set while a market is a draft, through existing market creation/spec-update routes; frozen at open. |
| Cursor style | Opaque keyset cursor, not offset pagination. Filter and sort are bound into the cursor. |
| Admin reads | Every endpoint has an explicit role allow-list. A plain authenticated user is never enough. |
| Rate limiting | Per-process fixed window, like M4, with the same multi-instance caveat. |
| Risk score | A deterministic resolution-risk indicator, not a probability and not a safety guarantee. |

## 2. Current gaps and why this design is needed

M4 exposes a market catalogue, an order book, trades, lifecycle data, and a
public log. It does not expose a single market read model. The current
`GET /v1/markets` handler calls `evaluatePermissions` once per market, which is
an N+1 pattern and cannot be used on a 10,000-market catalogue. The current
`GET /v1/markets/:marketId/trades` query also loads legs per trade. M5 closes
those gaps while adding the requested transparency surface.

The current order book groups raw `orders` rows by side, outcome, and price. It
does not expose the engine's mint equivalence. For example, a resting NO buy at
40 cents is an executable YES ask at 60 cents, because a YES buyer can mint
against it. The M5 read model therefore reports **effective executable** depth,
and documents that one resting buy can appear on both economic sides.

## 3. Data model and migrations

### 3.1 Categories and tags

M5 adds two migrations:

- `migrations/017_m5_catalogue.sql` - taxonomy, assignments, seeds, and the
  open-market freeze trigger.
- `migrations/018_m5_read_indexes_privileges.sql` - read indexes and runtime
  grants.

Taxonomy tables are deliberately small and owner/migration-managed:

```sql
CREATE TABLE market_categories (
    slug          TEXT PRIMARY KEY
                  CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,31}$'),
    name          TEXT NOT NULL UNIQUE
                  CHECK (length(btrim(name)) > 0),
    description   TEXT,
    display_order INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE market_tags (
    slug       TEXT PRIMARY KEY
               CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,31}$'),
    name       TEXT NOT NULL UNIQUE CHECK (length(btrim(name)) > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE market_category_assignments (
    market_id    UUID NOT NULL REFERENCES markets(id) ON DELETE RESTRICT,
    category_slug TEXT NOT NULL REFERENCES market_categories(slug)
                  ON DELETE RESTRICT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (market_id, category_slug)
);

CREATE TABLE market_tag_assignments (
    market_id UUID NOT NULL REFERENCES markets(id) ON DELETE RESTRICT,
    tag_slug  TEXT NOT NULL REFERENCES market_tags(slug) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (market_id, tag_slug)
);
```

A market may have at most **3 categories** and **20 tags**. The service enforces
those limits and rejects duplicate or unknown slugs with `validation_error`
before any insert. The database enforces uniqueness and referential integrity.
The assignment trigger freezes categories and tags once the market leaves
`draft`, matching the existing visibility freeze:

```text
INSERT / UPDATE / DELETE on an assignment
  -> read markets.status
  -> if status <> 'draft', raise 23514 market_metadata_immutable
```

This lets `createMarket` insert metadata while the market is still a draft in
the same transaction, then open it. It also lets a market creator correct the
taxonomy through the existing draft-only `PATCH /v1/markets/:marketId/spec`
route. There is no new taxonomy write endpoint.

Seed data is intentionally small and illustrative:

- categories: `politics`, `sports`, `finance`, `science`, `culture`, `weather`,
  `other`;
- tags: `election`, `policy`, `crypto`, `ai`, `climate`, `economy`,
  `regulation`, `conflict`, `awards`, `health`.

Names are English. The seed is data, not a claim of complete taxonomy.

### 3.2 Creating and editing assignments

`POST /v1/markets` and `POST /v1/markets/drafts` gain two optional body fields:

```json
{
  "symbol": "MKT_EXAMPLE",
  "categories": ["politics"],
  "tags": ["election", "policy"],
  "spec": { "...": "..." }
}
```

`PATCH /v1/markets/:marketId/spec` gains the same optional fields next to
`spec`. Omitting a field leaves the assignments unchanged; sending `[]` clears
that side. All writes remain inside the existing market transaction and under
the existing `market_creator` or `system` role check. No new authorization
surface is introduced.

### 3.3 Read indexes

The migration adds indexes for every new access path:

```text
market_category_assignments (category_slug, market_id)
market_tag_assignments      (tag_slug, market_id)
market_tag_assignments      (market_id)
markets                     (created_at DESC, id DESC)
markets                     (status, created_at DESC, id DESC)
market_specs                (close_time, market_id) WHERE close_time IS NOT NULL
trades                      (market_id, created_at DESC, id DESC)
trades                      (created_at, market_id)  -- rolling 24h volume
trade_legs                  (trade_id, outcome) INCLUDE (role, price_cents, quantity)
admin_audit_log             (market_id, created_at DESC, id DESC)
account_restrictions        (user_id, starts_at DESC, id DESC)
```

Existing indexes already cover `public_log_entries(market_id, sequence)`,
`orders` book paths, `resolution_proposals(status, dispute_window_ends_at)`,
and the unique market symbol.

The app role receives:

- `SELECT` on categories, tags, and assignments;
- `INSERT` and `DELETE` on assignments (no `UPDATE`, no taxonomy writes);
- `SELECT` on `admin_audit_log` for the role-checked admin read API;
- no `INSERT`, `UPDATE`, or `DELETE` on taxonomies or audit rows.

## 4. Market list: filters, sort, and cursor pagination

### 4.1 Route

```http
GET /v1/markets
  ?status=open,closed
  &category=politics
  &tags=election,economy
  &tagMode=any
  &productType=event_contract
  &visibility=global
  &sort=closing_soon
  &limit=25
  &cursor=<opaque>
```

Authentication is required, as it is today. Draft markets are never visible.
The route still applies the M4 effective-country visibility rule: global markets
plus local markets for the caller's effective country.

### 4.2 Filters

| Parameter | Meaning |
| --- | --- |
| `status` | Comma list of `open`, `closed`, `proposed`, `resolved`, `voided`. Default: all non-draft. `draft` is rejected. |
| `category` | One category slug. Unknown slug is `400 validation_error`. |
| `tags` | Comma list of up to 10 tag slugs. Duplicates are removed. Unknown slug is `400 validation_error`. |
| `tagMode` | `any` (default) or `all`. `all` means the market has every requested tag. |
| `productType` | `event_contract`, `sports_contract`, or `financial_contract`. |
| `visibility` | `global` or `local`. |
| `sort` | `recent` (default), `closing_soon`, `volume_24h`, or `symbol`. |
| `limit` | Integer 1-100. Default 25. |
| `cursor` | Opaque cursor returned by the previous page. |

Filters are ANDed. `status` and `tags` are ORed inside their own list. The
response echoes normalized filters so clients can detect a cursor/filter
mismatch.

### 4.3 Sort keys and stable ties

Every sort ends with a unique tie-breaker:

| `sort` | Ordering | Cursor key |
| --- | --- | --- |
| `recent` | `markets.created_at DESC, markets.id DESC` | `(created_at, id)` |
| `closing_soon` | `market_specs.close_time ASC, markets.id ASC` | `(close_time, id)` |
| `volume_24h` | `volume_24h_cents DESC, markets.id ASC` | `(volume_cents, id)` |
| `symbol` | `lower(symbol) ASC, markets.id ASC` | `(lower_symbol, id)` |

`closing_soon` is defined for visible markets because an open market must have
a complete spec. A synthetic `null` key is still accepted defensively and sorts
last.

### 4.4 Cursor format

The cursor is `base64url(JSON)` with a fixed shape:

```json
{
  "v": 1,
  "sort": "closing_soon",
  "filterHash": "9f2c...",
  "k": ["2026-11-20T18:00:00.000Z", "uuid"]
}
```

- `v` is the cursor version.
- `sort` must equal the request sort.
- `filterHash` is a SHA-256 prefix of normalized filters, statuses, category,
  tags, tag mode, product type, and visibility.
- `k` contains the last row's sort key and id.
- The cursor is opaque, not signed, and not an authorization token. Tampering
  can only change pagination; it cannot widen the visibility filter. A malformed
  or mismatched cursor returns `400 invalid_cursor`.
- Maximum cursor length is 2,048 characters.

The server fetches `limit + 1` rows, returns `limit`, and emits `nextCursor` only
when an additional row exists. There is no total count: counting a 10,000-market
filtered set on every page would add cost without being needed for keyset paging.

### 4.5 Response shape

```json
{
  "country": "US",
  "region": "NV",
  "sort": "closing_soon",
  "limit": 25,
  "nextCursor": null,
  "filters": {
    "status": ["open"],
    "category": "politics",
    "tags": ["election"],
    "tagMode": "any",
    "productType": null,
    "visibility": null
  },
  "markets": [
    {
      "marketId": "...",
      "symbol": "MKT_EXAMPLE",
      "question": "Will ...?",
      "status": "open",
      "visibility": "global",
      "countryCode": null,
      "productType": "event_contract",
      "closeTime": "2026-11-20T18:00:00.000Z",
      "categories": [{ "slug": "politics", "name": "Politics" }],
      "tags": [{ "slug": "election", "name": "Election" }],
      "pricing": {
        "lastTradeYesPriceCents": 61,
        "impliedProbabilityBps": 6250,
        "impliedProbabilitySource": "book_midpoint",
        "change24hBps": 300,
        "volume24hShares": "1200",
        "volume24hCents": "73200",
        "bestBidCents": 60,
        "bestAskCents": 65,
        "spreadCents": 5
      },
      "permissions": { "...": "existing M4 decision object" }
    }
  ]
}
```

The list returns pricing summaries but not full depth. Depth is a detail-read
field; adding it to every list row would multiply work for no pagination
benefit.

### 4.6 Batch permissions without N+1

`evaluatePermissions` remains the single source of truth. M5 splits its PLAY
path into:

- one context load per request: profile, sanctions, active restrictions, and
  today's executed notional;
- a pure `decidePlayPermissions(context, marketRow)` function;
- a batch wrapper used by the list route.

The list route therefore performs one page query and a constant number of
context queries, not one permission query per market. The existing single-market
evaluator calls the same pure decision function. A test compares batch decisions
with single-market decisions across a matrix of restricted, sanctioned, limited,
and ordinary users.

## 5. Market read model

### 5.1 Route

```http
GET /v1/markets/:marketId
```

Authentication and `can_view_market` are required. Unknown markets return
`404 market_not_found`; hidden local markets return `403 permission_denied`.

### 5.2 Response

```json
{
  "marketId": "...",
  "symbol": "MKT_EXAMPLE",
  "question": "Will ...?",
  "status": "open",
  "resolution": null,
  "resolvedAt": null,
  "visibility": "global",
  "countryCode": null,
  "productType": "event_contract",
  "takerFeeBps": 700,
  "createdAt": "...",
  "openedAt": "...",
  "closedAt": null,
  "proposedAt": null,
  "voidedAt": null,
  "closeTime": "2026-11-20T18:00:00.000Z",
  "maxResolutionTime": "2026-11-21T18:00:00.000Z",
  "resolutionTimezone": "UTC",
  "sources": {
    "primary": { "name": "...", "url": "https://..." },
    "fallback": { "name": "...", "url": "https://..." }
  },
  "rules": {
    "tieBreakRule": "...",
    "postponementRule": "...",
    "cancellationRule": "void_at_price",
    "cancellationVoidPriceCents": 50,
    "lastTradeFallbackPriceCents": 50,
    "disputeWindowMinutes": 1440,
    "disputeDecisionDeadlineMinutes": 4320
  },
  "categories": [{ "slug": "politics", "name": "Politics" }],
  "tags": [{ "slug": "election", "name": "Election" }],
  "pricing": {
    "lastTrade": {
      "tradeId": "...",
      "at": "2026-11-19T12:00:00.000Z",
      "takerOutcome": "YES",
      "yesPriceCents": 61,
      "noPriceCents": 39
    },
    "lastTradeYesPriceCents": 61,
    "lastTradeNoPriceCents": 39,
    "lastTradeAt": "2026-11-19T12:00:00.000Z",
    "prior24hYesPriceCents": 58,
    "change24hBps": 300,
    "impliedProbabilityBps": 6250,
    "impliedProbabilitySource": "book_midpoint",
    "volume24hShares": "1200",
    "volume24hCents": "73200",
    "bestBidCents": 60,
    "bestAskCents": 65,
    "spreadCents": 5,
    "bookVersion": "42",
    "book": {
      "yes": {
        "bids": [{ "priceCents": 60, "quantity": "500" }],
        "asks": [{ "priceCents": 65, "quantity": "300" }]
      },
      "no": {
        "bids": [{ "priceCents": 35, "quantity": "300" }],
        "asks": [{ "priceCents": 40, "quantity": "500" }]
      }
    },
    "depth": {
      "yes": {
        "bid": { "1": "500", "2": "500", "5": "500" },
        "ask": { "1": "300", "2": "300", "5": "300" }
      },
      "no": {
        "bid": { "1": "300", "2": "300", "5": "300" },
        "ask": { "1": "500", "2": "500", "5": "500" }
      }
    }
  },
  "publicLog": {
    "url": "/v1/markets/.../log",
    "headSequence": 7,
    "headHash": "...",
    "entryCount": 7
  },
  "resolutionRisk": {
    "score": 18,
    "band": "low",
    "specVersion": "resolution-risk-v1",
    "factors": [
      { "code": "spec_completeness", "points": 0, "maxPoints": 20, "detail": "..." }
    ],
    "disclaimer": "Resolution-risk indicator only; not a safety, solvency, or outcome guarantee."
  },
  "generatedAt": "2026-11-19T12:34:56.000Z"
}
```

`null` is used whenever the data does not exist. There is no default 50-cent
price, no default 50% probability, and no synthetic volume.

### 5.3 Implied probability

`impliedProbabilityBps` uses this precedence:

1. **`book_midpoint`** if the effective YES book has both a best bid and a best
   ask: `(bestBidCents + bestAskCents) * 50`. This is an integer in `0..10000`
   and can represent a half-cent midpoint without a float.
2. **`last_trade`** if there is no two-sided book but there is an executed YES
   trade: `lastTradeYesPriceCents * 100`.
3. **`null` / `unavailable`** otherwise.

The source is always returned. A one-sided book with no trade is unavailable,
not 50%.

### 5.4 24-hour change

`change24hBps` is the change in the **last executed YES price**:

```text
current = most recent executed YES trade price
prior   = most recent executed YES trade price at or before now - 24 hours
change24hBps = (current - prior) * 100
```

If either side is missing, `change24hBps` is `null`. This avoids pretending that
historical order-book snapshots exist and keeps the metric traceable to executed
trades.

### 5.5 Volume

`volume24hShares` and `volume24hCents` come from trades in the last 24 hours.
Each trade contributes once through its **taker leg**:

```text
volume24hShares = sum(taker_leg.quantity)
volume24hCents  = sum(taker_leg.price_cents * taker_leg.quantity)
```

This makes a mint and a transfer comparable: it is the taker's executed
notional, not the sum of both legs. The values are strings.

### 5.6 Effective book and depth

The raw book has direct orders only:

- YES bids: buy YES;
- YES asks: sell YES;
- NO bids: buy NO;
- NO asks: sell NO.

The engine also allows a buy YES to mint against a buy NO, and a buy NO to mint
against a buy YES. Therefore the **effective executable** book is:

```text
effective YES bids = direct buy YES levels
effective YES asks = direct sell YES levels
                   + direct buy NO levels at (100 - NO price)

effective NO bids  = direct buy NO levels
effective NO asks  = direct sell NO levels
                   + direct buy YES levels at (100 - YES price)
```

This is not an AMM and not a synthetic order. It is the exact set of resting
orders the matching engine can fill against. A single resting buy appears as a
bid on its own outcome and as an effective ask on the complement. The response
documentation states that depth on the two outcomes is not additive.

The book is capped at the top 20 price levels per side. `bestBidCents` and
`bestAskCents` are the top of the effective book. `spreadCents` is
`bestAsk - bestBid` when both exist, otherwise `null`.

Depth at 1, 2, and 5 cents is the sum of quantity at all effective levels within
the inclusive threshold:

```text
bidDepth(n) = sum(quantity where price >= bestBid - n)
askDepth(n) = sum(quantity where price <= bestAsk + n)
```

If a side has no level, its depth values are `null`, not zero. Quantities are
strings.

### 5.7 Public-log link

`publicLog` contains the relative read URL, the head sequence, the head hash,
and the entry count for that market. It does not add identities. The existing
public log remains unauthenticated and independently verifiable.

## 6. Price history

### 6.1 Route

```http
GET /v1/markets/:marketId/history
  ?outcome=YES
  &bucket=1h
  &from=2026-11-12T00:00:00.000Z
  &to=2026-11-19T00:00:00.000Z
  &limit=200
  &cursor=<opaque>
```

Authentication and `can_view_market` are required.

### 6.2 Buckets

Allowed buckets are `1m`, `5m`, `15m`, `1h`, `6h`, and `1d`. Buckets are aligned
to UTC with `date_bin` and a fixed origin of `2000-01-01T00:00:00Z`. The response
states the bucket and the requested window.

Defaults and limits:

- `outcome=YES` by default; `NO` is allowed.
- `bucket=1h` by default.
- `from` defaults to `to - 7 days`; `to` defaults to the database clock at read
  time.
- The maximum window is 90 days.
- `limit` is 1-500 buckets; default 200.
- A dense range that would exceed 1,000 buckets is rejected with
  `400 range_too_large`; clients must choose a coarser bucket or a shorter
  window.

### 6.3 Data rule

For each executed trade and the requested outcome, exactly one price is used:

- if both legs have the requested outcome (a transfer), the taker leg price is
  used;
- if only one leg has the requested outcome (a mint), that leg's price is used;
- if the trade has no leg for the outcome, it is skipped.

Only buckets containing at least one executed trade are returned. Empty periods
are omitted; the API never invents a point at 50 cents. The response includes
`lastPriceCents`, `tradeCount`, `volumeShares`, and `volumeCents` per bucket. No
user ids, order owner ids, or identities are returned.

### 6.4 Response and cursor

```json
{
  "marketId": "...",
  "outcome": "YES",
  "bucket": "1h",
  "from": "2026-11-12T00:00:00.000Z",
  "to": "2026-11-19T00:00:00.000Z",
  "buckets": [
    {
      "start": "2026-11-19T11:00:00.000Z",
      "end": "2026-11-19T12:00:00.000Z",
      "lastPriceCents": 61,
      "tradeCount": 4,
      "volumeShares": "300",
      "volumeCents": "18300"
    }
  ],
  "nextCursor": null
}
```

Buckets are ascending by `start`; the cursor is the last returned `start` and is
bound to the outcome and bucket. A mismatched cursor returns
`400 invalid_cursor`.

### 6.5 Existing trade and log reads

M5 also hardens the existing reads used by the same surfaces:

- `GET /v1/markets/:marketId/trades` gains `limit` (default 100, max 500) and a
  keyset `cursor` on `(created_at, id)`, and loads all legs for the page in one
  query. The old unbounded response is not kept.
- `GET /v1/markets/:marketId/log` gains `limit` (default 100, max 500) and
  `nextSequence`. `afterSequence` remains supported.
- `GET /v1/markets/:marketId/book` caps each side at 20 levels.

These are read-contract changes, not money changes.

## 7. Quote endpoint

### 7.1 Route and request

```http
POST /v1/markets/:marketId/quote
Authorization: Bearer <session>
Content-Type: application/json

{
  "side": "buy",
  "outcome": "YES",
  "priceCents": 65,
  "quantity": "100"
}
```

No `Idempotency-Key` is required: the endpoint has no side effects. Authentication
is required because self-trade cancellation depends on the actor, and because
hidden markets must stay hidden. The market must be visible and open.

### 7.2 Side-effect freedom

The service opens:

```sql
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
-- load market, book version, and open orders
COMMIT;
```

It never inserts, updates, deletes, reserves, cancels, or writes a log. A test
snapshots order, trade, ledger, share, public-log, and `market_book_state` state
before and after a quote and asserts byte-for-byte equality.

### 7.3 Matching and fee rules

The quote runs the same matching semantics as `placeOrder`:

- a buy can match a direct sell on the same outcome (transfer);
- a buy can match a buy on the opposite outcome (mint), with taker price
  `100 - maker.price`;
- best effective price wins; ties break by lower order sequence;
- quantity is `min(taker remaining, maker remaining)`;
- the maker is filled at its resting price; the taker pays the effective price;
- the taker fee is `takerFeeCents(quantity, takerPrice, feeBps)`, the same
  integer-ceiling function used by execution;
- a maker owned by the taker is self-trade-cancelled and matching continues;
- the taker's residual quantity would rest, reserving cash (buy) or shares
  (sell).

The pure pieces (`chooseMaker`, `takerPriceForFill`, `takerFeeCents`) are shared
with the execution path. Quote candidate filtering is tested against execution
and against the independent fuzz reference model.

### 7.4 Response

```json
{
  "quoteVersion": "m5-quote-v1",
  "marketId": "...",
  "side": "buy",
  "outcome": "YES",
  "limitPriceCents": 65,
  "quantity": "100",
  "asOf": "2026-11-19T12:00:00.000Z",
  "bookVersion": "42",
  "fills": [
    {
      "kind": "transfer",
      "priceCents": 61,
      "quantity": "40",
      "takerFeeCents": "17"
    },
    {
      "kind": "mint",
      "priceCents": 63,
      "quantity": "60",
      "takerFeeCents": "39"
    }
  ],
  "selfTradeCancellations": [
    { "orderId": "...", "quantity": "25" }
  ],
  "totals": {
    "filledQuantity": "100",
    "unfilledQuantity": "0",
    "takerPrincipalCents": "-6200",
    "takerFeeCents": "56",
    "netCashCents": "-6256",
    "requiredAvailableCents": "6600",
    "requiredFreeShares": "0"
  },
  "resting": {
    "wouldRest": false,
    "quantity": "0",
    "reservedCents": "0",
    "reservedShares": "0"
  }
}
```

Definitions:

- `takerPrincipalCents` is signed: negative for a buy, positive for a sell,
  excluding the fee.
- `takerFeeCents` is the sum of the exact per-fill fees.
- `netCashCents = takerPrincipalCents - takerFeeCents`.
- `requiredAvailableCents` for a buy is the engine's initial full reservation:
  `quantity * (limitPrice + feeBufferCents(feeBps))`. This is why a quote can
  show enough net cash for the fills but still be unexecutable if the account
  cannot fund the full reservation.
- `requiredFreeShares` for a sell is `quantity`.
- `selfTradeCancellations` exposes only the caller's own order ids and
  quantities.
- `fills` deliberately omit maker order ids and maker user ids. Pre-trade
  counterparty details are not exposed.

The response is a snapshot, not a promise. `bookVersion` and `asOf` make that
explicit. Actual placement rechecks permission, balance, shares, market status,
fees, and the book under the market advisory lock.

### 7.5 Quote errors

- unknown market: `404 market_not_found`;
- hidden market: `403 permission_denied`;
- market not open: `422 market_not_open`;
- invalid side/outcome/price/quantity: `400 validation_error`;
- rate limit: `429 rate_limited`.

No liquidity is not an error: `fills` is empty, `filledQuantity` is `"0"`, and
the residual rests if the market is open.

## 8. Resolution-risk score

### 8.1 Contract

The score is a deterministic integer in `0..100`:

```json
{
  "score": 28,
  "band": "elevated",
  "specVersion": "resolution-risk-v1",
  "factors": [
    { "code": "spec_completeness", "points": 0, "maxPoints": 20, "detail": "complete" },
    { "code": "resolution_window", "points": 16, "maxPoints": 20, "detail": "12h" },
    { "code": "source_redundancy", "points": 12, "maxPoints": 20, "detail": "same host" },
    { "code": "lifecycle_dispute", "points": 0, "maxPoints": 20, "detail": "open" },
    { "code": "deadline_pressure", "points": 0, "maxPoints": 20, "detail": "before close" }
  ],
  "disclaimer": "Resolution-risk indicator only; not a safety, solvency, or outcome guarantee."
}
```

`band` is `low` for 0-24, `elevated` for 25-49, `high` for 50-74, and
`critical` for 75-100. The factor points sum exactly to `score`; the factor
order is fixed. The function is pure: it takes a spec, lifecycle row, dispute
state, and `now`, and performs no database reads.

### 8.2 Factors

| Factor | Max | Rule |
| --- | ---: | --- |
| `spec_completeness` | 20 | 4 points for each missing group: primary source; fallback source; close time + timezone; max resolution time; tie-break + postponement. No spec = 20. |
| `resolution_window` | 20 | `max_resolution_time - close_time`: `<=6h` 20; `<=24h` 16; `<=72h` 12; `<=7d` 8; `<=30d` 4; otherwise 0. Missing or non-positive window = 20. |
| `source_redundancy` | 20 | Missing primary or fallback URL = 20; primary and fallback host equal (case-insensitive) = 12; distinct hosts = 0. |
| `lifecycle_dispute` | 20 | `draft` 10; `open` 0; `closed` 4; `proposed` with no dispute 6; proposed with a decided dispute 10; proposed with an open dispute 20; `resolved` or `voided` 0. |
| `deadline_pressure` | 20 | Resolved/voided/draft 0. If close or max is missing 20. Before close 0. At or after max 20. Otherwise `min(19, floor(20 * elapsed_seconds / window_seconds))`. |

The score intentionally does **not** use price, volume, liquidity, or user
behavior. It measures resolution ambiguity and lifecycle pressure, not trading
risk, solvency, or the probability of an outcome. It is not a compliance or
safety guarantee, and it must not be used as one.

### 8.3 Placement

The score appears in the market read model and in the admin resolution queue.
It is computed on read and never stored, so there is no stale cache to repair.
The formula and `specVersion` are documented in README when implemented.

## 9. Admin read APIs

Every route requires a bearer session and an explicit role allow-list. Role
checks use the existing `admin_roles` table. The system actor is allowed
everywhere. A plain user receives `403 admin_role_required`; an admin with a
different role also receives `403 admin_role_required`.

### 9.1 Role matrix

| Endpoint | Allowed roles | Wrong-role test |
| --- | --- | --- |
| `GET /v1/admin/markets` | `market_creator`, `resolver`, `dispute_reviewer`, `compliance`, `system` | plain user denied |
| `GET /v1/admin/markets/:marketId/audit` | `market_creator`, `resolver`, `dispute_reviewer`, `system` | `compliance` denied; `resolver` allowed |
| `GET /v1/admin/resolution-queue` | `resolver`, `dispute_reviewer`, `system` | `market_creator` denied; `resolver` allowed |
| `GET /v1/admin/disputes` | `dispute_reviewer`, `system` | `resolver` denied; `dispute_reviewer` allowed |
| `GET /v1/admin/users/:userId/restrictions` | `compliance`, `system` | `market_creator` denied; `compliance` allowed |
| `GET /v1/admin/sanctions` | `compliance`, `system` | `market_creator` denied; `compliance` allowed |

### 9.2 Endpoints

**`GET /v1/admin/markets`** - operational catalogue with `status`, `sort`,
`limit`, and `cursor`. Returns market id, symbol, question, status, product,
visibility, close time, opened/closed/proposed timestamps, risk score, and
category/tag slugs. No user identities.

**`GET /v1/admin/markets/:marketId/audit`** - paginated `admin_audit_log` rows
for one market, newest first: actor id, actor role, action, target table/id,
before/after JSON, and timestamp. The table is append-only. This route requires
the read grant added in migration 018.

**`GET /v1/admin/resolution-queue`** - closed markets without a proposal,
proposed markets with open dispute windows, and proposed markets with open
disputes. Returns close time, max resolution time, proposal outcome, dispute
status, decision deadline, and risk score. Sorted by nearest deadline by default.

**`GET /v1/admin/disputes`** - open disputes with market id/symbol, proposal
outcome, reason, openedAt, decisionDeadlineAt, and evidence URL. Participant
identities are not returned.

**`GET /v1/admin/users/:userId/restrictions`** - compliance view of a user's
restriction history: type, market/product scope, reason, startsAt, endsAt,
createdBy, createdAt. It never returns password hashes, sessions, or KYC
documents.

**`GET /v1/admin/sanctions`** - paginated sanctioned-country list with reason
and created time.

All admin list endpoints:

- default `limit` 50, max 100;
- use a cursor bound to filters and sort;
- return `nextCursor`;
- are rate-limited per actor;
- never call a query inside a loop.

### 9.3 Admin audit grant

`admin_audit_log` remains append-only and owner-writable. Migration 018 grants
the runtime `SELECT` so the role-checked read service can query it. The app role
still has no insert, update, or delete grant. The endpoint is the only HTTP
surface for the table, and every route checks `admin_roles` before querying.

## 10. Rate limits

M5 adds three fixed-window limiters in `buildServer`, alongside the existing
auth limiters:

| Configuration | Default | Scope |
| --- | ---: | --- |
| `READ_RATE_LIMIT_PER_MINUTE` | 120 | Public catalogue, detail, history, book, trades, log, categories, tags, per IP |
| `QUOTE_RATE_LIMIT_PER_MINUTE` | 60 | Quote, per authenticated actor |
| `ADMIN_READ_RATE_LIMIT_PER_MINUTE` | 120 | Admin read APIs, per authenticated actor |

Exceeding a window returns `429 rate_limited` with a `Retry-After` value. The
limiter is in-process and in-memory. A multi-instance deployment must replace it
with a shared limiter, the same documented M4 limitation. Role checks happen
after authentication and rate limiting but before the read query.

## 11. Performance and no N+1

### 11.1 Query budgets

| Read | Queries per request |
| --- | ---: |
| Market list page | 1 page query + 4 permission-context queries |
| Market detail | 1 market/taxonomy/spec query + 1 book query + 1 pricing query + 1 log-head query |
| Price history | 1 |
| Quote | 2 inside one read-only transaction |
| Admin list/read | 1 role query + 1 data query |
| Existing trades page | 1 trade page + 1 legs query |

None of these grows with the number of returned rows. Tests wrap the pool and
assert the same query count for `limit=10` and `limit=100`.

### 11.2 Ten-thousand-market query plan

`tests/m5-scale.test.ts` seeds:

- 10,000 markets with complete specs;
- category assignments and tags spread across the taxonomy;
- admin audit rows;
- a smaller book and trade set for detail and history plans.

It runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` for:

1. a selective category + tag list page sorted by `closing_soon`;
2. a `recent` page;
3. a market detail read;
4. a 24-hour volume query;
5. a 90-day price-history query;
6. an admin audit page.

The test prints the plan nodes and asserts:

- the selective assignment filters use the assignment indexes;
- trade/history reads use the trade index and the `trade_legs` outcome index;
- no plan contains a per-row nested loop that scans `trade_legs` or
  `market_specs` once per returned market;
- the query count budget in 11.1 holds.

A separate `npm run explain:m5` script prints the raw JSON plans for the report.
The scale tier runs this test alongside the existing 1,000-position settlement
test.

### 11.3 Cursor performance

Keyset predicates use the same composite index as the sort key. `LIMIT` is
applied in SQL, never after loading the whole filtered set. For `volume_24h`, a
single 24-hour aggregate CTE is computed once per page, not once per market.

## 12. Code changes

### 12.1 New modules

| File | Purpose |
| --- | --- |
| `src/catalogue.ts` | Category/tag normalization, validation, assignment, and list filters. |
| `src/pagination.ts` | Cursor encode/decode, filter hashing, and validation. |
| `src/readModel.ts` | Market detail, effective book, depth, implied probability, 24h metrics, public-log head. |
| `src/history.ts` | Executed-trade buckets and history cursor. |
| `src/quote.ts` | Read-only quote simulation and response. |
| `src/risk.ts` | Pure `resolution-risk-v1` scorer. |
| `src/adminReads.ts` | Role-checked admin read services. |
| `src/matching.ts` | Pure maker selection and fill-price helpers shared by quote and execution. |

### 12.2 Modified modules

| File | Change |
| --- | --- |
| `src/market.ts` | Accept categories/tags on create/draft spec update; use shared matching helpers; paginate trades. |
| `src/permissions.ts` | Extract a pure PLAY decision and a batch wrapper; keep single-market decisions identical. |
| `src/server.ts` | New read routes, rate limiters, cursor parsing, admin role checks. |
| `src/config.ts` | Read/quote/admin limiter settings. |
| `src/marketErrors.ts` | `invalid_cursor` and `range_too_large` errors. |
| `src/lifecycle.ts` | No accounting change; expose audit reads through the new admin service. |
| `scripts/demo-m5.ts` | New end-to-end demo. |
| `scripts/explain-m5.ts` | Raw query plans at 10,000 markets. |
| `scripts/run-vitest.mjs` | Scale tier includes the M5 scale test. |
| `package.json` | `demo:m5`, `explain:m5`, and the scale command. |
| `README.md` | M5 read API, semantics, risk formula, limits, and evidence. |

No money-moving code is added. The quote is read-only. Categories/tags do not
affect collateral, reservations, settlement, or ledger balances.

## 13. Tests, fuzz, scale, and demo

### 13.1 Planned test files

- `tests/m5-catalogue.test.ts` - normalization, limits, unknown/duplicate slugs,
  draft assignment, open freeze, filters, sort, cursor stability, visibility,
  and no N+1.
- `tests/m5-read-model.test.ts` - no-trade/no-book nulls, one-sided book,
  two-sided midpoint, effective mint depth, depth thresholds, volume, 24h
  change, sources, public-log head, hidden-market denial.
- `tests/m5-history.test.ts` - bucket alignment, transfer/mint leg rules, empty
  buckets omitted, range/bucket errors, cursor, and no identities.
- `tests/m5-quote.test.ts` - side-effect snapshots; partial fills; multiple
  levels; transfer + mint; exact fees; self-trade cancellation; residual
  reservation; no maker identities; quote-vs-execution equality.
- `tests/m5-risk.test.ts` - exact factor cases, band boundaries, determinism,
  spec version, and score bounds.
- `tests/m5-admin.test.ts` - full role matrix, wrong-role denials, pagination,
  audit read, restrictions, sanctions, rate limit.
- `tests/m5-scale.test.ts` - 10,000-market query plans and query-count budget.
- `tests/m2-fuzz.test.ts` plus `tests/reference-model.ts` - quote action in the
  independent fuzz reference model.
- Existing M1-M4 tests remain; any assertion changed because of a read-contract
  change is explained in the commit message and report. No test is weakened,
  skipped, or deleted to make M5 pass.

### 13.2 Quote-vs-execution test

The required test builds a book with:

- at least three price levels on the maker side;
- at least two fill kinds when possible (transfer and mint);
- a resting order owned by the taker at the best price;
- enough quantity that the taker partially fills and partially rests.

It then:

1. records order, trade, ledger, share, public-log, and book-version state;
2. calls quote and stores fills, fees, principal, residual, and self-trade
   cancellations;
3. calls `placeOrder` with the same input;
4. compares fills one-for-one: kind, price, quantity, and fee;
5. compares filled/unfilled quantity, net cash, and residual reservation;
6. verifies the taker's own resting order was cancelled and no self-trade row
   was written;
7. verifies quote state is unchanged after step 2.

A second test places the order after changing the book and asserts the quote is
documented as stale, not silently reused.

### 13.3 Fuzz

The independent `tests/reference-model.ts` gains a `quote(...)` method. The fuzz
action generator adds a non-mutating quote action. After each quote, the harness
asserts:

- quote fills and totals equal the reference model;
- the reference state is unchanged;
- the database state hash is unchanged;
- the quote never exposes a maker user id.

The reference model remains independent of `src/` and implements the matching
and fee rules a second time.

### 13.4 Scale and query-plan evidence

`npm run test:scale` runs both:

- the existing 500 pairs / 1,000 positions settlement test;
- the M5 10,000-market query-plan test.

`npm run explain:m5` prints raw `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` output
for the six read shapes in section 11.2.

### 13.5 Demo

`npm run demo:m5` resets the database and demonstrates:

1. categories/tags seeded and assigned to drafts; metadata frozen at open;
2. filters, all four sorts, cursor paging, and invalid-cursor rejection;
3. a no-trade market returning null price/probability, then a one-sided book
   returning nullable spread, then a two-sided book returning a midpoint;
4. effective depth at 1/2/5 cents, including a mint-equivalent ask;
5. a 24h volume and change example from executed trades;
6. price-history buckets with no identities;
7. quote vs execution with multiple levels, partial fill, transfer + mint, and
   self-trade cancellation;
8. quote side-effect snapshot;
9. risk-score factors and deterministic repeat;
10. each admin read endpoint with an allowed role and a wrong-role denial;
11. a read rate-limit 429;
12. reconciliation after all reads (zero mismatches).

## 14. Security and privacy

- No new write path moves money. Quote runs in a read-only transaction.
- Quote does not expose maker order ids or user ids; it exposes only the
  caller's own self-trade-cancelled orders.
- Price history returns aggregates only; no user, order owner, or trade
  participant identity.
- Market detail and list expose no participant identities; the public log keeps
  its existing participant redaction.
- Admin read APIs check the exact role allow-list per route. Wrong-role and
  plain-user tests are required.
- Admin audit contains administrator actor ids and roles, not participant
  identities. Access is role-checked and rate-limited.
- Categories/tags are owner/migration-managed; runtime cannot invent taxonomy.
- Cursors are opaque but not signed. Tampering cannot widen visibility; it can
  only produce `invalid_cursor` or a different page within the caller's allowed
  filters.
- Rate limits are per process. They are not a distributed denial-of-service
  defense. A production deployment needs a shared limiter and trusted proxy
  configuration, as documented in M4.
- The risk score is a heuristic. It is not a safety guarantee, not investment
  advice, and not a prediction of the outcome.

## 15. Explicit non-goals

- No real money, deposits, withdrawals, custody, payment processor, or KYC
  vendor.
- No AMM, house book, or platform counterparty.
- No UI, chart, country page, Arabic or other localization.
- No category/tag CRUD API, tag moderation, or taxonomy hierarchy in M5.
- No full-text search, personalized ranking, recommendations, or machine
  learning.
- No surveillance rules, alerts, cases, compliance decisions, or the older M5
  integrity workflow.
- No order-book historical snapshots. Price history is executed trades only.
- No signed cursor or server-side cursor store.
- No total result count.
- No quote guarantee. Placement remains authoritative.

## 16. Acceptance criteria

M5 is complete only when all of the following are true:

1. Migrations 017 and 018 apply cleanly and are reversible by reset-and-migrate
   in tests.
2. Categories/tags can be assigned while draft and are frozen at open.
3. `GET /v1/markets` supports the documented filters, four sorts, cursor
   pagination, visibility, and batch permissions without N+1.
4. The market read model returns implied probability, 24h change, volume,
   spread, effective depth at 1/2/5 cents, close time, status, sources, and
   public-log link, using `null` when data does not exist.
5. Price history uses executed trades only, documents buckets, omits empty
   buckets, and exposes no identities.
6. `POST /v1/markets/:marketId/quote` is side-effect-free and matches execution
   for partial fills, self-trade cancellation, multiple levels, transfer, mint,
   fees, residual reservation, and net cash.
7. The quote is in the independent fuzz reference model.
8. The resolution-risk formula is deterministic, returns 0-100 with factor
   points summing to the score, and includes `resolution-risk-v1`.
9. Each admin read endpoint has an explicit role allow-list and a wrong-role
   test; a plain user is denied.
10. Read endpoints are rate-limited and paginated where they return collections.
11. At 10,000 markets, the query plans and query-count budget are captured, and
    no read performs a query per row.
12. `npm run typecheck`, `npm test`, `npm run test:fuzz`, `npm run test:scale`,
    every demo, and `npm run explain:m5` have raw output in the milestone
    report.
13. README documents the read APIs, semantics, risk formula, rate limits, and
    known limits.
14. No existing test is weakened, skipped, or deleted to make M5 pass. Any
    changed assertion has a root-cause explanation in the commit and report.
15. No real money, AMM, house book, or UI is added.

## 17. Decisions requested

Approval of this document approves the following specific choices:

1. Categories/tags are assigned only while draft, through existing market
   creation/spec-update routes, and frozen at open. No taxonomy CRUD API.
2. The list returns pricing summaries but not full depth; full depth belongs to
   the market detail read.
3. Implied probability uses the effective-book midpoint first, then the last
   executed YES price, then `null`.
4. 24-hour change is last-trade-to-last-trade in YES price.
5. Depth is effective executable depth, including mint equivalence, not raw
   side/outcome rows.
6. Quote requires authentication and returns no maker identities or maker order
   ids, only the caller's own self-trade cancellations.
7. Admin read role matrix is as printed in section 9.1.
8. The resolution-risk formula is the five-factor `resolution-risk-v1` formula
   in section 8.2.
9. Read/quote/admin rate limits are per-process fixed windows with the defaults
   in section 10.
10. Existing trades and public-log reads gain limit/cursor pagination, and the
    book caps each side at 20 levels.

If any of these should change, the implementation should wait for the revised
decision. No M5 code will be written before approval.
