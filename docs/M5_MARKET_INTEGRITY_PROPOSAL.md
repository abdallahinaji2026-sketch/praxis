# M5 - Market integrity and compliance operations

Status: **proposed, not implemented**. Baseline: `a9e421b` (M4 review).

M5 adds an admin-only market integrity and compliance operations layer on top of
the M1-M4 backend. It turns the capture-only `surveillance_events` hook into a
deterministic detection pipeline, adds alert and case handling, and closes the
M4 gap where KYC and restriction changes are not recorded in an append-only
compliance decision log.

M1/M2 accounting, matching, fees, settlement, and M3 lifecycle rules are
unchanged. M5 adds no UI, no Arabic or localization layer, and no real-money
rail. Real-money deposit and withdrawal remain permanently denied as
`real_money_not_enabled`.

---

## 1. Scope and fixed decisions

M5 adds:

- a versioned rule catalog and a deterministic, idempotent integrity scanner;
- immutable alerts with reproducible evidence;
- an alert-to-case workflow with assignment, notes, review, and separation of
  duties;
- an append-only compliance decision log for KYC, restrictions, and case
  dispositions;
- audited restriction creation and early termination;
- a new `integrity_analyst` admin role, with the existing `compliance` role as
  the decision-maker;
- admin-only HTTP APIs for all of the above.

The following decisions are final for this milestone:

1. **English only, no UI.** All API text, reasons, errors, documentation,
   fixtures, and demos are English. M5 contains no Arabic copy and no
   localization layer. There is no web, mobile, or desktop client in M5.
2. **Play money only.** `currency` has exactly one value, `PLAY`. M5 does not
   add a payment processor, custody, card rail, bank rail, or real payout.
   Real-money deposit and withdrawal stay `403 real_money_not_enabled`.
3. **Admin-only.** Every M5 route requires an authenticated actor plus an
   integrity or compliance admin role. No participant-facing integrity route
   exists, and no surveillance, alert, case, or decision data is public.
4. **Human in the loop.** Detection creates review signals. It never
   automatically restricts an account, voids a market, settles a market,
   reverses a trade, or changes a resolution. Every adverse action requires a
   compliance decision.
5. **No M1/M2/M3 behavior change.** M5 does not change ledger postings, share
   postings, matching, fees, settlement math, market transitions, resolution,
   disputes, or the public log. It does not add maker-side eligibility checks
   or cancel resting orders.
6. **Build on the existing capture hook.** M5 enriches
   `surveillance_events` for trade legs and self-trade prevention, but it does
   not rewrite historical rows. Canonical `trades`, `trade_legs`, `orders`, and
   `order_events` remain the source of truth where they are more precise.
7. **Append-only evidence and decisions.** Alerts, alert reviews, case events,
   and compliance decisions are append-only. A mistake is corrected by a new
   record, never by mutating history.
8. **Same transaction, same connection.** Every compliance write and its
   decision-log row commit or roll back together, on the connection that
   performed the write.
9. **Deterministic scanning, no ML.** Rules are fixed SQL queries with typed,
   versioned thresholds. There is no scoring model, no black box, and no
   runtime rule editing.
10. **No historical backfill.** The scanner starts at the M5 migration
    baseline. M5 does not retroactively alert on pre-M5 order or trade history.
    A baseline snapshot records current KYC and restriction state for audit.

---

## 2. Context

M3 added `surveillance_events` deliberately as a data hook, not a detection
system:

- `order_placed`, `order_updated`, and `trade` events are captured;
- the table is append-only and admin-only;
- `ops_alerts` carries only `tick_stale`;
- no rule, score, alert, case, or enforcement logic exists.

M4 added authenticated identity, KYC state, jurisdiction policy, restrictions,
and server-authoritative permissions. It also left four operational gaps that
M5 must address:

| M4 gap | Consequence | M5 response |
| --- | --- | --- |
| `surveillance_events` captures data only | Nobody is alerted to manipulation-shaped behavior | Versioned rules, deterministic scanner, immutable alerts |
| Self-trade prevention is visible only in `order_events` | Repeated self-trade attempts are not in the surveillance stream | `self_trade_prevented` surveillance event |
| Trade surveillance has no participant, side, or price | Counterparty and wash-like analysis requires joins | `trade_leg` surveillance event with user, side, outcome, price, quantity, and fee |
| KYC and restriction changes bypass `admin_audit_log` | There is no reason-bearing, append-only compliance decision record | `compliance_decisions` written by triggers in the same transaction |
| `account_restrictions` are owner/migration-only | Compliance cannot impose or end a restriction through the product | Audited restriction create/end APIs with required reasons |
| No case workflow | Alerts cannot be triaged, assigned, evidenced, or decided | Cases, case events, alert reviews, and dispositions |
| No integrity role | Every admin action uses a lifecycle role | `integrity_analyst`, with `compliance` as reviewer |

The product material describes trust, compliance, fraud prevention, and
no-real-money operation as core to the MVP. M5 is backend trust infrastructure
for those goals. It is not a country page, a language feature, or a UI.

---

## 3. Design principles

1. **A detection is a signal, not a finding.** An alert says "this pattern is
   worth review." It does not assert manipulation. The case decision is the
   finding.
2. **Evidence is immutable.** The event data an alert points at is append-only.
   Alerts and reviews are append-only. Case history is append-only.
3. **Detection is reproducible.** Given the same rule version, the same bucket,
   and the same database state, the same alert rows are produced. There is no
   randomness, sampling, or model drift.
4. **Authorization is server-authoritative.** The route checks the role, and
   the database trigger re-checks the actor and role. A client-supplied role,
   actor id, or decision flag is ignored.
5. **Separation of duties is enforced, not suggested.** The analyst who opened,
   investigated, assigned, or submitted a case cannot decide it. The database
   rejects the close.
6. **One transaction.** A restriction and its decision, a KYC change and its
   decision, and a case closure and its decision share one transaction. There is
   no partial compliance action.
7. **Fail closed.** Missing role context, missing reason, unknown rule, unknown
   alert, closed case, or stale case version is a rejection. None of them
   silently degrades to "allow."
8. **No silent history.** Every KYC, restriction, and case decision records
   before and after state, actor, role, reason, and links. A migration baseline
   records the starting point where history is unavailable.
9. **Minimize lock scope.** M5 adds one new lock level, the case row, before the
   existing profile-row step. It takes no market, cash, or share locks.
10. **No public exposure.** Surveillance and compliance data can identify
    users. Only authenticated admins see it. The public log is unchanged.

---

## 4. Data model

### 4.1 Enums, roles, and status values

`admin_role` gains one value:

- `integrity_analyst` - triage, case work, notes, and review submission.

The existing `compliance` role becomes the reviewer and decision-maker for
integrity cases, KYC, and restrictions. `system` remains internal-only and
cannot decide a case or impose a restriction.

`surveillance_event_type` gains two values:

- `trade_leg` - one row per trade leg, with participant, order, side, outcome,
  price, quantity, cash, and fee;
- `self_trade_prevented` - one row per `order_events` row with
  `event_type = 'self_trade_cancelled'`.

New enums:

| Enum | Values | Purpose |
| --- | --- | --- |
| `alert_severity` | `low`, `medium`, `high`, `critical` | Snapshot of the rule's severity at detection |
| `integrity_subject_type` | `user`, `user_market`, `user_pair` | Alert/case subject shape |
| `integrity_alert_review_action` | `dismissed`, `linked` | One review per alert |
| `integrity_case_status` | `open`, `investigating`, `pending_review`, `closed` | Case state machine |
| `integrity_case_priority` | `low`, `normal`, `high`, `urgent` | Triage priority |
| `integrity_case_event_type` | `opened`, `assigned`, `note`, `status_changed`, `alert_linked`, `decision` | Append-only case timeline |
| `compliance_decision_type` | `kyc_status`, `profile_update`, `profile_reset`, `restriction_imposed`, `restriction_ended`, `integrity_case`, `baseline_snapshot` | Decision log record type |
| `compliance_disposition` | `no_action`, `monitor`, `restrict_account` | Case outcome |

M5 reuses `public_actor_kind` (`admin`, `participant`, `system`) for the
compliance decision actor. A compliance officer is `admin` with
`actor_role = 'compliance'`; a self-service profile reset is `participant`; a
migration baseline is `system`.

### 4.2 Versioned rule catalog

Rules are immutable versions, not mutable configuration rows. A rule change is
a new row. This keeps every alert's `rule_version` meaningful.

`integrity_rules`:

| Column | Meaning |
| --- | --- |
| `code` | Stable rule code, `TEXT`, part of the primary key |
| `version` | Positive integer, part of the primary key |
| `enabled` | Whether this version is scanned |
| `severity` | `alert_severity` snapshot for alerts |
| `window_seconds` | Evaluation window, 60..86400 |
| `bucket_seconds` | Bucket width, 60..3600, at most the window |
| `cooldown_seconds` | Suppression window per subject, 0..604800 |
| `thresholds` | JSON object with typed rule parameters |
| `description` | English description |
| `created_at` | Insert time |

Key constraints and indexes:

- `PRIMARY KEY (code, version)`;
- `CHECK (bucket_seconds <= window_seconds)`;
- `CHECK (jsonb_typeof(thresholds) = 'object')`;
- no `UPDATE` or `DELETE` from the runtime; owner/migration-only inserts.

`integrity_rules_current` is a view:

```sql
CREATE VIEW integrity_rules_current AS
SELECT DISTINCT ON (code) *
  FROM integrity_rules
 ORDER BY code, version DESC;
```

`integrity_scan_state` is one row per rule code:

