import { LedgerError } from "./ledger.js";

export class MarketNotFoundError extends LedgerError {
  constructor(marketId: string) {
    super(`Market ${marketId} was not found`, "market_not_found", 404);
  }
}

export class MarketNotOpenError extends LedgerError {
  constructor(status: string) {
    super(`Orders are accepted only while a market is open (market is ${status})`, "market_not_open", 422);
  }
}

export class OrderNotFoundError extends LedgerError {
  constructor(orderId: string) {
    super(`Order ${orderId} was not found`, "order_not_found", 404);
  }
}

export class OrderNotCancellableError extends LedgerError {
  constructor(status: string) {
    super(`Order cannot be cancelled in status ${status}`, "order_not_cancellable", 409);
  }
}

export class StaleOrderQuoteError extends LedgerError {
  constructor() {
    super(
      "The order book changed after the quote. Refresh the quote before placing the order",
      "quote_stale",
      409
    );
  }
}

export class MarketAlreadyResolvedError extends LedgerError {
  constructor() {
    super("Market has already been resolved with a different outcome", "market_already_resolved", 409);
  }
}

export class ReservationError extends LedgerError {
  constructor(message: string) {
    super(message, "reservation_error", 422);
  }
}

export class CrossedBookError extends LedgerError {
  constructor(message: string) {
    super(message, "crossed_book", 500);
  }
}

export class ShareInvariantError extends LedgerError {
  constructor(message: string) {
    super(message, "share_invariant_violation", 500);
  }
}

export class MarketInvariantError extends LedgerError {
  constructor(message: string) {
    super(message, "market_invariant_violation", 500);
  }
}

export class RetryableTransactionError extends LedgerError {
  constructor() {
    super("The transaction conflicted with another operation; retry", "transaction_retry", 409);
  }
}

export class MarketSpecError extends LedgerError {
  constructor(message: string) {
    super(message, "market_spec_error", 422);
  }
}

export class AdminRoleRequiredError extends LedgerError {
  constructor(message = "The actor does not hold the required admin role") {
    super(message, "admin_role_required", 403);
  }
}

export class LifecycleTransitionError extends LedgerError {
  constructor(message: string) {
    super(message, "invalid_transition", 409);
  }
}

export class DisputeError extends LedgerError {
  constructor(message: string) {
    super(message, "dispute_error", 409);
  }
}

export class ConflictOfInterestError extends LedgerError {
  constructor(message = "An admin with a position or trade in this market cannot act on it") {
    super(message, "conflict_of_interest", 409);
  }
}

export class PublicLogIntegrityError extends LedgerError {
  constructor(message: string) {
    super(message, "public_log_integrity", 500);
  }
}

export class InvalidCursorError extends LedgerError {
  constructor(message = "The cursor is malformed or does not match this request") {
    super(message, "invalid_cursor", 400);
  }
}

export class RangeTooLargeError extends LedgerError {
  constructor(message: string) {
    super(message, "range_too_large", 400);
  }
}
