# M3 schema proposal — market spec, resolution lifecycle, public log, disputes, audit

Status: **implemented and verified.** The shipped schema lives in
`migrations/008_m3_schema.sql` through `010_m3_privileges.sql`, the service in
`src/lifecycle.ts`, and the coverage in `tests/m3-lifecycle.test.ts`. This
document remains the design rationale and sign-off record; the README describes
the final runtime behavior.

This document covers the database design for M3 on top of the approved M1/M2
schema. It deliberately keeps M2 accounting untouched: M3 resolution still
calls the M2 settlement operation, and M3 never posts cash or share entries
itself.

---

## 0. Summary of new objects

| Object | Purpose |
| --- | --- |
| `market_specs` | One immutable-after-open rulebook per market |
| `market_status_transitions` | Seeded legal state-machine edges with allowed roles |
| `resolution_proposals` | One resolution proposal per market |
| `disputes` | One dispute per market, one appeal level, with a decision deadline |
| `market_voids` | Written reason and price for every VOID |
| `public_log_entries` | Hash-chained, append-only public resolution log |
| `admin_roles` | `market_creator`, `resolver`, `dispute_reviewer` grants |
| `admin_audit_log` | Append-only who/what/when/before/after audit trail |
| `surveillance_events` | Append-only order/trade data for later monitoring |

New enums:

```sql
CREATE TYPE admin_role AS ENUM (
    'market_creator', 'resolver', 'dispute_reviewer',
    'system'            -- internal only; cannot be granted
);
CREATE TYPE cancellation_rule AS ENUM (
    'void_at_price', 'last_trade_before_close'
);
CREATE TYPE proposal_status AS ENUM ('pending', 'disputed', 'finalized');
CREATE TYPE dispute_status AS ENUM ('open', 'upheld', 'rejected', 'auto_rejected');
CREATE TYPE void_source AS ENUM ('proposal', 'dispute', 'timeout', 'emergency');
CREATE TYPE public_actor_kind AS ENUM ('admin', 'participant', 'system');
CREATE TYPE public_log_event_type AS ENUM (
    'market_opened',
    'market_closed',
    'resolution_proposed',
    'dispute_opened',
    'dispute_rejected',
    'dispute_upheld',
    'dispute_auto_rejected',
    'market_resolved',
    'market_voided',
    'settlement_completed'
);
CREATE TYPE admin_action_type AS ENUM (
    'market.create',
    'market.spec.update',
    'market.open',
    'market.auto_close',
    'market.close',
    'resolution.propose',
    'resolution.finalize',
    'dispute.decide',
    'dispute.auto_reject',
    'market.timeout_void',
    'market.emergency_void',
    'admin_role.grant',
    'admin_role.revoke'
);
CREATE TYPE surveillance_event_type AS ENUM (
    'order_placed',
    'order_updated',
    'trade'
);
```

`system` is a reserved enum member for automated actions (`tick`). It is
rejected by `admin_roles`, so no user can hold it.

---

## 1. State machine

```
draft ──open──> open ──close──> closed ──propose──> proposed ──finalize──> resolved
                  │               │                    │
                  │               │                    └──deadline──> resolved (auto-reject)
                  └──emergency────┴──emergency/timeout──────────────> voided
```

### 1.1 Legal transitions

| From | To | Allowed actors | Operation |
| --- | --- | --- | --- |
| `draft` | `open` | `market_creator` | `openMarket` — requires a complete spec |
| `open` | `closed` | `market_creator`, `system` | `closeMarket` or `tick` at `close_time` |
| `open` | `voided` | `dispute_reviewer` | emergency void with written reason |
| `closed` | `proposed` | `resolver` | `proposeResolution` |
| `closed` | `voided` | `dispute_reviewer` | emergency void with written reason |
| `closed` | `voided` | `system` | `tick` timeout escalation |
| `proposed` | `resolved` | `resolver`, `dispute_reviewer`, `system` | `finalizeResolution` (YES/NO) |
| `proposed` | `voided` | `resolver`, `dispute_reviewer`, `system` | `finalizeResolution` (VOID) |

No other edges are legal. `resolved` and `voided` are terminal. `draft` cannot
be closed or voided. `open` cannot be proposed. `proposed` cannot return to
`closed`. Direct `open -> resolved` and `closed -> resolved` are illegal: every
settlement goes through a proposal and the dispute path.

### 1.2 Enforcement

```sql
CREATE TABLE market_status_transitions (
    from_status market_status NOT NULL,
    to_status   market_status NOT NULL,
    allowed_roles admin_role[] NOT NULL,
    PRIMARY KEY (from_status, to_status),
    CHECK (from_status <> to_status)
);
```

Seed rows (using array literals):

```sql
INSERT INTO market_status_transitions VALUES
    ('draft',    'open',     ARRAY['market_creator']::admin_role[]),
    ('open',     'closed',   ARRAY['market_creator','system']::admin_role[]),
    ('open',     'voided',   ARRAY['dispute_reviewer']::admin_role[]),
    ('closed',   'proposed', ARRAY['resolver']::admin_role[]),
    ('closed',   'voided',   ARRAY['dispute_reviewer','system']::admin_role[]),
    ('proposed', 'resolved', ARRAY['resolver','dispute_reviewer','system']::admin_role[]),
    ('proposed', 'voided',   ARRAY['resolver','dispute_reviewer','system']::admin_role[]);
```

A `BEFORE UPDATE OF status ON markets` trigger:

- rejects any `(OLD.status, NEW.status)` pair not in the table;
- verifies the acting user recorded on the transition (`opened_by`,
  `closed_by`, `voided_by`, `resolved_by`) holds one of the allowed roles, or
  is the seeded system user when `system` is allowed;