| Column | Meaning |
| --- | --- |
| `rule_code` | PK/FK to `integrity_rules.code` |
| `rule_version` | Version last used by the scanner |
| `last_bucket_end` | Highest fully evaluated bucket end |
| `updated_at` | Last scan progress |

The state row is locked by the scanner. Progress is monotonic. A rule version
change does not silently re-evaluate old buckets; the scanner starts using the
new version from its current position, subject to the normal recheck window.

### 4.3 Surveillance enrichment

M3's `surveillance_events` table is unchanged in shape. M5 adds two capture
triggers:

**`trade_leg`** - `AFTER INSERT ON trade_legs` inserts one surveillance row per
leg:

- `market_id`, `trade_id`, `order_id` from the leg;
- `user_id` from the order that owns the leg;
- `details`:
  - `role` (`maker` or `taker`);
  - `side` (`buy` or `sell`);
  - `outcome` (`YES` or `NO`);
  - `priceCents`;
  - `quantity`;
  - `cashCents`;
  - `feeCents`.

**`self_trade_prevented`** - `AFTER INSERT ON order_events` when
`event_type = 'self_trade_cancelled'` inserts:

- `market_id` and `order_id` from the event;
- `user_id` = `order_events.actor_id`;
- `details`:
  - `relatedOrderId`;
  - `quantity`;
  - `eventType = 'self_trade_cancelled'`.

The existing `trade` header event remains for compatibility. Detection that
needs a participant view uses `trade_leg`; detection that needs a trade header
uses `trades`. Both are append-only. No historical rows are rewritten.

### 4.4 Alerts

`integrity_alerts` is the immutable observation record:

| Column | Meaning |
| --- | --- |
| `id` | UUID primary key |
| `sequence` | `BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE`, for stable paging |
| `rule_code`, `rule_version` | Composite FK to `integrity_rules` |
| `severity` | Snapshot from the rule version |
| `subject_type` | `user`, `user_market`, or `user_pair` |
| `subject_user_id` | Primary user, required |
| `subject_user_id_2` | Second user for `user_pair`, otherwise `NULL` |
| `subject_market_id` | Market for `user_market` and `user_pair`, otherwise `NULL` |
| `subject_key` | Deterministic text key for cooldown lookup |
| `window_start`, `window_end` | The evaluated window, `window_end > window_start` |
| `dedupe_key` | SHA-256 hex, unique |
| `evidence` | JSON object with aggregates and event/order/trade ids |
| `detected_at` | Insert time |

Subject shape is database-enforced:

- `user`: no second user, no market;
- `user_market`: no second user, market required;
- `user_pair`: second user required, users distinct, market required.

`dedupe_key` is computed by the insert function from rule code, rule version,
subject key, and `window_end`. The unique constraint makes a repeated scan of
the same bucket a no-op. `subject_key` supports the cooldown check.

Indexes:

- `(rule_code, window_end DESC)`;
- `(subject_user_id, detected_at DESC)`;
- `(subject_market_id, detected_at DESC)`;
- `(severity, detected_at DESC)`;
- `(subject_key, window_end DESC)`.

Alerts are append-only. There is no status column. Triage state lives in
`integrity_alert_reviews`.

### 4.5 Alert reviews

`integrity_alert_reviews` records at most one review per alert:

| Column | Meaning |
| --- | --- |
| `id` | UUID primary key |
| `alert_id` | `UNIQUE` FK to `integrity_alerts` |
| `action` | `dismissed` or `linked` |
| `case_id` | Required for `linked`, `NULL` for `dismissed` |
| `reviewer_id` | Admin user |
| `reason` | Required non-empty text |
| `created_at` | Insert time |

A dismissed alert is not deleted. A linked alert is attached to exactly one
case. The review is append-only. The alert detail joins the review to derive
`open`, `dismissed`, or `linked` status.

### 4.6 Cases

`integrity_cases` is current state:

| Column | Meaning |
| --- | --- |
| `id` | UUID primary key |
| `case_number` | `BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE`, human-friendly |
| `title` | Required, 1..200 characters |
| `summary` | Required text, at most 4000 characters |
| `primary_user_id` | Required primary subject |
| `primary_market_id` | Optional primary market |
| `status` | `open`, `investigating`, `pending_review`, `closed` |
| `priority` | `low`, `normal`, `high`, `urgent` |
| `opened_by` | Admin who opened |
| `assigned_to` | Optional current analyst or compliance reviewer |
| `submitted_by`, `submitted_at` | Set when moved to `pending_review` |
| `closed_by`, `closed_at` | Set only when closed |
| `version` | Optimistic concurrency, incremented on every update |
| `created_at`, `updated_at` | Timestamps |

Shape constraints:

- open, investigating, and pending-review cases have no close fields;
- a closed case has both close fields;
- `pending_review` has both submission fields, and open/investigating cases
  have neither;
- a closed case may have submission fields if it came through review, or not if
  it was dismissed directly.

`primary_user_id` must be one of the linked alert subjects. A case must have at
least one linked alert. Both are enforced at commit by a deferred constraint
trigger, after the case and its alert reviews exist.

`integrity_case_events` is the append-only timeline:

| Column | Meaning |
| --- | --- |
| `id` | `BIGINT` identity primary key |
| `case_id` | FK to `integrity_cases` |
| `event_type` | `opened`, `assigned`, `note`, `status_changed`, `alert_linked`, `decision` |
| `actor_id` | Admin actor |
| `actor_role` | `integrity_analyst` or `compliance` |
| `body` | Required for `note`, `status_changed`, and `decision` |
| `details` | JSON object with structured transition/link data |
| `created_at` | Insert time |

The timeline is append-only. The case row is mutable only through the guarded
service operations; every change appends an event.

### 4.7 Compliance decisions

`compliance_decisions` is the authoritative, append-only business record for
KYC, restrictions, and case outcomes:

| Column | Meaning |
| --- | --- |
| `id` | `BIGINT` identity primary key |
| `decision_type` | `compliance_decision_type` |
| `subject_user_id` | Subject user, required for all M5 types |
| `subject_market_id` | Optional market |
| `case_id` | Optional or required depending on type |
| `restriction_id` | Required for restriction types |
| `actor_id` | Acting user |
| `actor_kind` | `admin`, `participant`, or `system` |
| `actor_role` | Required for admin and system, `NULL` for participant |
| `disposition` | Required only for `integrity_case` |
| `reason` | Required non-empty English text |
| `before_state` | JSON object or `NULL` |
| `after_state` | JSON object or `NULL` |
| `evidence` | JSON object, default `{}` |
| `created_at` | Insert time |

Shape rules:

- `kyc_status` and `profile_update`: admin/compliance, subject user required;
- `profile_reset`: participant actor, `actor_id = subject_user_id`, no role;
- `restriction_imposed` and `restriction_ended`: admin/compliance, subject user
  and restriction required;
- `integrity_case`: admin/compliance, subject user, case, and disposition
  required; restriction optional;
- `baseline_snapshot`: system actor, subject user required, no disposition.

The table is written only by trigger functions. The runtime has no direct
`INSERT`, `UPDATE`, or `DELETE` privilege. A decision cannot be edited or
deleted. There is no hash chain in M5; append-only grants and triggers are the
tamper-evidence mechanism. `public_log_entries` remains the only public hash
chain.

### 4.8 Restrictions

`account_restrictions` keeps its M4 shape and gains:

- `case_id UUID REFERENCES integrity_cases(id)`, nullable;
- an index on `case_id` where not null.

The existing append-only/no-delete trigger remains. M5 adds:

- runtime `INSERT` for compliance-authorized restriction creation;
- runtime `UPDATE (ends_at)` for early termination;
- a trigger that requires compliance context, a matching `created_by`, a
  non-empty reason, and a non-backdated `starts_at`;
- a trigger that permits `ends_at` to be set once, or moved earlier, but never
  moved later; extending a restriction requires a new row;
- a trigger that writes the matching `restriction_imposed` or
  `restriction_ended` decision.

M5 does not cancel resting orders when a restriction is imposed. A restricted
user's already-resting orders can still be filled as maker orders. The
`restricted_activity` rule makes that exposure observable as a critical alert.
Maker-side eligibility checks or restriction-triggered cancellation are a
future milestone because they would change matching and the global lock order.

---

## 5. Detection rules

### 5.1 Rule contract

Each rule version defines:

- `code` and `version`;
- `enabled`;
- `severity`;
- `window_seconds`;
- `bucket_seconds`;
- `cooldown_seconds`;
- `thresholds` JSON.

The scanner evaluates a rule at fixed bucket ends. Buckets are aligned to Unix
epoch multiples of `bucket_seconds` in UTC. For a bucket ending at `b`, the
evaluation window is `[b - window_seconds, b)`. A bucket is eligible only when
`b <= as_of - detection_lag_seconds`.

Each evaluation returns zero or more candidate subjects. For each candidate,
the scanner calls `record_integrity_alert(...)`, which:

1. reads the rule version and thresholds;
2. computes `subject_key` and `dedupe_key`;
3. checks the cooldown for the same rule code and subject key;
4. inserts the alert with `ON CONFLICT (dedupe_key) DO NOTHING`;
5. returns `inserted`, `duplicate`, `suppressed`, or `disabled`.

The alert's `evidence` includes the typed thresholds used, the aggregate
values, and the event/order/trade ids that support the candidate. This keeps
the alert reproducible even after a later rule version is introduced.

### 5.2 Default rules

