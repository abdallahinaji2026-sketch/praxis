# PRAXIS M2 — schema proposal (for approval)

Status: **proposed, not implemented**. M1 remains unchanged until approved.

Scope: market accounts, share ledger, limit orders, matching, fees, cancellation,
settlement/void, minimal `resolve`, reconciliation, tests, demo. No real money,
no AMM, no market spec fields, no dispute flow, no public log, no permissions
function, no `/quote`, no UI.

---

## 1. Design decisions that need sign-off

1. **Void refund basis.** See section 7.2. Recommendation: refund the
   **primary/mint basis**, which travels with shares on secondary transfers.
   This is the only rule that makes `collateral = 0` after void without
   clawing back sellers. Literal "last purchase price" refunds can exceed
   collateral after a secondary trade, so they are not solvable without an
   explicit shortfall/clawback rule.
2. **Buy-order fee buffer.** A buy order reserves
   `remaining * (limit_price + fee_buffer)`, where
   `fee_buffer = ceil(taker_fee_bps / 400)` cents per share (2c at 700 bps).
   This guarantees the taker fee can always be paid, while unused buffer is
   released on fill/cancel. `user_cash_reserved` still equals the exact sum of
   per-order reservations.
3. **Sell-side share reservation.** Sell orders reserve shares per order
   (`orders.reserved_shares`), because matching must never make a position
   negative. Cash reservation is buy-only.
4. **Self-trade prevention.** If the best maker is the taker's own order,
   the engine cancels that resting maker (releasing its reservation) and
   continues. The taker is never cancelled. This is deterministic and leaves
   no crossed own order.
5. **Idempotency reuse.** M2 reuses `idempotency_keys` (same actor + key
   namespace as M1). A small mapping table
   `transaction_idempotency` lets one completed key cover several cash/share
   transactions created in the same DB transaction. No second idempotency
   namespace.
6. **Share issuer accounts.** Every market gets one `market_issuer` share
   account per outcome. Minting debits the issuer; burning credits it. This is
   what keeps every share transaction balanced while user positions stay
   nonnegative.
7. **Position lots.** `position_lots` records the remaining shares and their
   primary basis price. Transfer moves lots FIFO; mint creates lots. This makes
   void refunds exact integer arithmetic and supports
   `sum(remaining * basis_price) = collateral`.

---

## 2. Migration layout

- `005_m2_schema.sql` — enums, market columns, orders, trades, share ledger,
  lots, settlements, indexes, idempotency mapping/backfill.
- `006_m2_invariants.sql` — append-only guards, share completeness/pair
  enforcement, balance triggers, reservation checks, collateral/book checks,
  settlement checks, helper functions.
- `007_m2_privileges.sql` — grants/revokes, security-definer ownership,
  sequence grants.

All DDL is migration-only. No floats; money is `BIGINT` cents, shares are
`BIGINT`, prices are `SMALLINT` cents in `1..99`. All timestamps are
`TIMESTAMPTZ` (UTC).

---

## 3. Enums

```sql
CREATE TYPE outcome AS ENUM ('YES', 'NO');
CREATE TYPE market_resolution AS ENUM ('YES', 'NO', 'VOID');
CREATE TYPE order_side AS ENUM ('buy', 'sell');
CREATE TYPE order_status AS ENUM ('open', 'partially_filled', 'filled', 'cancelled');
CREATE TYPE trade_kind AS ENUM ('transfer', 'mint');
CREATE TYPE trade_role AS ENUM ('maker', 'taker');
CREATE TYPE share_account_type AS ENUM ('user_position', 'market_issuer');
CREATE TYPE share_tx_type AS ENUM ('mint', 'transfer', 'burn');
CREATE TYPE transaction_kind AS ENUM ('cash', 'share');
```

`markets.status` stays as M1 (`draft/open/closed/proposed/resolved/voided`).
M2 only supports `open -> resolved|voided`; the full state machine is M3.

---

## 4. Tables

### 4.1 `markets` (alter)

```sql
ALTER TABLE markets
  ADD COLUMN taker_fee_bps INTEGER NOT NULL DEFAULT 700
      CHECK (taker_fee_bps BETWEEN 0 AND 10000),
  ADD COLUMN resolution market_resolution,
  ADD COLUMN resolved_at TIMESTAMPTZ,
  ADD COLUMN resolved_by UUID REFERENCES users(id);

ALTER TABLE markets
  ADD CONSTRAINT markets_resolution_consistent CHECK (
    (status = 'resolved' AND resolution IN ('YES', 'NO'))
    OR (status = 'voided' AND resolution = 'VOID')
    OR (status NOT IN ('resolved', 'voided') AND resolution IS NULL)
  ),
  ADD CONSTRAINT markets_resolved_by_consistent CHECK (
    (resolution IS NOT NULL) = (resolved_at IS NOT NULL)
    AND (resolution IS NOT NULL) = (resolved_by IS NOT NULL)
  );
```