- allows a no-op status update so idempotent operations can update other
  columns.

Because the transition table is deliberately coarse, `finalizeResolution`
adds the per-case guard:

- a `resolver` or `system` finalization requires the dispute window to have
  elapsed and no open dispute;
- a `dispute_reviewer` finalization requires a decided (`upheld` or
  `rejected`) or `auto_rejected` dispute for that market.

New timestamp/actor columns on `markets`:

```sql
ALTER TABLE markets
    ADD COLUMN opened_at TIMESTAMPTZ,
    ADD COLUMN opened_by UUID REFERENCES users(id),
    ADD COLUMN closed_at TIMESTAMPTZ,
    ADD COLUMN closed_by UUID REFERENCES users(id),
    ADD COLUMN proposed_at TIMESTAMPTZ,
    ADD COLUMN voided_at TIMESTAMPTZ,
    ADD COLUMN voided_by UUID REFERENCES users(id);

ALTER TABLE markets
    ADD CONSTRAINT markets_lifecycle_consistent CHECK (
        (status = 'draft'     AND opened_at IS NULL AND closed_at IS NULL
                              AND proposed_at IS NULL AND voided_at IS NULL)
        OR (status = 'open'   AND opened_at IS NOT NULL AND closed_at IS NULL
                              AND proposed_at IS NULL AND voided_at IS NULL)
        OR (status = 'closed' AND opened_at IS NOT NULL AND closed_at IS NOT NULL
                              AND proposed_at IS NULL AND voided_at IS NULL)
        OR (status = 'proposed' AND opened_at IS NOT NULL AND closed_at IS NOT NULL
                              AND proposed_at IS NOT NULL AND voided_at IS NULL)
        OR (status = 'resolved' AND opened_at IS NOT NULL AND closed_at IS NOT NULL
                              AND proposed_at IS NOT NULL AND voided_at IS NULL)
        OR (status = 'voided'   AND opened_at IS NOT NULL AND voided_at IS NOT NULL)
    );
```

The M1 `markets_resolution_consistent` and `markets_resolved_by_consistent`
constraints stay. `resolved_by` is reused for the resolver/system that ran
finalize; `voided_by` is used for every void.

### 1.3 Close and resting orders

Closing a market **reuses M2 `closeMarket`**, which:

- takes the market advisory lock,
- cancels every `open` / `partially_filled` order,
- releases buy cash reservations and sell share reservations,
- writes `cancelled` order events,
- sets `markets.status = 'closed'`.

Orders are rejected after close by the existing M2 `orders_market_open`
trigger. M2's `market_has_open_orders` invariant independently rejects a
committed non-open market that still has an open order. M3 does not invent a
second order-cancellation path.

Emergency VOID from `open` also cancels every resting order: it calls the M2
settlement core, which already performs the cancellation pass before paying
out.

### 1.4 M2 integration change

M2 `resolveMarket` is refactored into the internal
`settleMarketWithin(client, input)`. It still owns cancellation, payout, burn,
the `settlements` row, and the final `markets.status` write, but it is only
reachable from:

- M3 `finalizeResolution` (`proposed -> resolved|voided`),
- M3 emergency void (`open|closed -> voided`),
- M3 timeout escalation (`closed -> voided`).

`closeMarket` is split the same way into `closeMarketWithin`, so `tick` can
close a market inside its own transaction without opening a nested one. The
settlement core sets `resolved_at`/`resolved_by` for every outcome (the M1
consistency constraint requires it) and additionally sets
`voided_at`/`voided_by` for VOID. The public `/resolve` route is replaced by
the M3 lifecycle routes. M2 tests and demos are updated to close, insert a
proposal, and finalize through the M3 helpers. Accounting assertions are
unchanged.

### 1.5 Written void record

Every VOID — whether proposed, decided, timed out, or emergency — writes one
`market_voids` row. This is how "written reason required" is enforced in the
database, and it gives the settlement a single price source.

```sql
CREATE TABLE market_voids (
    market_id UUID PRIMARY KEY REFERENCES markets(id),

    source void_source NOT NULL,
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    void_price_cents SMALLINT NOT NULL CHECK (void_price_cents BETWEEN 1 AND 99),
    actor_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT market_voids_source_actor CHECK (
        -- proposal/dispute voids are authored by the resolver/reviewer;
        -- timeout voids are system-authored; emergency voids are reviewer-authored.
        source IN ('proposal', 'dispute', 'emergency')
        OR actor_id = '00000000-0000-0000-0000-000000000001'
    )
);
```

A deferred constraint trigger on `markets` requires a `market_voids` row
whenever `status = 'voided'`. A second deferred trigger on `settlements`
requires `settlement_price_cents = market_voids.void_price_cents` whenever
`resolution = 'VOID'`, so the void record and the payout cannot diverge.
Source rules enforced by the insert trigger:

| Source | Written by | Price |
| --- | --- | --- |
| `proposal` | resolver's proposal notes (finalized by resolver or system) | proposal snapshot |
| `dispute` | reviewer's decision reasoning | decision snapshot |
| `timeout` | system, reason `resolution deadline passed` | cancellation rule at `max_resolution_time` |
| `emergency` | `dispute_reviewer` with a written reason | cancellation rule at `now` |

The emergency source also runs the conflict-of-interest check in §7.2. The
proposal and dispute sources copy the price already fixed by the proposal or
decision, so the void record and the settlement can never disagree.
`market_voids` is append-only: update, delete, and truncate are rejected by the
same `m3_append_only` guard as the public log.

---

## 2. `market_specs`