| Code | Subject | Window / bucket | Cooldown | Default thresholds | Severity |
| --- | --- | --- | --- | --- | --- |
| `self_trade_attempts` | `user_market` | 600s / 300s | 3600s | `{"minEvents": 3}` | `medium` |
| `order_churn` | `user_market` | 900s / 300s | 3600s | `{"minPlaced": 20, "minCancelled": 15, "minCancelRatioBps": 7500}` | `medium` |
| `counterparty_concentration` | `user_pair` | 900s / 300s | 3600s | `{"minTrades": 5, "minShares": 100, "minPairShareBps": 5000, "requireBothSides": true}` | `high` |
| `restricted_activity` | `user_market` | 300s / 300s | 0s | `{"minEvents": 1}` | `critical` |

All thresholds are initial heuristics for play money. They are expected to be
tuned by owner-only migrations after operational review. A threshold change is
a new rule version, not an in-place edit.

### 5.3 `self_trade_attempts`

**Question:** did one user repeatedly try to cross their own resting order in
one market?

**Source:** `surveillance_events` rows with `event_type =
'self_trade_prevented'`.

```sql
WITH attempts AS (
  SELECT e.user_id,
         e.market_id,
         count(*)::int AS event_count,
         min(e.created_at) AS first_at,
         max(e.created_at) AS last_at,
         array_agg(e.id ORDER BY e.id) AS event_ids,
         array_agg(DISTINCT e.order_id) AS order_ids
    FROM surveillance_events e
   WHERE e.event_type = 'self_trade_prevented'
     AND e.user_id IS NOT NULL
     AND e.created_at >= $1
     AND e.created_at <  $2
   GROUP BY e.user_id, e.market_id
  HAVING count(*) >= $3
)
SELECT *
  FROM attempts;
```

- Subject: `user_market`.
- Evidence: `eventCount`, `firstAt`, `lastAt`, `eventIds`, `orderIds`.
- A single accidental self-cross is not alerted. The default requires three
  attempts in ten minutes.
- Self-trade prevention itself is unchanged. The rule observes the existing
  `order_events` record.

### 5.4 `order_churn`

**Question:** is one user placing and cancelling an unusually high proportion
of orders in one market in a short window?

**Source:** `order_placed` events and `order_updated` events whose
`details.status = 'cancelled'`. An order must have been placed in the same
window to count.

```sql
WITH placed AS (
  SELECT e.user_id,
         e.market_id,
         e.order_id,
         e.created_at
    FROM surveillance_events e
   WHERE e.event_type = 'order_placed'
     AND e.created_at >= $1
     AND e.created_at <  $2
),
cancelled AS (
  SELECT p.user_id,
         p.market_id,
         p.order_id
    FROM placed p
    JOIN surveillance_events e
      ON e.order_id = p.order_id
     AND e.event_type = 'order_updated'
     AND e.details->>'status' = 'cancelled'
     AND e.created_at >= $1
     AND e.created_at <  $2
   GROUP BY p.user_id, p.market_id, p.order_id
),
aggregate AS (
  SELECT p.user_id,
         p.market_id,
         count(DISTINCT p.order_id)::int AS placed_count,
         count(DISTINCT c.order_id)::int AS cancelled_count
    FROM placed p
    LEFT JOIN cancelled c
      ON c.user_id = p.user_id
     AND c.market_id = p.market_id
     AND c.order_id = p.order_id
   GROUP BY p.user_id, p.market_id
)
SELECT *
  FROM aggregate
 WHERE placed_count >= $3
   AND cancelled_count >= $4
   AND cancelled_count::numeric * 10000 >= placed_count::numeric * $5;
```

- Subject: `user_market`.
- Evidence: `placedCount`, `cancelledCount`, `cancelRatioBps`, sample order ids.
- The default is at least 20 placements, at least 15 cancellations, and a
  cancellation ratio of at least 75% in fifteen minutes.
- This is a quote-stuffing/layering proxy, not proof of intent. Market-making
  behavior can trigger it; a case decision can dismiss it.

### 5.5 `counterparty_concentration`

**Question:** are two users repeatedly trading with each other, in both
directions, at a level that suggests wash-like activity?

**Source:** canonical `trades` joined to `orders` for participant ids. This is
more precise than the sparse M3 `trade` surveillance header.

```sql
WITH window_trades AS (
  SELECT t.id,
         t.market_id,
         t.quantity,
         t.created_at,
         LEAST(taker.user_id, maker.user_id) AS user_a,
         GREATEST(taker.user_id, maker.user_id) AS user_b,
         CASE WHEN taker.side = 'buy' THEN taker.user_id ELSE maker.user_id END AS buyer_id,
         CASE WHEN taker.side = 'sell' THEN taker.user_id ELSE maker.user_id END AS seller_id
    FROM trades t
    JOIN orders taker ON taker.id = t.taker_order_id
    JOIN orders maker ON maker.id = t.maker_order_id
   WHERE t.created_at >= $1
     AND t.created_at <  $2
     AND taker.user_id <> maker.user_id
),
pair AS (
  SELECT market_id,
         user_a,
         user_b,
         count(*)::int AS trade_count,
         sum(quantity)::bigint AS shares,
         count(*) FILTER (WHERE buyer_id = user_a) AS a_buys,
         count(*) FILTER (WHERE seller_id = user_a) AS a_sells,
         count(*) FILTER (WHERE buyer_id = user_b) AS b_buys,
         count(*) FILTER (WHERE seller_id = user_b) AS b_sells,
         array_agg(id ORDER BY created_at, id) AS trade_ids
    FROM window_trades
   GROUP BY market_id, user_a, user_b
),
user_totals AS (
  SELECT market_id, user_id, count(*)::int AS total_trades
    FROM (
      SELECT t.market_id, taker.user_id AS user_id, t.created_at
        FROM trades t
        JOIN orders taker ON taker.id = t.taker_order_id
       WHERE t.created_at >= $1 AND t.created_at < $2
      UNION ALL
      SELECT t.market_id, maker.user_id, t.created_at
        FROM trades t
        JOIN orders maker ON maker.id = t.maker_order_id
       WHERE t.created_at >= $1 AND t.created_at < $2
    ) x
   GROUP BY market_id, user_id
)
SELECT p.*,
       ta.total_trades AS user_a_total,
       tb.total_trades AS user_b_total
  FROM pair p
  JOIN user_totals ta
    ON ta.market_id = p.market_id AND ta.user_id = p.user_a
  JOIN user_totals tb
    ON tb.market_id = p.market_id AND tb.user_id = p.user_b
 WHERE p.trade_count >= $3
   AND p.shares >= $4
   AND p.a_buys > 0 AND p.a_sells > 0
   AND p.b_buys > 0 AND p.b_sells > 0
   AND p.trade_count::numeric * 10000 >= ta.total_trades::numeric * $5
   AND p.trade_count::numeric * 10000 >= tb.total_trades::numeric * $5;
```

- Subject: `user_pair`, with `subject_user_id = user_a` and
  `subject_user_id_2 = user_b`. The `least`/`greatest` normalization makes the
  pair deterministic.
- Evidence: `tradeCount`, `shares`, buy/sell counts for each user,
  `pairShareBps` for each user, and trade ids.
- Default: at least 5 trades, at least 100 shares, both users appear as both
  buyer and seller with the other, and the pair accounts for at least 50% of
  each user's trades in that market in the window.
- This rule intentionally flags repeated bilateral trading even when each trade
  is individually valid. The case decision determines whether there is a
  benign explanation.

### 5.6 `restricted_activity`

**Question:** did a user place an order or receive a fill while an
account/product/market restriction was already in force?

**Source:** `order_placed` and `trade_leg` surveillance events joined to
`account_restrictions`, with market product data.

```sql
SELECT e.user_id,
       e.market_id,
       count(*)::int AS event_count,
       array_agg(DISTINCT r.id) AS restriction_ids,
       array_agg(e.id ORDER BY e.id) AS event_ids
  FROM surveillance_events e
  JOIN markets m ON m.id = e.market_id
  LEFT JOIN market_specs s ON s.market_id = m.id
  JOIN account_restrictions r
    ON r.user_id = e.user_id
   AND r.created_at <= e.created_at
   AND r.starts_at <= e.created_at
   AND (r.ends_at IS NULL OR r.ends_at > e.created_at)
   AND (r.market_id IS NULL OR r.market_id = e.market_id)
   AND (r.product_type IS NULL OR r.product_type = s.product_type)
 WHERE e.event_type IN ('order_placed', 'trade_leg')
   AND e.user_id IS NOT NULL
   AND e.created_at >= $1
   AND e.created_at <  $2
 GROUP BY e.user_id, e.market_id
HAVING count(*) >= $3;
```

- Subject: `user_market`.
- Evidence: event ids, restriction ids, restriction reasons and scopes.
- Default: one event is enough. Severity is `critical`.
- `r.created_at <= e.created_at` is important. A restriction imposed after the
  event does not retroactively turn the event into a violation.
- The rule is expected to be silent when the M4 trade guard is working. A row
  is evidence of a control gap, a maker-side fill of a pre-existing resting
  order, or a data error. It does not reverse the trade.
- Restriction `starts_at` is not backdated by the M5 API. Early termination
  cannot be backdated either. This keeps the rule deterministic.

### 5.7 Bucket, cooldown, and noise behavior

- A persistent pattern can cross the threshold in several consecutive buckets.
  The cooldown suppresses a new alert for the same rule and subject key within
  the configured period. The first alert in the period is kept.
- `restricted_activity` has a zero cooldown because every occurrence is
  operationally significant. The per-bucket dedupe key still prevents duplicate
  rows for the same bucket.
- Alerts from different buckets or different rule versions can coexist after
  the cooldown. A case groups related alerts.
- Dismissal requires a reason. It does not delete the alert or change the
  evidence.

### 5.8 Scan algorithm and idempotency

`scanIntegrity(pool, options)` is the service entry point:

```
asOf            = options.asOf ?? database clock
lagSeconds      = options.lagSeconds ?? config default (60)
recheckBuckets  = options.recheckBuckets ?? config default (12)
maxBuckets      = options.maxBuckets ?? config default (24)
ruleCodes       = options.ruleCodes ?? all current enabled rules
```

For each rule code:

1. Begin a transaction.
2. Lock the `integrity_scan_state` row for the rule with `FOR UPDATE`.
3. Read `integrity_rules_current` and the state.
4. If the current version is disabled, commit and report `disabled`.
5. If the state version differs, adopt the current version and continue from
   the existing `last_bucket_end`.
6. Compute eligible bucket ends from
   `max(last_bucket_end - recheckBuckets * bucket_seconds, state_start)` up to
   `asOf - lagSeconds`, stepping by `bucket_seconds`, capped at `maxBuckets`.
7. For each bucket, evaluate the rule's fixed query with the version's
   thresholds.
8. For each candidate, call `record_integrity_alert(...)`.
9. Advance `rule_version` and `last_bucket_end` through
   `advance_integrity_scan(...)`.
10. Commit.

A rule error rolls back that rule's state and alerts; other rules continue. The
result reports per-rule buckets, inserted/suppressed/duplicate counts, and
errors.

Idempotency properties:

- The state row lock serializes concurrent scans of the same rule.
- The alert dedupe key makes replaying a bucket a no-op.
- The cooldown suppresses repeated subject alerts within its period.
- `last_bucket_end` never moves backward.
- Rechecking the last `recheckBuckets` buckets catches events that committed
  late, within the recheck horizon. A transaction delayed beyond that horizon
  is not detected automatically; an explicit owner backfill would be required.
  M5 does not expose a backfill API.

### 5.9 First scan and history

The migration seeds `last_bucket_end = date_trunc('minute',
clock_timestamp())` for version 1 of each rule. The scanner therefore begins
after deployment. Events created before the migration are not scanned.

This is deliberate:

- M4 did not capture self-trade attempts or trade-leg detail;
- pre-M4 users may be unverified or unrestricted in ways that would create
  false positives;
- a retroactive alert stream would be noise, not evidence.

The compliance decision log gets a separate `baseline_snapshot` row for every
existing profile and every existing restriction. That records current state
without pretending to reconstruct history.

---

## 6. Alert and case workflow

### 6.1 Alert states

An alert is immutable. Its effective state is derived from
`integrity_alert_reviews`:

| Effective state | Review row |
| --- | --- |
| `open` | none |
| `dismissed` | `action = 'dismissed'` |
| `linked` | `action = 'linked'` with a case |

There is exactly one review per alert. A second dismiss or link is rejected.
A dismissed alert cannot later be linked; a linked alert cannot later be
dismissed. If a linked case is closed, the alert stays linked to that case.

### 6.2 Case state machine

| From | To | Allowed roles | Requirements |
| --- | --- | --- | --- |
| `open` | `investigating` | `integrity_analyst`, `compliance` | Optional assignment; the actor may assign themselves |
| `open` | `closed` | `compliance` | Disposition `no_action` or `monitor`, reason required |
| `investigating` | `pending_review` | `integrity_analyst`, `compliance` | Actor is assigned or compliance; submission summary required |
| `investigating` | `closed` | `compliance` | Disposition `no_action` or `monitor`, reason required |
| `pending_review` | `investigating` | `compliance` | Send-back reason required; submission fields cleared |
| `pending_review` | `closed` | `compliance` | Disposition, reason; separation of duties |
| `closed` | any | none | Terminal |

A case with disposition `restrict_account` can only be closed from
`pending_review`. This forces an adverse action through review.

The database enforces the matrix in
`integrity_case_transition_rules` and a transition trigger. The runtime cannot
create a new edge.

### 6.3 Roles and separation of duties

`integrity_analyst`:

- view rules, alerts, cases, case decisions, restrictions, and non-KYC
  compliance decisions;
- run a manual scan;
- dismiss an alert with a reason;
- create a case from unreviewed alerts;
- assign a case to an analyst or compliance reviewer;
- add notes;
- start an investigation;
- submit a case for review.

`compliance`:

- everything an analyst can do;
- decide a case and close it;
- impose and end restrictions;
- update KYC and profile fields;
- view all compliance decisions, including KYC.

`system`:

- internal scanner actor only;
- cannot use case, KYC, or restriction HTTP routes;
- cannot open, decide, assign, or restrict.

Separation of duties is enforced by the database on close:

```
closed_by <> opened_by
closed_by <> assigned_to          (when assigned)
closed_by <> submitted_by         (when submitted)
```

A user who holds both `integrity_analyst` and `compliance` can open a case, but
must find another compliance user to decide it. The decision must hold the
`compliance` role at the time of close.

### 6.4 Case creation

`POST /v1/admin/integrity/cases` creates a case and links one or more
unreviewed alerts in one transaction:

1. validate 1..20 alert ids;
2. lock/read the alerts and reject any with an existing review;
3. derive or validate `primary_user_id`:
   - if supplied, it must be one of the alert subject users;
   - if omitted, all alerts must share the same `subject_user_id`;
4. derive `primary_market_id` if all alerts share one market, otherwise `null`;
5. insert the case;
6. insert one `linked` review per alert;
7. insert an `opened` case event and an `alert_linked` event;
8. commit.

If any alert is already reviewed, the whole transaction rolls back. The
deferred case constraint then verifies that the case has at least one linked
alert and that `primary_user_id` is among their subjects.

### 6.5 Notes, assignment, and transitions

- Notes are plain English text, 1..4000 characters, and append a `note` event.
- Assignment changes append an `assigned` event. The target must hold
  `integrity_analyst` or `compliance` and cannot be the system user.
- Status changes append a `status_changed` event with the reason or submission
  summary.
- Every case mutation increments `version`. Clients send `expectedVersion` on
  mutating calls. A mismatch is `409 case_version_conflict`.
- A closed case is immutable. There is no reopen in M5. A new case can link the
  old one in its summary if needed; case-to-case links are not a schema object
  in M5.

### 6.6 Decisions and restrictions

A compliance decision closes the case and records the disposition:

| Disposition | Meaning | Restriction |
| --- | --- | --- |
| `no_action` | Reviewed; no further action | none |
| `monitor` | Reviewed; watch for future alerts | none |
| `restrict_account` | Impose an account/product/market restriction | required |

`monitor` is an internal disposition. M5 has no user notification, email, or
UI, so it does not claim a warning was delivered.

When disposition is `restrict_account`, the decision request includes:

```json
{
  "restrictionType": "compliance",
  "marketId": "optional-uuid",
  "productType": "optional-product-type",
  "endsAt": "optional-timestamp",
  "reason": "optional; defaults to the case decision reason"
}
```

The service:

1. locks the case row `FOR UPDATE`;
2. verifies status, `expectedVersion`, actor role, and separation of duties;
3. locks the subject's `user_profiles` row `FOR UPDATE`;
4. inserts the restriction with `created_by = closed_by` and `case_id`;
5. updates the case to `closed`, setting `closed_by` and `closed_at`;
6. commits.

The restriction insert trigger writes a `restriction_imposed` decision. The
case close trigger writes an `integrity_case` decision with the disposition and
the restriction id. Both decisions share the transaction. If any step fails,
the case stays open and no restriction exists.

The profile-row lock matters. Order admission already locks the same profile
row before evaluating restrictions. A restriction either commits before the
order's permission read, or waits until the order is done. This closes the M4
residual race where a restriction inserted concurrently could be missed by an
in-flight order.

---

## 7. Compliance decision log

### 7.1 What is recorded

`compliance_decisions` records:

- every KYC status change made by a compliance officer;
- every admin profile update to residency, withdrawal status, or daily limit;
- every self-service residency change that resets KYC;
- every restriction imposition and early termination;
- every closed integrity case and its disposition;
- one migration baseline snapshot per existing profile and restriction.

It does not record ordinary self-service date-of-birth changes that do not
affect KYC or residency. Those remain in the profile row only.

### 7.2 Trigger-only writes

The runtime cannot insert a compliance decision directly. Triggers write it:

- `user_profiles` `AFTER UPDATE OF residency_country, residency_region,
  kyc_status, kyc_verified_at, withdrawal_status, daily_trade_limit_cents`;
- `account_restrictions` `AFTER INSERT`;
- `account_restrictions` `AFTER UPDATE OF ends_at`;
- `integrity_cases` `AFTER UPDATE` when the status becomes `closed`.

Each trigger reads a transaction-local context:

| Setting | Meaning |
| --- | --- |
| `praxis.actor_id` | Acting user id |
| `praxis.actor_kind` | `admin`, `participant`, or `system` |
| `praxis.actor_role` | `compliance` or `system`, as applicable |
| `praxis.compliance_reason` | Required English reason |
| `praxis.case_id` | Optional linked case |
| `praxis.restriction_id` | Optional linked restriction |
| `praxis.disposition` | Required for case closure |

`set_compliance_context(...)` is a security-definer helper. The service calls it
inside the same transaction before the guarded write. If the context is
missing, the trigger raises `compliance_decision_required`. If the actor is
`admin`, the trigger verifies the `compliance` role. If the actor is
`participant`, the trigger requires `actor_id = subject_user_id` and permits
only the self-service residency/KYC reset shape. If the actor is `system`, it
permits only migration/test profile updates and baseline rows; the HTTP API
never uses a system context for compliance actions.

### 7.3 KYC and profile changes

`PATCH /v1/admin/users/:userId/kyc` keeps its existing fields and adds:

- `reason` (required, 1..2000 characters);
- `caseId` (optional, must be an open case whose primary user is the target).

