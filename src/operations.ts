import type { Pool, PoolClient } from "pg";
import {
  IdempotencyConflictError,
  IdempotencyInProgressError,
  LedgerError,
  ValidationError,
  canonicalRequestHash,
  isUuid,
  type AccountNotFoundError,
} from "./ledger.js";
import {
  AdminRoleRequiredError,
  ConflictOfInterestError,
  CrossedBookError,
  DisputeError,
  LifecycleTransitionError,
  MarketInvariantError,
  MarketNotOpenError,
  MarketSpecError,
  OrderNotFoundError,
  ReservationError,
  RetryableTransactionError,
  ShareInvariantError,
} from "./marketErrors.js";

export interface OperationInput {
  actorId: string;
  idempotencyKey: string;
  operation: string;
  path: string;
  payload: Record<string, unknown>;
}

export interface OperationContext {
  client: PoolClient;
  actorId: string;
  idempotencyKey: string;
}

export interface OperationResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

interface StoredOperationRow {
  request_hash: string;
  response_status: number | null;
  response_body: unknown;
  completed_at: Date | null;
}

interface PgError {
  code?: string;
  constraint?: string;
  detail?: string;
}

function getPgError(error: unknown): PgError | null {
  if (error !== null && typeof error === "object" && "code" in error) {
    return error as PgError;
  }
  return null;
}

export function translateM2DatabaseError(error: unknown): Error {
  if (error instanceof LedgerError) {
    return error;
  }

  const pgError = getPgError(error);
  if (!pgError) {
    return error instanceof Error ? error : new Error(String(error));
  }

  if (pgError.code === "23505") {
    if (pgError.constraint === "idempotency_keys_pkey") {
      return new IdempotencyConflictError();
    }
    if (pgError.constraint === "transaction_idempotency_pkey") {
      return new MarketInvariantError("A transaction was already claimed by another idempotency key");
    }
    if (pgError.constraint === "resolution_proposals_market_id_key") {
      return new LifecycleTransitionError("A resolution was already proposed for this market");
    }
    if (pgError.constraint === "disputes_market_id_key") {
      return new DisputeError("Only one dispute is allowed per market");
    }
  }

  if (pgError.code === "23514") {
    switch (pgError.constraint) {
      case "orders_market_not_open":
        return new MarketNotOpenError("not open");
      case "orders_reservation_mismatch":
      case "orders_share_reservation_exceeded":
        return new ReservationError("Order reservations do not match account balances");
      case "orders_fee_snapshot_mismatch":
        return new MarketInvariantError("Order fee snapshot does not match the market fee");
      case "crossed_book":
      case "crossed_book_mint":
        return new CrossedBookError("Order book is crossed after matching");
      case "market_collateral_mismatch":
        return new MarketInvariantError("Market collateral does not equal 100 cents per outstanding pair");
      case "market_settlement_incomplete":
      case "market_settlement_missing":
      case "settlement_total_mismatch":
        return new MarketInvariantError("Market settlement did not close out cleanly");
      case "market_has_open_orders":
        return new MarketInvariantError("A closed or resolved market still has open orders");
      case "market_accounts_incomplete":
        return new MarketInvariantError("Market accounts are incomplete");
      case "trade_legs_mismatch":
      case "trade_fee_mismatch":
      case "trade_ledger_mismatch":
      case "trade_leg_fill_mismatch":
        return new MarketInvariantError("Trade rows are inconsistent");
      case "share_transaction_min_entries":
      case "share_transaction_nonzero_sum":
      case "share_transaction_pair_mismatch":
      case "share_transfer_mismatch":
      case "share_burn_mismatch":
        return new ShareInvariantError("Share transaction is incomplete, unbalanced, or not paired");
      case "share_transaction_idempotency":
        return new ShareInvariantError("Share transaction has no completed idempotency coverage");
      case "share_entries_nonzero":
        return new ValidationError("Share entry amounts must be non-zero");
      case "market_transition_illegal":
      case "proposal_transition_illegal":
        return new LifecycleTransitionError("That market lifecycle transition is not allowed");
      case "market_transition_role":
      case "market_transition_actor_missing":
        return new AdminRoleRequiredError("The acting user is not permitted for this lifecycle transition");
      case "admin_role_required":
        return new AdminRoleRequiredError();
      case "admin_conflict_of_interest":
        return new ConflictOfInterestError();
      case "market_spec_missing":
      case "market_spec_incomplete":
      case "market_spec_timezone":
      case "market_spec_close_time":
      case "market_spec_times":
      case "proposal_market_not_closed":
      case "proposal_void_price_mismatch":
      case "void_price_mismatch":
      case "spec_text_nonempty":
      case "spec_fallback_pair":
      case "spec_cancellation_shape":
      case "spec_window_positive":
      case "spec_decision_deadline_positive":
      case "spec_times_ordered":
        return new MarketSpecError(pgError.detail ?? "The market spec is missing or invalid");
      case "proposal_missing":
      case "proposal_not_finalized":
      case "proposal_dispute_open":
        return new LifecycleTransitionError("The resolution proposal is not in a finalizable state");
      case "dispute_missing":
      case "dispute_market_not_proposed":
      case "dispute_window_closed":
      case "dispute_self":
      case "dispute_self_decision":
      case "dispute_opener_ineligible":
      case "dispute_not_open":
      case "dispute_decision_late":
      case "dispute_decision_shape":
        return new DisputeError(pgError.detail ?? "The dispute cannot be opened or decided");
      case "market_void_missing":
      case "settlement_void_price_mismatch":
      case "void_actor_invalid":
        return new LifecycleTransitionError("The market void record is missing or inconsistent");
      case "public_log_actor_shape":
        return new MarketInvariantError("The public log actor does not match its redaction rules");
      case "m3_append_only":
      case "market_spec_immutable":
      case "proposal_immutable":
      case "dispute_immutable":
        return new MarketInvariantError("Market lifecycle data cannot be changed after the fact");
      default:
        break;
    }
  }

  if (pgError.code === "55000") {
    if (pgError.constraint === "m2_append_only" || pgError.constraint === "ledger_append_only") {
      return new MarketInvariantError("Append-only data cannot be changed");
    }
    if (
      pgError.constraint === "ledger_entry_transaction_closed" ||
      pgError.constraint === "share_entry_transaction_closed"
    ) {
      return new MarketInvariantError("A completed transaction cannot accept new entries");
    }
  }

  if (pgError.code === "40001" || pgError.code === "40P01") {
    return new RetryableTransactionError();
  }

  if (pgError.code === "22P02") {
    return new ValidationError("A supplied identifier or amount has an invalid format");
  }

  return error instanceof Error ? error : new Error(String(error));
}