```sql
CREATE TABLE market_specs (
    market_id UUID PRIMARY KEY REFERENCES markets(id) ON DELETE RESTRICT,

    question TEXT,
    primary_source_name TEXT,
    primary_source_url TEXT,
    fallback_source_name TEXT,
    fallback_source_url TEXT,
    resolution_timezone TEXT,
    close_time TIMESTAMPTZ,
    tie_break_rule TEXT,
    postponement_rule TEXT,
    cancellation_rule cancellation_rule,
    cancellation_void_price_cents SMALLINT,
    last_trade_fallback_price_cents SMALLINT DEFAULT 50,
    max_resolution_time TIMESTAMPTZ,
    dispute_window_minutes INTEGER,
    dispute_decision_deadline_minutes INTEGER NOT NULL DEFAULT 4320,

    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT spec_text_nonempty CHECK (
        (question IS NULL OR length(btrim(question)) > 0) AND
        (primary_source_name IS NULL OR length(btrim(primary_source_name)) > 0) AND
        (primary_source_url IS NULL OR primary_source_url ~ '^https?://') AND
        (fallback_source_name IS NULL OR length(btrim(fallback_source_name)) > 0) AND
        (fallback_source_url IS NULL OR fallback_source_url ~ '^https?://') AND
        (resolution_timezone IS NULL OR length(btrim(resolution_timezone)) > 0) AND
        (tie_break_rule IS NULL OR length(btrim(tie_break_rule)) > 0) AND
        (postponement_rule IS NULL OR length(btrim(postponement_rule)) > 0)
    ),
    CONSTRAINT spec_fallback_pair CHECK (
        (fallback_source_name IS NULL) = (fallback_source_url IS NULL)
    ),
    CONSTRAINT spec_cancellation_shape CHECK (
        (cancellation_rule IS NULL AND cancellation_void_price_cents IS NULL)
        OR (cancellation_rule = 'void_at_price'
            AND cancellation_void_price_cents BETWEEN 1 AND 99)
        OR (cancellation_rule = 'last_trade_before_close'
            AND cancellation_void_price_cents IS NULL
            AND last_trade_fallback_price_cents BETWEEN 1 AND 99)
    ),
    CONSTRAINT spec_window_positive CHECK (
        dispute_window_minutes IS NULL OR dispute_window_minutes BETWEEN 1 AND 10080
    ),
    CONSTRAINT spec_decision_deadline_positive CHECK (
        dispute_decision_deadline_minutes BETWEEN 1 AND 10080
    ),
    CONSTRAINT spec_times_ordered CHECK (
        close_time IS NULL OR max_resolution_time IS NULL
        OR max_resolution_time > close_time
    )
);
```

Fields are nullable **only while the market is `draft`**.
`dispute_decision_deadline_minutes` is always present thanks to its default
(4320 = 72 hours); everything else must be supplied before opening.

### 2.1 Completeness before open

A deferred constraint trigger on `markets` fires when `status` leaves `draft`
and runs `assert_market_openable(market_id)`, which requires:

- `question`, `primary_source_name`, `primary_source_url`,
  `fallback_source_name`, `fallback_source_url`, `resolution_timezone`,
  `close_time`, `tie_break_rule`, `postponement_rule`, `cancellation_rule`,
  `max_resolution_time`, `dispute_window_minutes` all non-null;
- `resolution_timezone` present in `pg_timezone_names` (checked in the trigger,
  because a CHECK cannot query a catalog portably);
- `close_time > now()` at the moment of opening;
- `max_resolution_time > close_time`;
- the cancellation shape and source URLs valid per the CHECK constraints.

A missing field therefore cannot reach `open`, whether through app code or a
direct SQL update.

### 2.2 Immutability

A `BEFORE INSERT OR UPDATE OR DELETE` trigger on `market_specs` checks the
parent market:

- insert allowed only while the market is `draft`;
- update/delete allowed only while the market is `draft`;
- after `open`, every change raises `market_spec_immutable`.

Draft edits are recorded in `admin_audit_log` (not in the public log).

### 2.3 Backward compatibility

M2 `createMarket` changes to create a `draft` market. The normal flow becomes
create draft → insert/update spec → open. A `createOpenMarket` helper supplies
a complete spec and opens in one call for M2 tests and demos. The migration
assumes the development database is reset (decision 10); no backfill is
attempted.

---

## 3. Resolution proposals

```sql
CREATE TABLE resolution_proposals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    market_id UUID NOT NULL UNIQUE REFERENCES markets(id),

    outcome market_resolution NOT NULL,
    evidence_url TEXT NOT NULL CHECK (evidence_url ~ '^https?://'),
    notes TEXT NOT NULL CHECK (length(btrim(notes)) > 0),

    -- Final payout per YES share: 100 for YES, 0 for NO, 1..99 for VOID.
    settlement_price_cents SMALLINT NOT NULL
        CHECK (settlement_price_cents BETWEEN 0 AND 100),
    CONSTRAINT proposal_price_shape CHECK (
        (outcome = 'YES' AND settlement_price_cents = 100)
        OR (outcome = 'NO' AND settlement_price_cents = 0)
        OR (outcome = 'VOID' AND settlement_price_cents BETWEEN 1 AND 99)
    ),

    proposed_by UUID NOT NULL REFERENCES users(id),
    proposed_at TIMESTAMPTZ NOT NULL,
    dispute_window_ends_at TIMESTAMPTZ NOT NULL,

    status proposal_status NOT NULL DEFAULT 'pending',
    finalized_at TIMESTAMPTZ,
    finalized_by UUID REFERENCES users(id),

    CONSTRAINT proposal_finalized_shape CHECK (
        (status = 'finalized' AND finalized_at IS NOT NULL AND finalized_by IS NOT NULL)
        OR (status <> 'finalized' AND finalized_at IS NULL AND finalized_by IS NULL)
    )
);
```