A market creation transaction must create exactly:

- one `market_collateral` cash account,
- one `market_fees` cash account,
- one `market_issuer` share account for `YES`,
- one `market_issuer` share account for `NO`.

Enforced by a deferred constraint trigger on `markets`, plus partial unique
indexes:

```sql
CREATE UNIQUE INDEX accounts_one_collateral_per_market
  ON accounts (market_id) WHERE account_type = 'market_collateral';
CREATE UNIQUE INDEX accounts_one_fees_per_market
  ON accounts (market_id) WHERE account_type = 'market_fees';
CREATE UNIQUE INDEX accounts_one_available_per_user
  ON accounts (user_id) WHERE account_type = 'user_cash_available';
CREATE UNIQUE INDEX accounts_one_reserved_per_user
  ON accounts (user_id) WHERE account_type = 'user_cash_reserved';

CREATE UNIQUE INDEX share_accounts_one_position
  ON share_accounts (user_id, market_id, outcome)
  WHERE account_type = 'user_position';
CREATE UNIQUE INDEX share_accounts_one_issuer
  ON share_accounts (market_id, outcome)
  WHERE account_type = 'market_issuer';
```

### 4.2 Idempotency mapping (generalises M1)

One M2 operation (a trade, a settlement) may post several cash transactions and
one share transaction. A single `idempotency_keys` row covers all of them.

```sql
CREATE TABLE transaction_idempotency (
  transaction_kind transaction_kind NOT NULL,
  transaction_id UUID NOT NULL,
  actor_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (transaction_kind, transaction_id),
  FOREIGN KEY (actor_id, idempotency_key)
    REFERENCES idempotency_keys (actor_id, idempotency_key)
);
```

- Backfill from `idempotency_keys.transaction_id` for M1 rows.
- Replace `assert_ledger_transaction_has_idempotency()` so a cash transaction
  is covered when its mapping row points at a completed key owned by the same
  actor. The existing `transaction_id` column stays for M1 compatibility but
  is no longer the coverage mechanism.
- Change `idempotency_keys_completion` so a completed row may have
  `transaction_id IS NULL` (business operations that move no cash, e.g. a sell
  order placement).
- One key can cover many transactions; `(transaction_kind, transaction_id)` is
  unique, so one transaction cannot be claimed by two keys.
- Completed idempotency rows remain immutable.

### 4.3 `share_accounts` (positions + issuers)

```sql
CREATE TABLE share_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_type share_account_type NOT NULL,
  user_id UUID REFERENCES users(id),
  market_id UUID NOT NULL REFERENCES markets(id),
  outcome outcome NOT NULL,
  balance_shares BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT share_accounts_shape CHECK (
    (account_type = 'user_position' AND user_id IS NOT NULL)
    OR (account_type = 'market_issuer' AND user_id IS NULL)
  ),
  CONSTRAINT share_accounts_nonnegative CHECK (
    balance_shares >= 0 OR account_type = 'market_issuer'
  ),
  UNIQUE (id, market_id, outcome)
);
```

A user position is the row `(user_id, market_id, outcome)`. `balance_shares`
is a cached balance maintained only by the security-definer trigger.

### 4.4 `share_transactions` / `share_entries`

```sql
CREATE TABLE share_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tx_type share_tx_type NOT NULL,
  market_id UUID NOT NULL REFERENCES markets(id),
  actor_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, market_id)
);

CREATE TABLE share_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id UUID NOT NULL,
  account_id UUID NOT NULL,
  market_id UUID NOT NULL,
  outcome outcome NOT NULL,
  amount_shares BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT share_entries_nonzero CHECK (amount_shares <> 0),
  UNIQUE (transaction_id, account_id),
  FOREIGN KEY (transaction_id, market_id)
    REFERENCES share_transactions (id, market_id),
  FOREIGN KEY (account_id, market_id, outcome)
    REFERENCES share_accounts (id, market_id, outcome)
);
```

Rules, mirroring the cash ledger:

- append-only, no `UPDATE`/`DELETE`/`TRUNCATE`;
- entries must be inserted in the same DB transaction as the header;
- deferred `COUNT >= 2` and `SUM(amount_shares) = 0`;
- a `share_transactions` row must be covered by a completed idempotency key
  through `transaction_idempotency` (`transaction_kind = 'share'`);
- balance applied incrementally by `apply_share_entry()` (SECURITY DEFINER,
  owned by `praxis_ledger_writer`);
- deterministic `lock_share_accounts(uuid[])` helper.

Pair semantics enforced by a deferred trigger on `share_transactions`:

- **mint**: exactly 4 entries: two user credits (one YES, one NO, equal `q`)
  and two issuer debits (YES `-q`, NO `-q`). No other signs.
- **transfer**: exactly 2 entries: one user debit, one user credit, same
  market/outcome, equal magnitude. No issuer entries.
- **burn**: issuer credits only, user debits only. Total YES burned equals
  total NO burned; issuer credits equal user debits per outcome. This covers
  settlement and void, which close all positions.

There is no share reversal in M2. A wrong trade is an incident for
reconciliation, not silently reversed; cash reversal semantics stay as M1.

### 4.5 `position_lots` (primary basis)

```sql
CREATE TABLE position_lots (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  share_account_id UUID NOT NULL REFERENCES share_accounts(id),
  basis_price_cents SMALLINT NOT NULL CHECK (basis_price_cents BETWEEN 1 AND 99),
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  remaining_quantity BIGINT NOT NULL CHECK (
    remaining_quantity >= 0 AND remaining_quantity <= quantity
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ
);
```

- Only decreases to `remaining_quantity` are allowed after insert; basis,
  quantity and account are immutable.
- `sum(remaining_quantity)` per share account must equal
  `share_accounts.balance_shares` (deferred check).
- `sum(remaining_quantity * basis_price_cents)` per market must equal
  `market_collateral.balance_cents` (deferred check). This is the void-solvency
  invariant.
- On transfer, seller lots are consumed FIFO and buyer lots are created with
  the **same basis price**; on mint, new lots use the execution price.
- On settlement/void, every lot is closed to zero.

### 4.6 `orders`

```sql
CREATE TABLE orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  user_id UUID NOT NULL REFERENCES users(id),
  market_id UUID NOT NULL REFERENCES markets(id),
  side order_side NOT NULL,
  outcome outcome NOT NULL,
  price_cents SMALLINT NOT NULL CHECK (price_cents BETWEEN 1 AND 99),
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  filled_quantity BIGINT NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0),
  remaining_quantity BIGINT NOT NULL CHECK (remaining_quantity >= 0),
  reserved_cents BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cents >= 0),
  reserved_shares BIGINT NOT NULL DEFAULT 0 CHECK (reserved_shares >= 0),
  fee_buffer_cents SMALLINT NOT NULL DEFAULT 0 CHECK (fee_buffer_cents >= 0),
  status order_status NOT NULL DEFAULT 'open',
  placement_actor_id UUID NOT NULL,
  placement_idempotency_key TEXT NOT NULL,
  cancelled_by UUID REFERENCES users(id),
  cancel_idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CHECK (filled_quantity + remaining_quantity = quantity),
  CHECK (remaining_quantity <= quantity),
  CHECK (placement_actor_id = user_id),
  CHECK (
    (side = 'buy' AND reserved_shares = 0)
    OR (side = 'sell' AND reserved_cents = 0)
  ),
  CHECK (
    status NOT IN ('open', 'partially_filled')
    OR (side = 'buy' AND reserved_cents =
        remaining_quantity * (price_cents + fee_buffer_cents))
    OR (side = 'sell' AND reserved_shares = remaining_quantity)
  ),
  CHECK (
    (status = 'open' AND filled_quantity = 0 AND remaining_quantity > 0)
    OR (status = 'partially_filled' AND filled_quantity > 0 AND remaining_quantity > 0)
    OR (status = 'filled' AND remaining_quantity = 0)
    OR (status = 'cancelled')
  ),
  CHECK (
    status NOT IN ('filled', 'cancelled')
    OR (reserved_cents = 0 AND reserved_shares = 0)
  ),
  CHECK ((cancelled_by IS NULL) = (cancel_idempotency_key IS NULL)),
  CHECK (status <> 'cancelled' OR
         (cancelled_by IS NOT NULL AND cancel_idempotency_key IS NOT NULL)),
  FOREIGN KEY (placement_actor_id, placement_idempotency_key)
    REFERENCES idempotency_keys (actor_id, idempotency_key),
  FOREIGN KEY (cancelled_by, cancel_idempotency_key)
    REFERENCES idempotency_keys (actor_id, idempotency_key)
);
```