The service locks the profile row, validates the compliance role, sets the
context, and updates the profile. The trigger computes before/after JSON for
the changed fields and writes one decision. A request that sets the same values
again changes no columns and writes no second decision.

`PATCH /v1/me/profile` self-service:

- may change residency and date of birth;
- a country or region change resets KYC to `unverified` and clears
  `kyc_verified_at`;
- the service locks the profile row and sets a participant context;
- the trigger writes one `profile_reset` decision with the actor equal to the
  user and a fixed English reason.

A direct `UPDATE user_profiles` without context is rejected. Tests and
migrations that need to seed profiles must set a system context explicitly.

### 7.4 Restrictions

`POST /v1/admin/users/:userId/restrictions`:

- requires `compliance`;
- requires `reason`;
- requires `Idempotency-Key`;
- accepts `restrictionType` (`compliance`, `risk`, `account`), optional
  `marketId`, optional `productType`, optional `startsAt`, optional `endsAt`,
  optional `caseId`;
- rejects a past `startsAt` (more than five seconds before the database clock);
- inserts the restriction with `created_by = actor`;
- the trigger writes the `restriction_imposed` decision.

`POST /v1/admin/restrictions/:restrictionId/end`:

- requires `compliance`;
- requires `reason` and `Idempotency-Key`;
- locks the profile row, then the restriction row;
- sets `ends_at` to the supplied time (default database now), which must be
  earlier than an existing `ends_at` or set a previously null end;
- rejects a past end time and rejects extension;
- the trigger writes the `restriction_ended` decision.

Restrictions are never deleted. An early end is a new decision; an extension is
a new restriction row.

### 7.5 Case decisions

Closing a case writes an `integrity_case` decision:

- `subject_user_id = case.primary_user_id`;
- `subject_market_id = case.primary_market_id`;
- `case_id = case.id`;
- `disposition` from the request;
- `restriction_id` when the disposition is `restrict_account`;
- `before_state` includes the prior status and version;
- `after_state` includes the closed status, version, disposition, and
  restriction id;
- `evidence` includes the linked alert ids;
- `actor_kind = 'admin'`, `actor_role = 'compliance'`, `actor_id = closed_by`;
- `reason` from the request.

The separation checks are database-enforced. A close that violates them fails
before the decision row is written.

### 7.6 Baseline snapshot

The migration inserts one `baseline_snapshot` decision per existing
`user_profiles` row and one per existing `account_restrictions` row:

- `actor_kind = 'system'`, `actor_role = 'system'`,
  `actor_id = system user`;
- `reason = 'M5 migration baseline; pre-M5 history is not reconstructed'`;
- `after_state` is the current profile or restriction snapshot;
- `before_state` is `NULL`.

This gives the log a known starting point without inventing history.

### 7.7 Append-only and relationship to `admin_audit_log`

`compliance_decisions` rejects `UPDATE`, `DELETE`, and `TRUNCATE`. Only the
security-definer trigger functions may insert. The runtime has `SELECT` only.

M5 does not retrofit M4 KYC and restriction history into `admin_audit_log`.
`admin_audit_log` remains the M3 lifecycle technical audit. The compliance
decision log is the authoritative business record for KYC, restrictions, and
case outcomes. A future reporting layer could union both streams; M5 does not.

---

## 8. Roles and APIs

### 8.1 Role matrix

| Operation | `integrity_analyst` | `compliance` | `system` |
| --- | --- | --- | --- |
| View rules, alerts, cases, restrictions | yes | yes | internal only |
| View KYC/profile decisions | no | yes | internal only |
| Run manual scan | yes | yes | yes, internal |
| Dismiss alert | yes | yes | no |
| Create case | yes | yes | no |
| Assign case | yes | yes | no |
| Add note | yes | yes | no |
| Start investigation | yes | yes | no |
| Submit for review | yes | yes | no |
| Send back | no | yes | no |
| Decide/close case | no | yes | no |
| Impose/end restriction | no | yes | no |
| Update KYC | no | yes | no |
| Grant admin roles | owner/migration only | owner/migration only | no |

The `system` actor cannot use compliance HTTP routes even though
`hasAdminRole(system, ...)` returns true for legacy M3 checks. M5 routes use an
explicit `requireHumanComplianceActor` / `requireIntegrityActor` helper that
rejects `SYSTEM_USER_ID` where a human decision is required.

### 8.2 Exact HTTP surface

All routes require a bearer token. All bodies are JSON. All timestamps are
ISO-8601 UTC. All ids are UUIDs unless noted.

```
POST /v1/admin/integrity/scan
GET  /v1/admin/integrity/status
GET  /v1/admin/integrity/rules

GET  /v1/admin/integrity/alerts
GET  /v1/admin/integrity/alerts/:alertId
POST /v1/admin/integrity/alerts/:alertId/dismiss

POST /v1/admin/integrity/cases
GET  /v1/admin/integrity/cases
GET  /v1/admin/integrity/cases/:caseId
POST /v1/admin/integrity/cases/:caseId/assign
POST /v1/admin/integrity/cases/:caseId/notes
POST /v1/admin/integrity/cases/:caseId/start
POST /v1/admin/integrity/cases/:caseId/submit
POST /v1/admin/integrity/cases/:caseId/send-back
POST /v1/admin/integrity/cases/:caseId/decision

GET  /v1/admin/compliance/decisions

GET  /v1/admin/users/:userId/restrictions
POST /v1/admin/users/:userId/restrictions
POST /v1/admin/restrictions/:restrictionId/end

PATCH /v1/admin/users/:userId/kyc   # extended with reason and optional caseId
```

No existing route changes its path. The KYC route body gains required `reason`.
All M5 routes are admin-only and English-only.

### 8.3 Scan

`POST /v1/admin/integrity/scan`

Request:

```json
{
  "asOf": "2026-11-16T12:00:00.000Z",
  "ruleCodes": ["order_churn"],
  "maxBuckets": 12
}
```

All fields optional. `asOf` defaults to the database clock and may not be in
the future. `ruleCodes` defaults to all enabled rules. `maxBuckets` is
1..24 (configurable downward).

Response:

```json
{
  "asOf": "2026-11-16T12:00:00.000Z",
  "lagSeconds": 60,
  "rules": [
    {
      "ruleCode": "order_churn",
      "version": 1,
      "from": "2026-11-16T11:30:00.000Z",
      "to": "2026-11-16T11:59:00.000Z",
      "buckets": 6,
      "inserted": 1,
      "suppressed": 0,
      "duplicates": 5
    }
  ],
  "errors": []
}
```

A rule failure does not fail the whole request. It appears in `errors`; other
rules still run. The manual route uses the same service as the background loop.

### 8.4 Alerts

`GET /v1/admin/integrity/alerts`

Filters:

- `status` = `open`, `dismissed`, or `linked`;
- `ruleCode`;
- `severity`;
- `subjectUserId`;
- `marketId`;
- `afterSequence`;
- `limit` (1..100, default 50).

Response:

```json
{
  "items": [
    {
      "id": "uuid",
      "sequence": "42",
      "ruleCode": "counterparty_concentration",
      "ruleVersion": 1,
      "severity": "high",
      "subjectType": "user_pair",
      "subjectUserId": "uuid-a",
      "subjectUserId2": "uuid-b",
      "marketId": "uuid-market",
      "windowStart": "2026-11-16T11:45:00.000Z",
      "windowEnd": "2026-11-16T12:00:00.000Z",
      "detectedAt": "2026-11-16T12:01:00.000Z",
      "status": "open"
    }
  ],
  "nextAfterSequence": "42"
}
```

`GET /v1/admin/integrity/alerts/:alertId` adds `evidence`, the review row, and
the linked case summary if any. `evidence` is admin-only and is never returned
on a public route.

`POST /v1/admin/integrity/alerts/:alertId/dismiss`

Request:

```json
{ "reason": "Single accidental self-cross; no pattern." }
```

Header: `Idempotency-Key` required.

Response:

```json
{
  "alertId": "uuid",
  "reviewId": "uuid",
  "action": "dismissed",
  "reviewedAt": "2026-11-16T12:05:00.000Z"
}
```

A second review is `409 alert_already_reviewed`.

### 8.5 Cases

`POST /v1/admin/integrity/cases`

Request:

```json
{
  "alertIds": ["uuid-1", "uuid-2"],
  "title": "Repeated bilateral trading in market X",
  "summary": "Two accounts traded both directions repeatedly in a short window.",
  "priority": "high",
  "assignedTo": "uuid-analyst",
  "primaryUserId": "uuid-a"
}
```

`primaryUserId` is optional only when all alerts share one primary user. Header:
`Idempotency-Key` required. Response: `201` with the case and linked alerts.

`GET /v1/admin/integrity/cases`

Filters: `status`, `priority`, `assignedTo`, `primaryUserId`, `marketId`,
`afterCaseNumber`, `limit`.

`GET /v1/admin/integrity/cases/:caseId` returns:

- the case row;
- linked alerts with rule/severity/window/evidence summary;
- the case event timeline;
- decisions linked to the case;
- restrictions linked to the case.

`POST /v1/admin/integrity/cases/:caseId/assign`

```json
{ "assignedTo": "uuid", "expectedVersion": 3 }
```

`assignedTo` may be `null` to unassign. Header: `Idempotency-Key` required.

`POST /v1/admin/integrity/cases/:caseId/notes`

```json
{ "body": "Pulled the order sequence; both accounts used the same IP range.", "expectedVersion": 4 }
```

Header: `Idempotency-Key` required.

`POST /v1/admin/integrity/cases/:caseId/start`

```json
{ "expectedVersion": 3 }
```