Rules:

- `UNIQUE (market_id)` means exactly one proposal per market. There is no
  re-proposal and therefore no second appeal.
- A proposal can be inserted only while the market is `closed`; the same
  transaction changes the market to `proposed` and writes the public-log entry.
- `proposed_by` must hold the `resolver` role and must pass the
  conflict-of-interest check in §7.2.
- `dispute_window_ends_at = proposed_at + spec.dispute_window_minutes`.
- For `YES`/`NO` the settlement price is fixed. For `VOID` it is snapshotted
  at proposal time:
  - `void_at_price` → `cancellation_void_price_cents`;
  - `last_trade_before_close` → the last trade price at or before
    `markets.closed_at`; if the market never traded,
    `last_trade_fallback_price_cents` (default 50).
  The snapshotted value cannot drift because the market is already closed.
- The proposal row is immutable except for `status`, `finalized_at`, and
  `finalized_by`. A trigger rejects changes to the outcome, evidence, notes,
  price, author, and timestamps.
- A deferred check on `markets` requires a proposal row when transitioning to
  `proposed`.

---

## 4. Disputes

```sql
CREATE TABLE disputes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    market_id UUID NOT NULL UNIQUE REFERENCES markets(id),
    proposal_id UUID NOT NULL UNIQUE REFERENCES resolution_proposals(id),

    opened_by UUID NOT NULL REFERENCES users(id),
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    opened_at TIMESTAMPTZ NOT NULL,

    decision_deadline_at TIMESTAMPTZ NOT NULL,

    status dispute_status NOT NULL DEFAULT 'open',
    decided_by UUID REFERENCES users(id),
    decided_at TIMESTAMPTZ,
    reasoning TEXT,
    decision_outcome market_resolution,

    CONSTRAINT dispute_decision_shape CHECK (
        (status = 'open'
            AND decided_by IS NULL AND decided_at IS NULL
            AND reasoning IS NULL AND decision_outcome IS NULL)
        OR (status = 'auto_rejected'
            AND decided_by IS NULL AND decided_at IS NOT NULL
            AND length(btrim(reasoning)) > 0
            AND decision_outcome IS NULL)
        OR (status = 'rejected'
            AND decided_by IS NOT NULL AND decided_at IS NOT NULL
            AND length(btrim(reasoning)) > 0
            AND decision_outcome IS NULL)
        OR (status = 'upheld'
            AND decided_by IS NOT NULL AND decided_at IS NOT NULL
            AND length(btrim(reasoning)) > 0
            AND decision_outcome IN ('YES', 'NO', 'VOID'))
    )
);
```

### 4.1 Opening a dispute

- One dispute per market (`UNIQUE (market_id)`). This is the single appeal
  level: once decided — manually or by deadline — no further dispute or appeal
  is possible.
- Only while the market is `proposed`, the proposal is `pending`, and
  `now() <= dispute_window_ends_at`.
- The opener must be eligible: a current non-zero position in the market, or a
  user who appears as the owner of an order in a trade in that market.
- The opener may not be the proposal author.
- Opening the dispute sets `resolution_proposals.status = 'disputed'` and
  writes `dispute_opened` to the public log in the same transaction.
- `decision_deadline_at = opened_at + spec.dispute_decision_deadline_minutes`
  (default 72 hours).

### 4.2 Window and deadline rule

Opening a dispute **pauses finalization immediately**. The market remains
`proposed`; no timeout, finalize, or second dispute can occur while the
dispute is `open`.

- If the committee decides before `decision_deadline_at`, the decision is
  final and the same transaction calls `finalizeResolution`, so the market
  reaches its terminal state in the same commit:
  - `rejected` — the original proposal outcome stands;
  - `upheld` — `decision_outcome` becomes the final outcome (YES, NO, or
    VOID).
- If no decision exists at `decision_deadline_at`, `tick(now)` sets the
  dispute to `auto_rejected` with reasoning “decision deadline expired”, logs
  `dispute_auto_rejected`, and finalizes the original proposal outcome.
- The dispute pause overrides `max_resolution_time`: a market cannot time out
  around an open dispute. The decision deadline is the only clock that applies
  while the dispute is open.
- The window is not extended by a dispute. The pause ends at the decision or
  the decision deadline, whichever comes first.

### 4.3 Role and conflict separation

A `BEFORE INSERT/UPDATE` trigger on `disputes` checks:

- `decided_by` holds `dispute_reviewer`;
- `decided_by <> resolution_proposals.proposed_by` for this market;
- `decided_by <> disputes.opened_by`;
- `decided_by` passes the conflict-of-interest check in §7.2;
- `decision_outcome` is present only for `upheld`.

The human-decider checks are skipped for `status = 'auto_rejected'`, where
`decided_by` is null and the decision is made by `tick`.

A person who proposed the resolution can never decide a dispute on that same
market, even if they hold both `resolver` and `dispute_reviewer` roles.

Apart from the decision columns (`status`, `decided_by`, `decided_at`,
`reasoning`, `decision_outcome`), the dispute row is immutable; a trigger
rejects edits to the opener, reason, and deadline.

---

## 5. Finalization and exactly-once settlement

`finalizeResolution(market)` runs in one database transaction:

1. Take the market advisory lock and lock the market row.
2. Require `markets.status = 'proposed'`, a proposal, and no open dispute
   (unless the caller is `tick` closing an expired dispute).
3. Require the dispute window to have elapsed, or a decided/auto-rejected
   dispute to exist.
4. Determine the final outcome:
   - no dispute → proposal outcome;
   - dispute `rejected` or `auto_rejected` → proposal outcome;
   - dispute `upheld` → dispute decision outcome.