`sequence` is the price-time tiebreaker. Book indexes:

```sql
CREATE INDEX orders_book_buy_idx
  ON orders (market_id, outcome, price_cents DESC, sequence)
  WHERE status IN ('open', 'partially_filled') AND side = 'buy';
CREATE INDEX orders_book_sell_idx
  ON orders (market_id, outcome, price_cents, sequence)
  WHERE status IN ('open', 'partially_filled') AND side = 'sell';
```

Deferred checks after every order insert/update:

- `sum(reserved_cents)` over that user's open/partial buy orders equals the
  user's `user_cash_reserved` account balance;
- for each `(user, market, outcome)`, `sum(reserved_shares)` over open/partial
  sell orders is `<= user_position.balance_shares`;
- `sum(trade_legs.quantity)` per order equals `filled_quantity`;
- no crossed book remains (section 8).

### 4.7 `trades` / `trade_legs`

```sql
CREATE TABLE trades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  kind trade_kind NOT NULL,
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  taker_order_id UUID NOT NULL REFERENCES orders(id),
  maker_order_id UUID NOT NULL REFERENCES orders(id),
  principal_transaction_id UUID NOT NULL UNIQUE
    REFERENCES ledger_transactions(id),
  share_transaction_id UUID NOT NULL UNIQUE
    REFERENCES share_transactions(id),
  fee_transaction_id UUID UNIQUE REFERENCES ledger_transactions(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (taker_order_id <> maker_order_id)
);

CREATE TABLE trade_legs (
  trade_id UUID NOT NULL REFERENCES trades(id),
  order_id UUID NOT NULL REFERENCES orders(id),
  role trade_role NOT NULL,
  side order_side NOT NULL,
  outcome outcome NOT NULL,
  price_cents SMALLINT NOT NULL CHECK (price_cents BETWEEN 1 AND 99),
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  cash_cents BIGINT NOT NULL,
  fee_cents BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  PRIMARY KEY (trade_id, order_id),
  UNIQUE (trade_id, role)
);
```

Deferred checks:

- exactly one maker leg and one taker leg;
- both leg quantities equal `trades.quantity`;
- `transfer`: same outcome, one buy and one sell, cash sums to zero;
- `mint`: both buy, outcomes differ, prices sum to 100, cash sums to
  `-100 * quantity` (the collateral credit);
- taker leg carries the fee, maker fee is zero;
- fee equals `takerFeeCents(quantity, price, market.taker_fee_bps)`;
- each leg's order belongs to the trade's market; the principal/share
  transactions belong to the operation and the market.

`trades` and `trade_legs` are append-only.

### 4.8 `settlements`

```sql
CREATE TABLE settlements (
  market_id UUID PRIMARY KEY REFERENCES markets(id),
  resolution market_resolution NOT NULL,
  actor_id UUID NOT NULL REFERENCES users(id),
  idempotency_actor_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  payout_transaction_id UUID UNIQUE REFERENCES ledger_transactions(id),
  burn_transaction_id UUID UNIQUE REFERENCES share_transactions(id),
  total_pairs BIGINT NOT NULL CHECK (total_pairs >= 0),
  total_payout_cents BIGINT NOT NULL CHECK (total_payout_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (idempotency_actor_id, idempotency_key),
  FOREIGN KEY (idempotency_actor_id, idempotency_key)
    REFERENCES idempotency_keys (actor_id, idempotency_key)
);
```

`resolution` is `YES`, `NO`, or `VOID`. `market.status` becomes `resolved` for
YES/NO and `voided` for VOID. Immutable after insert.

---

## 5. Matching semantics

All matching for a market happens under one transaction-scoped advisory lock:

```sql
SELECT pg_advisory_xact_lock(hashtextextended('praxis:market:' || $1::text, 0));
```

No global lock. Orders are matched immediately after placement, in the same DB
transaction that reserves cash/shares and writes the ledger entries.

### 5.1 Effective prices

- **Transfer**: buy YES vs sell YES, or buy NO vs sell NO.
  Execution price = resting maker's limit price.
- **Mint**: buy YES vs buy NO. Let the maker's YES-implied price be
  `p_yes = 100 - maker_no_price` when the maker is buy NO, or
  `maker_yes_price` when the maker is buy YES. The taker fills at the maker's
  price; the complementary leg is `100 - p_yes`. Both principals together fund
  exactly 100 cents per pair into `market_collateral`.