Moves `open -> investigating`. If unassigned, assigns to the actor.

`POST /v1/admin/integrity/cases/:caseId/submit`

```json
{
  "summary": "Evidence is consistent with wash-like round trips; recommend review.",
  "expectedVersion": 4
}
```

Moves `investigating -> pending_review`. The actor must be assigned or hold
`compliance`.

`POST /v1/admin/integrity/cases/:caseId/send-back`

```json
{ "reason": "Need the full trade sequence for both sides.", "expectedVersion": 5 }
```

Compliance only. Moves `pending_review -> investigating`.

`POST /v1/admin/integrity/cases/:caseId/decision`

```json
{
  "disposition": "restrict_account",
  "reason": "Repeated wash-like round trips with no economic purpose.",
  "expectedVersion": 5,
  "restriction": {
    "restrictionType": "compliance",
    "marketId": "uuid-market",
    "endsAt": "2026-12-16T00:00:00.000Z",
    "reason": "Market integrity restriction"
  }
}
```

Compliance only. Header: `Idempotency-Key` required. Response includes the
closed case, the compliance decision, and the restriction when present.

### 8.6 Compliance decisions and restrictions

`GET /v1/admin/compliance/decisions`

Filters: `userId`, `caseId`, `type`, `afterId`, `limit` (1..100).

- `compliance` sees all types.
- `integrity_analyst` sees `integrity_case`, `restriction_imposed`, and
  `restriction_ended`; requesting a KYC/profile type is `403`.
- The response includes before/after state and evidence for admins only.

`GET /v1/admin/users/:userId/restrictions`

Returns active and historical restrictions with `caseId`, `reason`,
`startsAt`, `endsAt`, and `createdBy`. Both integrity and compliance roles may
read.

`POST /v1/admin/users/:userId/restrictions`

```json
{
  "restrictionType": "compliance",
  "marketId": "optional-uuid",
  "productType": "optional-product-type",
  "startsAt": "optional-timestamp",
  "endsAt": "optional-timestamp",
  "reason": "Market integrity restriction",
  "caseId": "optional-uuid"
}
```

Compliance only. Header: `Idempotency-Key` required.

`POST /v1/admin/restrictions/:restrictionId/end`

```json
{ "endsAt": "2026-11-20T00:00:00.000Z", "reason": "Investigation closed; restriction lifted." }
```

Compliance only. Header: `Idempotency-Key` required. `endsAt` defaults to the
database clock and cannot be in the past.

### 8.7 KYC

`PATCH /v1/admin/users/:userId/kyc`

```json
{
  "kycStatus": "verified",
  "residencyCountry": "US",
  "residencyRegion": "NV",
  "reason": "Identity and residency documents reviewed.",
  "caseId": "optional-uuid"
}
```

Compliance only. `reason` is required. `caseId` is optional, but if present it
must be an open case whose `primary_user_id` is the target user. The response
includes the updated profile and the `complianceDecisionId` written by the
trigger.

### 8.8 Errors

Errors keep the existing `{ "error": "...", "message": "..." }` shape.

New codes:

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `integrity_scan_invalid` | Bad `asOf`, rule code, or bucket bound |
| 400 | `compliance_reason_required` | Empty or missing reason |
| 400 | `invalid_integrity_subject` | Bad alert/case subject shape |
| 400 | `primary_user_required` | Linked alerts span users and no primary was supplied |
| 400 | `idempotency_key_required` | Missing key on a required mutating route |
| 403 | `admin_role_required` | Actor lacks the required integrity/compliance role |
| 403 | `case_separation_of_duties` | Opener/assignee/submitter tried to decide |
| 403 | `system_actor_not_permitted` | System tried a human compliance action |
| 404 | `integrity_alert_not_found` | Unknown alert |
| 404 | `integrity_case_not_found` | Unknown case |
| 404 | `restriction_not_found` | Unknown restriction |
| 409 | `alert_already_reviewed` | Alert already dismissed or linked |
| 409 | `case_version_conflict` | `expectedVersion` mismatch |
| 409 | `case_transition_not_allowed` | Illegal status edge or role |
| 409 | `case_already_closed` | Mutation after close |
| 409 | `restriction_already_ended` | End operation on an ended restriction |
| 409 | `restriction_extension_not_allowed` | Attempt to move `ends_at` later |

Unknown ids return `404` after the role check, so a caller without the role
learns nothing about existence.

### 8.9 Idempotency and versioning

- `Idempotency-Key` is required for case creation, alert dismissal, case
  mutations, restriction creation, and restriction ending. Replays return the
  stored response.
- KYC updates rely on natural state: applying the same KYC/residency values
  again changes no columns and writes no second decision. The route accepts an
  optional idempotency key but does not require one.
- Scan is naturally idempotent; no key is required.
- Every case mutation requires `expectedVersion`. The case row lock plus
  version check makes two reviewers unable to close the same case twice.
- The existing `runIdempotentOperation` transaction helper is reused. It
  already stores the request hash, rejects a reused key with a different
  payload, and preserves the response status and body.

---

## 9. Transactionality, concurrency, and lock order

### 9.1 Existing global order

M4 established one global order for value-moving work:

1. per-market transaction advisory lock;
2. market row;
3. per-user profile row;
4. cash accounts, ordered by id;
5. share accounts, ordered by id.

Operations may skip a step. They may not reorder one.

### 9.2 M5 additions

M5 adds one lock level and uses the existing profile level:

- **case row** - `SELECT ... FROM integrity_cases WHERE id = $1 FOR UPDATE`
  for assignment, notes, transitions, and decisions;
- **profile row** - already step 3, now also used by KYC updates, restriction
  creation, and restriction ending;
- **restriction row** - locked only after the profile row when ending a
  restriction.

New M5 order:

```
case row (if the operation has a case)
  -> profile row (if the operation targets one user)
  -> restriction row (if the operation ends a restriction)
```

M5 operations take no market advisory, market row, cash, or share locks. They
cannot participate in a cycle with order placement, settlement, or lifecycle
transitions.

Scanning takes only the `integrity_scan_state` row lock for one rule. It reads
surveillance and canonical trade rows at the transaction snapshot. It takes no
trading locks.

### 9.3 Closing the M4 restriction race

M4 documented that restriction inserts were owner-managed and did not take the
profile lock, so an in-flight order could read restrictions before a concurrent
restriction committed. M5 changes restriction creation and early termination to
take the subject's profile row lock.

Order admission already:

1. takes the market advisory lock;
2. locks the market row when needed;
3. locks the taker's profile row;
4. evaluates permissions, including active restrictions.

With M5, a restriction insert waits for an in-flight order to finish, or the
order waits and then reads the committed restriction. The residual race for
restriction changes is closed. KYC updates also take the profile lock, matching
the M4 proposal's claim.

### 9.4 Exactly-once properties

| Effect | Mechanism |
| --- | --- |
| One alert per rule version/subject/window | `dedupe_key` unique + `ON CONFLICT DO NOTHING` |
| No repeated alerts within cooldown | `subject_key` cooldown check under the rule state lock |
| One scan of a bucket at a time | `integrity_scan_state` `FOR UPDATE` |
| One review per alert | `integrity_alert_reviews.alert_id UNIQUE` |
| One case link per alert | same unique review row |
| One closure per case | case row lock + status check + `expectedVersion` + idempotency |
| One restriction per restriction decision | restriction insert in the same transaction as case close |
| One decision per KYC/restriction write | trigger writes exactly once per state-changing statement |
| No duplicate retry response | `runIdempotentOperation` stored response |

A replayed scan reports inserted `0`. A replayed case decision returns the
stored response and does not insert a second restriction or decision.

### 9.5 Deadlock analysis

- Order placement: market advisory -> profile -> cash -> shares.
- Restriction create: profile only.
- Restriction end: profile -> restriction.
- Case decision: case -> profile -> restriction insert.
- KYC update: profile only.
- Scan: scan-state only.

No M5 operation takes a market, cash, or share lock, so it cannot create a
cycle with the existing value-moving order. Case-first then profile is the only
new edge; no operation takes profile then case. KYC reads a case id for
validation without locking it. The planned concurrency tests hold a profile and
start an order and a restriction in opposite order to prove progress.

---

## 10. Database invariants and privileges

### 10.1 New writer role

Migrations add `praxis_m5_writer NOLOGIN`. It owns:

- `record_integrity_alert(...)`;
- `advance_integrity_scan(...)`;
- `append_integrity_case_note(...)`;
- `set_compliance_context(...)`;
- the compliance decision trigger functions;
- the case transition/event trigger functions;
- the surveillance enrichment triggers.

The functions are `SECURITY DEFINER` with
`SET search_path = public, pg_temp`. Execute is revoked from `PUBLIC` and
granted only to `praxis_app` where needed.

### 10.2 App privileges

`praxis_app` receives:

- `SELECT` on `integrity_rules`, `integrity_rules_current`,
  `integrity_scan_state`, `integrity_alerts`, `integrity_alert_reviews`,
  `integrity_cases`, `integrity_case_events`, `integrity_case_transition_rules`,
  `compliance_decisions`, and `account_restrictions`;
- `INSERT` on `integrity_cases`, `integrity_alert_reviews`;
- `UPDATE (status, assigned_to, submitted_by, submitted_at, closed_by,
  closed_at, summary)` on `integrity_cases`;
- `INSERT` on `account_restrictions`;
- `UPDATE (ends_at)` on `account_restrictions`;
- execute on the M5 functions listed above.

`praxis_app` does **not** receive:

- direct `INSERT`/`UPDATE`/`DELETE` on `integrity_alerts`,
  `compliance_decisions`, or `integrity_case_events`;