5. Determine the settlement price (YES=100, NO=0, VOID=snapshotted price).
6. For VOID, insert the `market_voids` row (`source = 'proposal'`, or
   `'dispute'` when a dispute supplied the outcome).
7. Call the **M2 settlement core** `settleMarketWithin` on the same client.
   It cancels resting orders, posts the payout and burn, inserts the
   `settlements` row, and sets `markets.status`, `resolution`,
   `resolved_at`/`resolved_by`, and `voided_at`/`voided_by`. M3 posts no ledger
   or share entries.
8. Mark the proposal finalized and append `market_resolved` / `market_voided`
   plus `settlement_completed` to the public log; write the admin audit rows.
9. Commit.

Exactly-once protection:

- the per-market advisory lock serializes concurrent finalizers and ticks;
- `settlements.market_id` remains the primary key, so a second settlement row
  is impossible;
- the status guard makes a concurrent loser see `resolved`/`voided` and return
  the existing settlement (idempotent replay) rather than paying twice;
- the M3 operation key is actor-scoped and replayable like M2 operations.

A concurrent-finalize test fires N simultaneous finalizations and asserts
exactly one settlement row, one payout transaction, one burn transaction, and
one set of terminal public-log entries.

---

## 6. Public resolution log

```sql
CREATE TABLE public_log_entries (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    market_id UUID NOT NULL REFERENCES markets(id),

    sequence BIGINT NOT NULL,              -- per-market, starts at 1
    event_type public_log_event_type NOT NULL,

    -- Public actor representation. Participant identities are never stored.
    actor_kind public_actor_kind NOT NULL,
    actor_id UUID REFERENCES users(id),
    actor_role admin_role,

    payload JSONB NOT NULL,

    previous_hash CHAR(64) NOT NULL,
    entry_hash CHAR(64) NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    UNIQUE (market_id, sequence),
    UNIQUE (market_id, entry_hash),
    CONSTRAINT public_log_hashes_hex CHECK (
        previous_hash ~ '^[0-9a-f]{64}$' AND entry_hash ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT public_log_actor_shape CHECK (
        (actor_kind = 'participant'
            AND actor_id IS NULL AND actor_role IS NULL)
        OR (actor_kind = 'admin'
            AND actor_id IS NOT NULL
            AND actor_role IN ('market_creator', 'resolver', 'dispute_reviewer'))
        OR (actor_kind = 'system'
            AND actor_id IS NOT NULL AND actor_role = 'system')
    )
);
```

### 6.1 Events and actor visibility

| Event | When | Actor shown publicly |
| --- | --- | --- |
| `market_opened` | `draft -> open` | admin id + role |
| `market_closed` | `open -> closed` (manual or `tick`) | admin id + role, or system |
| `resolution_proposed` | proposal inserted | resolver id + role |
| `dispute_opened` | dispute inserted | `market participant` |
| `dispute_rejected` | committee rejects | reviewer id + role |
| `dispute_upheld` | committee upholds | reviewer id + role |
| `dispute_auto_rejected` | decision deadline expires | system |
| `market_resolved` | terminal YES/NO settlement | system, resolver, or reviewer id + role |
| `market_voided` | terminal VOID (proposal, timeout, emergency) | admin/system id + role |
| `settlement_completed` | M2 settlement row and payout/burn transactions | system |

Draft-time spec edits are not public; they appear in the admin audit log.
Proposal notes, evidence URLs, dispute reasons, and decision reasoning are
public-safe and included in `payload`.

Participant identities are hidden at the **database** level: a
`dispute_opened` row stores `actor_kind = 'participant'`, `actor_id = NULL`,
`actor_role = NULL`. The public API renders the actor as the literal
`"market participant"`. The link to the real opener remains in
`disputes.opened_by`, which is not public.

### 6.2 Hash chain

For each market, entry `sequence = n` stores
`previous_hash = entry_hash(n-1)`. The first entry uses
`previous_hash = repeat('0', 64)`.

`entry_hash` is computed by a single SQL function used by both the insert
trigger and the verifier, so the two can never drift:

```text
sha256_hex(
  canonical_json({
    version: 1,
    marketId,
    sequence,
    eventType,
    actor: { kind, id, role }        -- participant: {kind:'participant', label:'market participant'}
    payload,
    previousHash,
    createdAt                        -- UTC, microsecond precision
  })
)
```

A `BEFORE INSERT` trigger:

1. locks the previous entry for the market (or relies on the market advisory
   lock held by the caller);
2. assigns `sequence = previous + 1`;
3. assigns `previous_hash`;
4. assigns `created_at = clock_timestamp()`;
5. computes `entry_hash`;
6. rejects any caller-supplied sequence/hash inconsistency.

`pgcrypto` is installed by migration `008` (`CREATE EXTENSION IF NOT EXISTS
pgcrypto`). It is available in the target image (PostgreSQL 16.15, pgcrypto
1.3). SHA-256 is `encode(digest(convert_to(canonical, 'UTF8'), 'sha256'),
'hex')`.

Because participant actor ids are not part of the hashed representation,
anyone can recompute the chain from the public endpoint alone. The trade-off
is deliberate: participant IDs are not bound by the chain, but the admin
audit log and `disputes.opened_by` retain them internally.

### 6.3 Append-only and verification

- `BEFORE UPDATE/DELETE/TRUNCATE` triggers raise `public_log_append_only`,
  matching the ledger guards.
- The runtime role has `SELECT` and `EXECUTE` on `append_public_log(...)`; it
  has no direct `INSERT`, `UPDATE`, or `DELETE`. `append_public_log` validates
  that an `admin` actor holds the claimed role and that a `participant` row
  carries no actor id.