- A sell never mints. Sells only transfer existing shares.

Taker limit check:

- buy YES limit `L`: transfer ask `<= L`, or mint with `100 - no_bid <= L`;
- buy NO limit `L`: transfer ask `<= L`, or mint with `100 - yes_bid <= L`;
- sell YES limit `L`: best YES bid `>= L`;
- sell NO limit `L`: best NO bid `>= L`.

Candidate selection: compare the taker's effective execution price, then the
maker's `sequence` (price-time priority). Fill
`min(taker.remaining, maker.remaining)`. Repeat until the taker cannot cross.
The taker rests if quantity remains. Partial fills are integer shares.

### 5.2 Cash and share flows

Placement:

- buy: `available -> reserved` for
  `remaining * (limit_price + fee_buffer)` (`order_reserve`);
- sell: no cash movement; `reserved_shares = remaining`.

Each fill:

1. release the filled portion of every buy reservation to available
   (`order_release`);
2. principal (`trade_cash`):
   - transfer: buyer available -> seller available at execution price;
   - mint: both buyers' available -> market collateral, total 100/ppair;
3. taker fee (`fee_charge`), if non-zero: taker available -> market fees;
4. share movement (`mint` or `transfer`), including lot movement.

Cancellation:

- buy: `reserved -> available` for the remaining reservation
  (`order_release`);
- sell: release `reserved_shares`;
- status `cancelled`; repeat cancellation is a no-op.

### 5.3 Fees

Pure function, exported and unit-tested:

```text
takerFeeCents(qty, priceCents, feeBps) =
  ceil(feeBps * qty * priceCents * (100 - priceCents) / 1_000_000)
```

Default `feeBps = 700` (0.07). Maker fee is always 0. The fee is computed per
fill, rounded up once per fill, and inserted as its own `fee_charge` cash
transaction into the market's `market_fees` account.

### 5.4 Self-trade

If the best candidate maker belongs to the taker, cancel that maker order
(release its reservation), record no trade, and continue matching. Never match
a user against themselves.

---

## 6. Settlement and void

`resolveMarket(marketId, resolution, actorId, idempotencyKey)` is the minimal
M2 admin operation. No public state machine or log; M3 owns those.

One DB transaction, under the market advisory lock:

1. Lock/read market. If already settled with the same resolution, return the
   stored settlement (idempotent by state and by key). If settled differently,
   return `409 market_already_resolved`.
2. Cancel all open/partial orders, releasing cash and share reservations.
   One aggregated `order_release` cash transaction per affected user set is
   allowed (one entry per reserved account).
3. Compute payouts:
   - **YES/NO**: each winning position pays `100 * shares`; losing pays 0.
   - **VOID**: each position pays
     `sum(lot.remaining_quantity * lot.basis_price_cents)` (primary basis).
4. One `market_settlement` or `market_void_refund` cash transaction:
   debit `market_collateral` by the total, credit each user's available
   account once.
5. One `burn` share transaction: every user position negative, both issuer
   accounts positive; total YES burned = total NO burned = outstanding pairs.
6. Close every position lot to zero and set `closed_at`.
7. Insert `settlements`, set `markets.status/resolution/resolved_at/resolved_by`.
8. Deferred checks at commit: collateral exactly 0, all user positions 0, all
   issuer balances 0, no open orders, no remaining lots, settlement row
   present.

If there are no positions, collateral must already be 0; no empty cash/share
transaction is written. Every written transaction is still balanced and
covered by the one idempotency key.

### 6.1 Void solvency (the key decision)

A transfer moves cash between users but does not change
`market_collateral`. If a YES share minted at 60 later trades at 90, the buyer
paid 90, but the market still holds only 100 per pair. Refunding the buyer 90
and the NO holder 40 would require 130 from a 100 collateral pool. Therefore:

- **M2 void refunds the primary/mint basis**, not the last secondary trade
  price. `position_lots.basis_price_cents` moves with shares on transfer.
- This makes `sum(lot basis) = collateral` exact, so void always pays exactly
  the collateral and leaves 0.
- The secondary buyer's actual trade price is recorded on `trade_legs` and is
  available for reporting; the difference is a settled P2P transfer.

If you require literal last-purchase-price refunds, we need an explicit
clawback/shortfall rule, which I do not recommend for M2.

---

## 7. Invariants and enforcement

Database-enforced (deferred where multiple transactions are involved):

1. Cash ledger: M1 rules unchanged.
2. Share ledger: append-only; `>= 2` entries; sum 0; same DB transaction as
   header; balanced per share transaction; user positions nonnegative.