- `UPDATE`/`DELETE` on `integrity_alert_reviews`;
- `INSERT`/`UPDATE`/`DELETE` on `integrity_rules`;
- `UPDATE` on `integrity_scan_state` (progress goes through the function);
- `DELETE`/`TRUNCATE` on any M5 table.

### 10.3 Append-only guards

Reuse the M3 `reject_m3_mutation()` pattern with the distinct constraint name
`m5_append_only` so tests can identify the guard:

- `integrity_alerts`: `BEFORE UPDATE OR DELETE`, plus `BEFORE TRUNCATE`;
- `integrity_alert_reviews`: same;
- `integrity_case_events`: same;
- `compliance_decisions`: same;
- `integrity_rules`: `BEFORE UPDATE OR DELETE`, plus `BEFORE TRUNCATE`;
- `integrity_scan_state`: update allowed only through the function, not a guard.

### 10.4 Case guards

- Insert trigger validates the opener's role and rejects the system user.
- Transition trigger validates the status edge, role, reason, submission shape,
  close shape, and separation of duties.
- Version trigger increments `version` and sets `updated_at`.
- Event trigger appends `opened`, `assigned`, `status_changed`, `alert_linked`,
  and `decision` events.
- Deferred constraint trigger verifies at commit:
  - at least one linked alert;
  - `primary_user_id` is one of the linked alert subjects.
- Closed cases reject further updates.

### 10.5 Alert review guards

- Reviewer must hold `integrity_analyst` or `compliance`.
- Dismissed requires no case; linked requires a case.
- The case must not be closed.
- The alert must be unreviewed (unique).
- Reviewer cannot be the system user.

### 10.6 Decision guards

- `reason` is non-empty for every row.
- `before_state`/`after_state`, when present, must be JSON objects.
- Actor shape is enforced per decision type.
- `kyc_status` and `profile_update` require admin/compliance or the system
  migration/test path; participant is not allowed.
- `profile_reset` requires participant and `actor_id = subject_user_id`.
- Restriction decisions require admin/compliance and a restriction id.
- `integrity_case` requires admin/compliance, a case, a subject, and a
  disposition.
- `baseline_snapshot` requires system and a subject.
- No direct runtime insert.

### 10.7 Restriction guards

- `created_by` must equal the compliance actor.
- `starts_at` cannot be backdated by more than five seconds.
- `ends_at` must be after `starts_at`.
- `ends_at` can be set once, or moved earlier, but never later.
- The M4 no-delete trigger remains.
- A restriction linked to a case must reference an existing case; the service
  also requires the case's primary user to match the restricted user.

### 10.8 KYC/profile guards

- The `user_profiles` update trigger requires compliance context for KYC,
  residency, withdrawal, or limit changes.
- A participant context is accepted only for self-service residency/KYC reset.
- A system context is accepted only for migration/test fixtures and baseline
  snapshots.
- A direct update without context fails `compliance_decision_required`.
- The M4 KYC timestamp shape (`kyc_verified_at` set iff verified) remains.

---

## 11. Tests planned

The M5 suite is `tests/m5-integrity.test.ts`, with shared fixtures in
`tests/m5-helpers.ts`. It uses the real PostgreSQL database and the existing
`resetAndMigrate` pattern.

### 11.1 Schema and surveillance

1. Migrations create the M5 enums, tables, views, indexes, and seeded rule
   versions.
2. Rule versions are append-only; the runtime cannot insert or edit rules.
3. Scan state starts at the migration baseline and does not scan earlier
   events.
4. A trade produces two `trade_leg` surveillance rows with the right user,
   role, side, outcome, price, quantity, and fee.
5. A self-trade cancellation produces one `self_trade_prevented` row.
6. Surveillance rows remain append-only after the enrichment.

### 11.2 Detection rules

7. `self_trade_attempts` inserts one alert at the threshold and none below it.
8. Self-trade attempts outside the window do not alert.
9. `order_churn` requires placements, cancellations, and the ratio together.
10. `counterparty_concentration` alerts a round-tripping pair above the
    thresholds.
11. One-directional pair trading does not alert.
12. `restricted_activity` alerts when the restriction predates the event.
13. A restriction imposed after the event does not create a retroactive alert.
14. A critical restriction alert is not suppressed by the cooldown.
15. Evidence contains the rule version, thresholds, aggregates, and ids.

### 11.3 Scan idempotency and concurrency

16. Repeating a scan with the same `asOf` inserts no duplicate alerts.
17. Two concurrent scans produce one alert set.
18. A late event inside the recheck horizon is detected on the next scan.
19. A rule failure rolls back that rule's state and alerts, while other rules
    still advance.
20. Scan state never moves backward.

### 11.4 Alerts and cases

21. Dismissing an alert requires a reason and writes one review.
22. A second review is rejected.
23. Case creation links alerts atomically; an already-linked alert rolls the
    whole case back.
24. A case without alerts cannot reach commit.
25. The full legal/illegal case transition matrix is enforced.
26. Assignment accepts only `integrity_analyst` or `compliance` and rejects the
    system user.
27. Notes are append-only and closed cases reject notes.
28. `expectedVersion` mismatch is rejected.

### 11.5 Separation of duties and decisions

29. The opener cannot decide the case.
30. The assignee cannot decide the case.
31. The submitter cannot decide the case.
32. A different compliance user can decide.
33. `no_action` closes the case and writes one `integrity_case` decision.
34. `restrict_account` creates one restriction and two decisions in one
    transaction.
35. A failure after the restriction insert rolls back both the restriction and
    the case close.
36. A closed case cannot be decided again.
37. The system user cannot decide or restrict.

### 11.6 Compliance decisions

38. A KYC update writes exactly one decision with before/after state, actor,
    role, and reason.
39. A repeated KYC update with the same values writes no second decision.
40. A KYC update without a reason is rejected.
41. A self-service residency change writes one participant `profile_reset`
    decision and resets KYC.
42. A direct profile update without context is rejected.
43. Restriction creation writes one `restriction_imposed` decision.
44. Ending a restriction writes one `restriction_ended` decision.
45. A second end is rejected; extension is rejected; deletion is rejected.
46. Compliance decisions, alert reviews, alerts, and case events reject
    `UPDATE`, `DELETE`, and `TRUNCATE`.

### 11.7 Concurrency and regression

47. A restriction and an order on the same user make progress without a
    deadlock; the order either commits before the restriction or sees it.
48. A case decision and a KYC update on the same user make progress without a
    deadlock.
49. Two concurrent decisions on one case produce one close and one conflict.
50. M1-M4 tests, demos, and reconciliation still pass. The only fixture changes
    are the required compliance context for profile/restriction setup and the
    KYC route's new `reason` field.

### 11.8 Demo

`npm run demo:m5` will:

1. reset and migrate;
2. create analysts, compliance users, and traders;
3. generate self-trade attempts, order churn, and a round-tripping pair;
4. run a manual scan and show the alerts;
5. create a case, add a note, submit it, and decide it with a restriction;
6. show the compliance decisions and restriction in the permissions result;
7. prove append-only rejection on a decision row;
8. run reconciliation and show a clean result.

---

## 12. Migration plan

### 12.1 Migrations

1. `016_m5_schema.sql`
   - add `integrity_analyst` to `admin_role`;
   - add `trade_leg` and `self_trade_prevented` to
     `surveillance_event_type`;
   - create the M5 enums, rule/version table, scan state table, alerts,
     reviews, cases, case events, transition rules, and compliance decisions;
   - add `account_restrictions.case_id` and its index;
   - seed rule version 1 and scan state at the migration clock;
   - insert baseline snapshot decisions for existing profiles and
     restrictions.

2. `017_m5_invariants.sql`
   - surveillance enrichment triggers for `trade_legs` and `order_events`;
   - alert insert function and cooldown/dedupe logic;
   - scan progress function;
   - case insert/transition/version/event/deferred-link triggers;
   - alert review guard;
   - KYC/profile decision trigger;
   - restriction insert/end guards and decision triggers;
   - case close decision trigger;
   - append-only guards.

3. `018_m5_privileges.sql`
   - create `praxis_m5_writer`;
   - assign ownership of the M5 security-definer functions;
   - grant the app the read/write surface described in section 10;
   - revoke direct access to append-only tables and rule versions.

The migration runner is already advisory-locked and transactional per file.
`ALTER TYPE ... ADD VALUE` is in `016`; the new values are used by `017` after
`016` commits.

### 12.2 Code changes

- `src/integrity.ts` - rule types, fixed rule queries, scanner, alert and case
  services, case state machine helpers, background loop.
- `src/compliance.ts` - compliance context helper, restriction create/end,
  decision queries, KYC wrapper.
- `src/auth.ts` - transactional `updateKyc` with profile lock, reason, and
  optional case; transactional `updateSelfProfile` with participant context.
- `src/m3Context.ts` - add `integrity_analyst` to the TypeScript role type;
  add multi-role lookup if needed by the server.
- `src/server.ts` - M5 routes, role guards, error mapping, scan loop start.
- `src/config.ts` - integrity scan settings.
- `src/operations.ts` - map M5 constraint names to domain errors.
- `tests/helpers.ts` - set compliance context for profile fixtures.
- `tests/m4-auth.test.ts` - add `reason` to KYC calls and compliance context to
  direct restriction/profile fixtures. Behavior assertions stay the same.
- `tests/m5-integrity.test.ts`, `tests/m5-helpers.ts` - new suite.
- `scripts/demo-m5.ts` - end-to-end demo.
- `package.json` - add `demo:m5`.
- `README.md` - M5 sections, API list, roles, known limits.

### 12.3 Configuration