- `verify_public_log(market_id)` walks the chain in sequence order, recomputes
  every hash with the same SQL function, compares links, and returns:
  `ok`, `entries_checked`, `first_broken_sequence`, `reason`.
- `GET /v1/markets/:marketId/log` returns entries (no auth).
- `GET /v1/markets/:marketId/log/verify` returns the verification report.

The verify endpoint never trusts stored hashes: it recomputes from stored
fields and reports the first mismatch. A superuser who disables triggers and
mutates a payload is detected by the chain check; a normal app/owner mutation
is blocked by the append-only triggers.

---

## 7. Admin roles, conflict of interest, and audit

### 7.1 Roles

```sql
CREATE TABLE admin_roles (
    user_id UUID NOT NULL REFERENCES users(id),
    role admin_role NOT NULL,
    granted_by UUID REFERENCES users(id),
    granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, role),
    CONSTRAINT admin_roles_no_system CHECK (role <> 'system')
);
```

| Role | May |
| --- | --- |
| `market_creator` | create a draft market, edit its spec while draft, open/close |
| `resolver` | propose a resolution, finalize an undisputed proposal |
| `dispute_reviewer` | decide a dispute, emergency-void an open/closed market |

A user may hold multiple roles. Role grants are owner/migration-only for M3.
Every grant and revoke is audited.

### 7.2 Conflict of interest (DB-enforced)

A resolver or dispute reviewer may not act on a market in which they hold a
position or have traded.

```sql
CREATE FUNCTION assert_no_market_conflict(p_user UUID, p_market UUID)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM share_accounts
         WHERE user_id = p_user AND market_id = p_market
           AND balance_shares <> 0
    ) THEN
        RAISE EXCEPTION 'admin_conflict_of_interest: position';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM trade_legs tl
          JOIN orders o ON o.id = tl.order_id
         WHERE o.market_id = p_market AND o.user_id = p_user
    ) THEN
        RAISE EXCEPTION 'admin_conflict_of_interest: trade';
    END IF;

    -- Only reachable for emergency VOID while the market is still open:
    -- a resting order is an economic interest even before it trades.
    IF EXISTS (
        SELECT 1 FROM orders
         WHERE user_id = p_user AND market_id = p_market
           AND status IN ('open', 'partially_filled')
    ) THEN
        RAISE EXCEPTION 'admin_conflict_of_interest: open order';
    END IF;
END;
$$;
```

Called from:

- the `resolution_proposals` insert trigger, with `proposed_by`;
- the `disputes` decision trigger, with `decided_by`;
- the `market_voids` insert trigger, with the emergency actor when
  `source = 'emergency'`.

It is deliberately **not** applied to `disputes.opened_by`: opening a dispute
requires the opposite — a position or trade history — and is checked by the
eligibility rule in §4.1.

This check is complete for proposal and dispute decisions because the market is
already closed: no new order can be accepted, and close has cancelled every
resting order. For emergency VOID while the market is still open, the
resting-order clause covers the one remaining exposure, and the per-market
advisory lock prevents a trade from landing between the check and the void.

A reviewer may still review a market they merely watched; the restriction is
position/trade ownership, as specified.

### 7.3 Audit log

```sql
CREATE TABLE admin_audit_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id UUID NOT NULL REFERENCES users(id),
    actor_role admin_role NOT NULL,
    action admin_action_type NOT NULL,
    market_id UUID REFERENCES markets(id),
    target_table TEXT,
    target_id TEXT,
    before_state JSONB,
    after_state JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
```

- One row per admin action: create, spec edit, open, auto-close, close, propose,
  finalize, dispute decision, auto-reject, timeout void, emergency void, role
  grant/revoke.
- `before_state` / `after_state` are `to_jsonb(OLD)` / `to_jsonb(NEW)` for the
  affected row, or a compact object for multi-row operations.
- Inserted by `AFTER` triggers on `markets`, `market_specs`,
  `resolution_proposals`, `disputes`, `market_voids`, and `admin_roles`, using
  transaction-local context set by the operation:
  `SET LOCAL praxis.actor_id = ...; SET LOCAL praxis.admin_role = ...;
  SET LOCAL praxis.action = ...;`.
- Automatic actions set `praxis.actor_role = 'system'` and the seeded system
  user id.
- Append-only triggers and missing app `UPDATE`/`DELETE` privileges.
- Indexes: `(market_id, created_at)`, `(actor_id, created_at)`.

The audit table is not public; only the public resolution log is exposed
without auth.

---

## 8. `tick(now)` — idempotent lifecycle driver

`tick` is a service operation, not a SQL function, because the actual
settlement is the M2 TypeScript operation and must not be reimplemented in
SQL. It orchestrates existing operations:

```ts
tick(pool, { now, limit = 50 }): Promise<TickResult>
```

Each due market is processed in its own transaction, so one bad market cannot
block the batch. For each market it:

1. takes the market advisory lock and re-reads state;
2. **close** — if `status = 'open'` and `close_time <= now`, runs the M2 close
   path at effective time `now`, cancels resting orders, logs `market_closed`
   with `{ trigger: 'close_time' }`, audits `market.auto_close`; the same call
   then re-evaluates the timeout condition so a long outage collapses
   close → void in one pass;
3. **timeout** — if `status = 'closed'`, no proposal exists, and
   `max_resolution_time <= now`, writes `market_voids` with
   `source = 'timeout'` and a system reason, settles VOID at the cancellation
   rule price, logs `market_voided` with `{ trigger: 'timeout', reason }`,
   audits `market.timeout_void`;