function assertOperationInput(input: OperationInput): void {
  if (!isUuid(input.actorId)) {
    throw new ValidationError("actorId must be a UUID");
  }
  if (
    typeof input.idempotencyKey !== "string" ||
    input.idempotencyKey.length === 0 ||
    input.idempotencyKey.length > 255
  ) {
    throw new ValidationError("idempotencyKey must be 1..255 characters");
  }
  if (typeof input.operation !== "string" || input.operation.length === 0) {
    throw new ValidationError("operation must be a non-empty string");
  }
  if (typeof input.path !== "string" || input.path.length === 0) {
    throw new ValidationError("path must be a non-empty string");
  }
}

/**
 * Run one business operation under one actor-scoped idempotency key.
 *
 * The placeholder, business rows, ledger rows, mappings, and the completed
 * response are all in one database transaction. A business-rule failure rolls
 * the placeholder back too, so the caller can fix the request and retry with
 * the same key. A concurrent duplicate blocks on the unique key and then sees
 * the committed response.
 */
export async function runIdempotentOperation<T>(
  pool: Pool,
  input: OperationInput,
  handler: (context: OperationContext) => Promise<{ status: number; body: T }>
): Promise<OperationResult<T>> {
  assertOperationInput(input);

  const requestHash = canonicalRequestHash({
    version: 2,
    operation: input.operation,
    path: input.path,
    actorId: input.actorId,
    payload: input.payload,
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const inserted = await client.query(
      `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (actor_id, idempotency_key) DO NOTHING
       RETURNING actor_id`,
      [input.actorId, input.idempotencyKey, requestHash]
    );

    if (inserted.rowCount === 0) {
      const existing = await client.query<StoredOperationRow>(
        `SELECT request_hash, response_status, response_body, completed_at
           FROM idempotency_keys
          WHERE actor_id = $1 AND idempotency_key = $2
          FOR UPDATE`,
        [input.actorId, input.idempotencyKey]
      );

      const row = existing.rows[0];
      if (!row) {
        throw new MarketInvariantError("Idempotency row disappeared while locking it");
      }
      if (row.request_hash !== requestHash) {
        throw new IdempotencyConflictError();
      }
      if (row.completed_at === null) {
        throw new IdempotencyInProgressError();
      }
      if (row.response_status === null || row.response_body === null) {
        throw new MarketInvariantError("Completed idempotency row has no response");
      }

      await client.query("COMMIT");
      return {
        status: row.response_status,
        body: row.response_body as T,
        replayed: true,
      };
    }

    const result = await handler({
      client,
      actorId: input.actorId,
      idempotencyKey: input.idempotencyKey,
    });

    await client.query(
      `UPDATE idempotency_keys
          SET response_status = $3,
              response_body = $4::jsonb,
              completed_at = now()
        WHERE actor_id = $1 AND idempotency_key = $2`,
      [
        input.actorId,
        input.idempotencyKey,
        result.status,
        JSON.stringify(result.body),
      ]
    );

    await client.query("COMMIT");
    return { status: result.status, body: result.body, replayed: false };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection may already be unusable; keep the original failure.
    }
    throw translateM2DatabaseError(error);
  } finally {
    client.release();
  }
}