3. Mint/burn only in YES+NO pairs; transfer only same outcome; no issuer entry
   in a transfer.
4. `collateral = 100 * outstanding_pairs`, where
   `outstanding_pairs = total user YES = total user NO`; issuer balances are
   the negatives.
5. `sum(open buy orders.reserved_cents) = user_cash_reserved` per user.
6. `sum(open sell orders.reserved_shares) <= user_position.balance_shares`
   per user/market/outcome.
7. Per-order reservation formulas (buy cash, sell shares) hold exactly.
8. `sum(trade_legs.quantity) = orders.filled_quantity` per order.
9. Trade legs are consistent with kind, prices, cash, and fee.
10. `sum(position_lots.remaining * basis_price) = collateral` per market.
11. `sum(position_lots.remaining) = share_accounts.balance_shares` per account.
12. No crossed book: best YES bid < best YES ask, best NO bid < best NO ask,
    and best YES bid + best NO bid < 100.
13. Resolved/voided market: collateral 0, no open orders, all positions 0,
    all issuer balances 0, all lots closed.
14. Every cash and share transaction is covered by a completed idempotency key
    owned by its actor.

Reconciliation extends the M1 report with:

- share balance recomputation vs. `share_accounts.balance_shares`;
- invalid/unbalanced share transactions;
- reservation mismatches and over-reserved sell orders;
- order fill mismatches;
- collateral, pair, and lot-basis mismatches;
- crossed books;
- market-state violations;
- fee mismatches between `trade_legs.fee_cents` and fee cash entries.

`ok` is true only when every list is empty.

---

## 8. API surface (minimal)

All money/state-changing routes require `Idempotency-Key`.

- `POST /v1/markets/:marketId/orders`
  body: `userId`, `side`, `outcome`, `priceCents` (string), `quantity`
  (string). Places, reserves, matches immediately; returns order + fills.
- `POST /v1/orders/:orderId/cancel`
  body: `actorId`. Idempotent; releases the remaining reservation.
- `POST /v1/admin/markets/:marketId/resolve`
  body: `actorId`, `resolution` (`YES|NO|VOID`). Temporary M2 admin; M4 adds
  permissions.
- `GET /v1/markets/:marketId/book`
- `GET /v1/markets/:marketId/trades`
- `GET /v1/markets/:marketId/positions?userId=...`
- `GET /v1/reconciliation` (extended report)

No `/quote`, no faucet changes, no UI.

---

## 9. Tests and demo

Test suites:

1. **Unit**: fee function boundaries (`p=1/50/99`, qty 1, large qty, bps
   configurable), price-time ordering, reservation formulas, lot FIFO.
2. **Property/fuzz**: random place/cancel/match/resolve sequences against an
   in-memory reference model. Compare orders, fills, cash/reserved balances,
   positions, lots/basis, collateral, fees, and settlement results exactly
   after every operation.
3. **Concurrency**: 100+ parallel orders on one market; 100+ across several
   markets. Assert no double fills, no lost updates, all invariants hold.
4. **Idempotency**: exact replay for place, cancel, and settle; same key with a
   different request hash returns 409; concurrent duplicates.
5. **Acceptance**: A buys 100 YES at 60c, B takes the opposite side (NO at
   40c), market resolves YES: A receives 10,000c, B receives 0, taker fee
   recorded in market fees, collateral 0, reconciliation zero mismatches.
6. **Tamper**: direct balance UPDATE, share entry UPDATE/DELETE, unbalanced
   share transaction, unpaired mint, negative share insert, order reservation
   mismatch, crossed-book injection, double settlement.
7. **M1 regression**: all 30 existing tests still pass.

Demo (`npm run demo:m2`, plus keeping `npm run demo` for M1):

- reset, migrate, seed users/faucet/market;
- run the acceptance scenario and print every cash/share movement;
- attempt the tamper cases above and print the database rejection;
- attempt a second settlement and show no double payout;
- finish with reconciliation reporting zero mismatches.

---

## 10. Approval checklist

Please approve or change:

- [ ] overall schema (sections 3–4);
- [ ] idempotency mapping approach (section 4.2);
- [ ] fee buffer and sell-share reservation (section 1.2–1.3);
- [ ] self-trade = cancel resting maker (section 5.4);
- [ ] **void refunds at primary/mint basis**, not last trade price
      (section 6.1);
- [ ] minimal API surface (section 8).

No implementation starts until this is approved.