4. **dispute deadline** — if `status = 'proposed'` and an open dispute has
   `decision_deadline_at <= now`, sets the dispute to `auto_rejected` with
   reasoning, logs `dispute_auto_rejected`, finalizes the original proposal
   outcome (inserting `market_voids` with `source = 'proposal'` when that
   outcome is VOID), logs the terminal event and `settlement_completed`, audits
   `dispute.auto_reject`.

Properties:

- **Idempotent.** Every step is guarded by the current state. A second call at
  the same `now` (or a later `now`) finds nothing due and returns an empty
  result. `market_voids.market_id` and `settlements.market_id` are primary
  keys, so a double void/settlement is impossible even under a race.
- **Concurrency-safe.** Per-market advisory locks plus status guards serialize
  `tick` against manual close/finalize/void.
- **Injectable clock.** All business decisions and timestamps use `now`
  (`close_time <= now`, `max_resolution_time <= now`,
  `decision_deadline_at <= now`, `closed_at = now`). `created_at` columns
  still use `clock_timestamp()`. Tests pass fixed `Date` objects.
- **Bounded.** `limit` caps markets per call. Default 50. This matters because
  settling a 1,000-position market takes ~10.5 s; a large batch would be long.
- **No idempotency key.** `tick` is state-driven, not request-driven; it is
  safe to call from a cron or an admin endpoint as often as desired.

Result shape:

```json
{
  "effectiveNow": "2026-11-12T00:00:00.000Z",
  "closed": ["market-id"],
  "timedOut": [],
  "disputesAutoRejected": [],
  "settled": [],
  "errors": []
}
```

`POST /v1/admin/tick` accepts an optional `now` (admin/test use). Production
cron omits it and uses the server clock.

---

## 9. Surveillance hook (data only)

```sql
CREATE TABLE surveillance_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    market_id UUID NOT NULL REFERENCES markets(id),
    event_type surveillance_event_type NOT NULL,
    user_id UUID REFERENCES users(id),
    order_id UUID REFERENCES orders(id),
    trade_id UUID REFERENCES trades(id),
    details JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
```

- `AFTER INSERT` on `orders` → `order_placed`.
- `AFTER UPDATE OF status, filled_quantity, remaining_quantity` on `orders` →
  `order_updated`.
- `AFTER INSERT` on `trades` → `trade`.
- `details` carries the observable fields needed later: side, outcome, price,
  quantity, remaining, fee, order/trade identifiers, and status.
- Append-only; indexes on `(market_id, created_at)` and `(user_id, created_at)`.
- User ids stay internal; this table is never public.
- No detection, scoring, alerting, or enforcement logic.

---

## 10. Privileges and ownership

Following the M2 pattern:

- New NOLOGIN role `praxis_m3_writer` owns the hash/audit trigger functions
  and has the table rights those functions need.
- `praxis_app` gets:
  - `SELECT` on `market_specs`, `resolution_proposals`, `disputes`,
    `market_voids`, `public_log_entries`, and `admin_roles`;
  - `EXECUTE` on `append_public_log`, `verify_public_log`,
    `assert_no_market_conflict`, and the M3 operation functions;
  - no `UPDATE`/`DELETE`/`TRUNCATE` on append-only logs;
  - no direct `INSERT` into `public_log_entries` or `admin_audit_log` (writes go
    through security-definer functions/triggers).
- Append-only guards reuse the `reject_ledger_mutation` style with the distinct
  constraint name `m3_append_only` so tests can identify them.
- `markets` app `UPDATE` remains, but the transition trigger rejects illegal
  edges and missing reasons.
- `CREATE EXTENSION pgcrypto` runs as the owner in migration `008`.

No authentication is introduced. Actor identity is still request-supplied, as
in M2; M4 will bind it to a real identity.

---

## 11. Tests planned

1. **Spec completeness and immutability**
   - draft with null fields cannot open;
   - every missing required field independently blocks open;
   - missing `fallback_source_name` or `fallback_source_url` blocks open;
   - invalid timezone, invalid URL, `max_resolution_time <= close_time`, and
     invalid cancellation shape are rejected;
   - `dispute_decision_deadline_minutes` defaults to 4320 and rejects values
     outside 1..10080;
   - spec update/delete after open is rejected;
   - spec update in draft is allowed and audited.

2. **State machine**
   - every legal transition succeeds;
   - every illegal pair in the full `market_status × market_status` matrix is
     rejected by the DB;
   - `open -> resolved` and `closed -> resolved` are rejected;
   - emergency `open -> voided` and `closed -> voided` require
     `dispute_reviewer` and a reason;
   - close cancels all resting orders and releases reservations;
   - no orders after close.

3. **Resolution**
   - propose with a resolver role, window opens, finalize after window with no
     dispute → M2 settlement called once;
   - non-resolver cannot propose;
   - proposal after close only;
   - second proposal rejected;
   - disputed proposal cannot finalize until decision;
   - upheld dispute uses the decision outcome;
   - rejected dispute uses the original outcome;
   - proposal VOID snapshots the cancellation rule price;
   - timeout with no proposal voids using fixed price and last-trade price,
     including the no-trade fallback of 50.

4. **Dispute deadline**
   - decision after `dispute_window_ends_at` is rejected;
   - no decision by `decision_deadline_at` auto-rejects and finalizes the
     proposal outcome;
   - auto-rejection logs `dispute_auto_rejected` + terminal event +
     `settlement_completed`;
   - timeout does not fire around an open dispute;
   - injected clock controls both the window and the deadline.

5. **Conflict of interest**
   - resolver holding a YES/NO position cannot propose;
   - resolver with trade history cannot propose;
   - reviewer holding a position cannot decide;
   - reviewer with trade history cannot decide;
   - reviewer cannot decide a dispute they opened;
   - proposer cannot decide the same market even with both roles;
   - missing role rejected.