Add to `Config`:

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `INTEGRITY_SCAN_ENABLED` | `true` | boolean | Start the background loop in the server entry point |
| `INTEGRITY_SCAN_INTERVAL_MS` | `60000` | 1000..3600000 | Loop interval |
| `INTEGRITY_SCAN_LAG_SECONDS` | `60` | 0..3600 | Do not scan buckets newer than this |
| `INTEGRITY_SCAN_RECHECK_BUCKETS` | `12` | 0..288 | Re-evaluate recent buckets for late commits |
| `INTEGRITY_SCAN_MAX_BUCKETS` | `24` | 1..288 | Maximum buckets per rule per scan |

`buildServer` does not start the loop. The server entry point starts it beside
`startTickLoop`, with the same in-process running guard and error hook. Tests
call `scanIntegrity` directly.

### 12.4 Rollout

1. Apply `016`-`018` to a copy of the M4 database.
2. Deploy the code with `INTEGRITY_SCAN_ENABLED=false`.
3. Exercise KYC and restriction APIs; verify one decision per action and
   append-only rejection.
4. Run manual scans with a small `maxBuckets`; inspect alert volume and rule
   evidence.
5. Enable the background loop.
6. Monitor scan errors, alert volume per rule, case backlog, and decision
   writes.

Rollback:

- stop the scan loop;
- stop calling the M5 routes;
- leave the additive tables and triggers in place.
- The schema is additive; no M1-M4 table is rewritten. `account_restrictions`
  only gains a nullable `case_id`.
- Disabling scans does not delete alerts or decisions.

### 12.5 Known operational limits

- Detection is heuristic. A dismissed alert is not proof of innocence, and an
  alert is not proof of manipulation.
- No historical backfill beyond the baseline snapshot.
- A transaction that commits later than the recheck horizon can be missed by
  the automatic scanner. An owner-run backfill would be required; M5 does not
  expose one.
- Resting maker orders are not cancelled when a restriction is imposed. The
  critical `restricted_activity` alert makes the exposure visible.
- Compliance decisions are append-only but not hash-chained or externally
  anchored. They are not a substitute for a regulated records platform.
- There is no UI, email, or user notification. `monitor` and `no_action` are
  internal dispositions.
- There is no retention or erasure workflow. M5 is play-money infrastructure.

---

## 13. Security and privacy

1. **Admin-only.** Every route authenticates and authorizes. Unknown ids return
   404 after the role check.
2. **Server-authoritative roles.** The route checks the role; the database
   trigger re-checks it. A body field cannot grant a role or a disposition.
3. **No system decisions.** The system actor can scan but cannot open, decide,
   restrict, or update KYC. This prevents an automation identity from becoming
   a compliance officer.
4. **Least privilege.** `integrity_analyst` cannot see KYC/profile decisions.
   Only `compliance` can decide, restrict, or update KYC.
5. **Append-only evidence.** Alerts, reviews, case events, and decisions reject
   update/delete/truncate. The runtime cannot rewrite history.
6. **SQL injection resistance.** Rule queries are fixed SQL with typed
   parameters. Thresholds are read from a validated JSON object and passed as
   parameters; rule code never becomes SQL text.
7. **Bounded work.** Scan buckets are capped. Queries use time-window indexes.
   The state row serializes scans and prevents a scan storm from multiplying
   alerts.
8. **No public leakage.** Surveillance, alerts, cases, evidence, restrictions,
   and decisions are never returned by a public route. The public log is
   unchanged.
9. **Free-text caution.** Reasons and notes may contain sensitive case detail.
   They are admin-only. M5 has no document upload, so no identity documents are
   stored in these tables.
10. **No real-money activation.** No M5 decision can enable a payment rail or
    change `real_money_enabled`. Deposit and withdrawal denial is unchanged.

---

## 14. Explicit non-goals

M5 does **not** include:

- any UI, web, mobile, or desktop client;
- Arabic copy, localization, country pages, or region pages;
- real-money deposits, withdrawals, custody, payment rails, or payouts;
- changes to M1/M2 accounting, matching, fees, settlement math, or share
  postings;
- changes to M3 market transitions, resolution, disputes, void pricing, public
  log, or tick behavior;
- automated enforcement: no auto-restrict, auto-void, auto-settle, auto-reverse,
  or auto-cancel;
- maker-side eligibility checks or cancellation of resting orders on
  restriction;
- a machine-learned score, risk ranking, or fraud probability;
- cross-market graph analysis beyond the defined pair rule;
- historical backfill of pre-M5 alerts;
- a public disclosure or transparency report;
- KYC document upload, identity-provider integration, sanctions screening, or
  adverse-media screening;
- case appeals, reopening, or a second-level review;
- case-to-case links as a schema object;
- retention, erasure, legal hold, or data-subject export tooling;
- hash chaining or external anchoring of compliance decisions;
- runtime rule editing or runtime admin-role grants;
- notifications, email, SMS, or user-facing warning delivery.

---

## 15. Resolved decisions and sign-off notes

### 15.1 Proposed decisions

| # | Decision |
| --- | --- |
| 1 | M5 is market integrity and compliance operations, not a UI or product-surface milestone. |
| 2 | Four initial rules: self-trade attempts, order churn, counterparty concentration, restricted activity. |
| 3 | Rules are immutable versions; a change inserts a new version and never edits history. |
| 4 | Detection uses fixed buckets, a 60-second lag, and a 12-bucket recheck horizon. |
| 5 | Alerts are immutable observations; triage is an append-only review per alert. |
| 6 | Cases group alerts; `integrity_analyst` investigates and `compliance` decides. |
| 7 | Separation of duties is database-enforced: opener, assignee, and submitter cannot decide. |
| 8 | `restrict_account` is available only from `pending_review` and writes a restriction plus two decisions in one transaction. |
| 9 | Restrictions can be imposed and ended through audited compliance APIs; early end is allowed, extension is a new restriction. |
| 10 | KYC updates require a reason; self-service residency resets are logged as participant decisions. |
| 11 | `compliance_decisions` is a separate append-only log from `admin_audit_log`; no M4 history retrofit. |
| 12 | The scanner starts at the migration baseline; no historical backfill. |
| 13 | `Idempotency-Key` is required for case creation, case mutations, alert dismissal, and restriction create/end; KYC relies on natural state. |
| 14 | M5 adds no automated enforcement, no maker-side checks, and no resting-order cancellation. |

### 15.2 Notes for final sign-off

1. **Rule thresholds.** The four defaults are heuristics for play money. They
   are deliberately conservative enough to produce reviewable volume, not a
   finding. Confirm the initial thresholds before implementation.
2. **Role split.** `integrity_analyst` investigates; `compliance` reviews and
   decides. A user may hold both roles, but cannot decide a case they opened,
   were assigned, or submitted. Confirm this split rather than adding a second
   reviewer role.
3. **One review per alert.** An alert can be dismissed or linked once. If a
   linked case is later found invalid, the alert stays linked to that case; a
   new alert is the correct record for new evidence. Confirm this is acceptable.
4. **Case closure from `open`/`investigating`.** Compliance can close a case
   with `no_action` or `monitor` without a submission. This is for obvious
   duplicates and false positives. `restrict_account` always requires
   `pending_review`. Confirm.
5. **Restriction scope.** M5 reuses the M4 restriction types and the existing
   account/product/market scoping. It does not add a new restriction type.
   Confirm.
6. **KYC reason is required.** This is a small breaking change to the M4 KYC
   route. Existing M4 tests will be updated to supply a reason. Confirm.
7. **Baseline snapshot.** The migration records current KYC/restriction state
   as a system baseline but does not reconstruct prior changes. Confirm that
   this is preferable to starting the log empty.
8. **No hash chain.** Compliance decisions are append-only but not
   hash-chained or externally anchored. Confirm this is sufficient for M5; a
   tamper-evident chain can be a later milestone.
9. **No maker-side restriction enforcement.** M5 detects fills by restricted
   makers but does not cancel resting orders or re-check maker eligibility at
   match time. Confirm this remains a documented future control.
10. **Primary user on multi-user cases.** A case has one `primary_user_id` for
    indexing and decision logging. Alerts retain both users. If linked alerts
    span users, the creator must choose a primary. Confirm.
11. **No historical alerts.** The scanner starts at deployment. Confirm that
    M5 should not retroactively alert on M1-M4 data.
12. **Idempotency requirements.** Case creation, case mutations, alert
    dismissal, and restriction create/end require `Idempotency-Key`. KYC does
    not, because reapplying the same values is a no-op. Confirm.

---

## 16. Acceptance criteria

M5 is ready to implement when this proposal is approved. Implementation is
done when:

1. Migrations `016`-`018` apply cleanly to a fresh database and to a database
   at the M4 baseline.
2. `npm run typecheck` passes.
3. `npm test -- --reporter=verbose` passes, including the new M5 suite and the
   unchanged M1-M4 suites.
4. `npm run demo:m5` passes.
5. Repeated and concurrent scans insert no duplicate alerts.
6. Every KYC, restriction, and case decision writes exactly one compliance
   decision in the same transaction.
7. Append-only guards reject `UPDATE`, `DELETE`, and `TRUNCATE` on alerts,
   reviews, case events, and decisions.
8. Separation of duties rejects opener, assignee, and submitter closes.
9. A restriction and an order on the same user make progress without a
   deadlock.
10. No M1/M2 accounting, M3 lifecycle, public log, real-money denial, or
    existing M4 permission behavior changes except the documented KYC `reason`
    field and the compliance-context requirements on direct fixture writes.
11. No public route exposes surveillance, alert, case, restriction, or
    decision data.
12. The README documents the M5 surface, roles, known limits, and the fact that
    detection is heuristic and does not auto-enforce.