6. **Public log**
   - one entry per state change/proposal/dispute/decision/settlement;
   - sequence and previous hash assigned correctly;
   - participant events expose `market participant` and no user UUID;
   - admin events expose actor id + role;
   - app/owner UPDATE/DELETE/TRUNCATE rejected;
   - forged/mutated payload detected by verify (the demo disables triggers,
     mutates, re-enables, and verifies a break);
   - verify returns clean after restoration;
   - chain recomputes from the public representation only.

7. **Exactly-once finalize and tick**
   - N concurrent finalize calls → one settlement, one payout transaction, one
     burn transaction, one terminal log pair;
   - idempotent replay returns the same result;
   - repeated `tick(now)` is a no-op;
   - concurrent `tick(now)` calls process each market once;
   - `tick` closes at `close_time`, times out after `max_resolution_time`, and
     auto-rejects at `decision_deadline_at`.

8. **Audit and surveillance**
   - every admin action produces exactly one audit row with before/after;
   - system actions use the system role;
   - order/trade events are captured with the right user/order/trade IDs;
   - audit/surveillance append-only.

9. **Regression and concurrency**
   - M1 30 tests and M2 23 functional tests + fuzz stay green;
   - add a **cross-market concurrency test**: several users trade in multiple
     markets simultaneously, settle/void them concurrently, and reconciliation
     stays clean. This directly exercises the documented global cash/share lock
     order.
   - fuzz default rises to **200 runs**; `FUZZ_SEED` pins the seed and
     `FUZZ_RUNS=500` supports release checks.

10. **Demo**
    - one market draft → spec → open → trades → close → propose → dispute →
      decision → settled;
    - a second market auto-closes via `tick` and times out to VOID;
    - print the public log and its verification;
    - attempt a failed append-only tamper, then simulate a chain break with
      triggers disabled and show verification detecting it.

---

## 12. Migration plan

1. `008_m3_schema.sql` — `pgcrypto`, enums, tables, indexes, constraints,
   `markets` lifecycle columns, transition seed.
2. `009_m3_invariants.sql` — spec completeness and immutability, transition
   trigger, proposal/dispute/market_voids triggers, conflict-of-interest
   function, hash-chain function and verify, audit triggers, surveillance
   triggers, append-only guards.
3. `010_m3_privileges.sql` — writer/app grants and revokes.
4. Refactor `createMarket` to draft + spec + open; add `createOpenMarket`;
   split M2 `resolveMarket`/`closeMarket` into `settleMarketWithin`/
   `closeMarketWithin`; update M2 helpers and demos.
5. Add `src/lifecycle.ts` (`tick`), M3 service functions, routes, tests, and
   `scripts/demo-m3.ts`.
6. Fuzz configuration: 200 runs default, `FUZZ_SEED`, `FUZZ_RUNS=500`.
7. README: M3 sections plus the known-limit note.

---

## 13. Resolved decisions and sign-off notes

| # | Decision |
| --- | --- |
| 1 | `fallback_source_name` + `fallback_source_url`, structured like the primary source |
| 2 | `max_resolution_time` is an absolute timestamp |
| 3 | One dispute per market |
| 4 | Upheld overrides with a new outcome; rejected keeps the proposal |
| 5 | VOID price snapshotted at proposal; no-trade fallback 50 |
| 6 | Added `open -> voided` and `closed -> voided` by `dispute_reviewer` with written reason and public log; settles at the spec cancellation price |
| 7 | Public log shows admin actor id + role; participants render as `market participant` and their ids are not stored in the log |
| 8 | Audit via DB triggers with session context |
| 9 | Role grants owner/migration-only |
| 10 | Reset the development database |
| 11 | `dispute_decision_deadline_minutes` default 4320 (72h); expiry auto-rejects, finalizes the proposal, and logs publicly |
| 12 | DB-enforced conflict of interest for resolvers and reviewers |
| 13 | Idempotent `tick(now)` with injectable clock |

### Notes for final sign-off

1. **Deadline units.** `dispute_decision_deadline` is modelled as
   `dispute_decision_deadline_minutes`, default `4320` (72 hours), measured
   from dispute opening. Confirm this is the intended interpretation.
2. **System actor.** Automated actions use a reserved `system` value in
   `admin_role`. It cannot be granted through `admin_roles`. Confirm.
3. **Written void reason.** Every VOID writes a row to `market_voids`
   (`source`, `reason`, `void_price_cents`, actor). This is how “written reason
   required” is enforced in the database, and it keeps the void price and the
   settlement price identical. Confirm.
4. **README known limit.** The single-transaction settlement cost (~10.5 s per
   1,000 positions) will be documented as a pre-real-money item.
5. **Resting orders count as a conflict.** For emergency VOID from `open`, the
   conflict check also rejects a reviewer with a resting order in that market.
   This extends “position or traded” to open economic interest; for proposal
   and dispute decisions it is a no-op because the market is already closed.
6. **`tick` is a service operation, not a SQL function.** The settlement step
   is the approved M2 TypeScript operation, and reimplementing it in SQL would
   duplicate accounting. `tick(pool, { now, limit })` orchestrates
   `closeMarketWithin`, VOID settlement, and auto-rejection in per-market
   transactions; every state change is still enforced by the DB triggers.
   Confirm this interpretation of “tick(now) function”.

---

## 14. Explicit non-goals

No changes to M1/M2 accounting, matching, fees, or settlement math; no
permissions framework, `/quote`, faucet changes, UI, dispute appeals beyond one
level, manipulation detection, or real-money support.
