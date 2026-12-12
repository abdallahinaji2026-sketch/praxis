import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type Currency = "PLAY";
export type AccountType =
  | "user_cash_available"
  | "user_cash_reserved"
  | "market_collateral"
  | "market_fees"
  | "system_faucet";
export type LedgerTransactionType =
  | "faucet_grant"
  | "order_reserve"
  | "order_release"
  | "trade_cash"
  | "fee_charge"
  | "market_settlement"
  | "market_void_refund"
  | "reversal";

export interface LedgerEntryInput {
  accountId: string;
  amountCents: bigint;
}

export interface PostLedgerInput {
  actorId: string;
  idempotencyKey: string;
  /** Logical operation name, e.g. "faucet.grant". Part of the request hash. */
  operation: string;
  /** Request path, e.g. "/v1/ledger/faucet-grants". Part of the request hash. */
  path: string;
  txType: LedgerTransactionType;
  currency?: Currency;
  entries: readonly LedgerEntryInput[];
  reversesTransactionId?: string;
}

export interface ReverseLedgerInput {
  actorId: string;
  idempotencyKey: string;
  /** Logical operation name, e.g. "ledger.reverse". Part of the request hash. */
  operation: string;
  /** Request path, e.g. "/v1/ledger/reversals". Part of the request hash. */
  path: string;
  transactionId: string;
}

/** A cash transaction posted inside an already-open M2 operation. */
export interface CashPostInput {
  actorId: string;
  idempotencyKey: string;
  txType: LedgerTransactionType;
  currency?: Currency;
  entries: readonly LedgerEntryInput[];
  reversesTransactionId?: string;
}

export interface LedgerEntryResult {
  accountId: string;
  amountCents: string;
}

export interface LedgerResult {
  transactionId: string;
  txType: LedgerTransactionType;
  currency: Currency;
  actorId: string;
  createdAt: string;
  reversesTransactionId: string | null;
  entries: LedgerEntryResult[];
  replayed: boolean;
}

export interface AccountBalance {
  accountId: string;
  accountType: AccountType;
  currency: Currency;
  balanceCents: string;
}

export class LedgerError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly httpStatus: number
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends LedgerError {
  constructor(message: string) {
    super(message, "validation_error", 400);
  }
}

export class IdempotencyConflictError extends LedgerError {
  constructor() {
    super(
      "Idempotency key was already used with a different request",
      "idempotency_conflict",
      409
    );
  }
}

export class IdempotencyInProgressError extends LedgerError {
  constructor() {
    super("Idempotency key is currently in progress", "idempotency_in_progress", 409);
  }
}

export class InsufficientFundsError extends LedgerError {
  constructor(accountId?: string) {
    super(
      accountId
        ? `Insufficient funds in account ${accountId}`
        : "Insufficient funds for this transaction",
      "insufficient_funds",
      422
    );
  }
}

export class ReversalWouldNegativeBalanceError extends LedgerError {
  constructor(accountId?: string) {
    super(
      accountId
        ? `Reversing this transaction would make account ${accountId} negative`
        : "Reversing this transaction would make an account negative",
      "reversal_would_negative_balance",
      422
    );
  }
}

export class ReversalOfReversalError extends LedgerError {
  constructor() {
    super(
      "Reversing a reversal is not allowed; post a new transaction instead",
      "reversal_of_reversal",
      422
    );
  }
}

export class ReversalMismatchError extends LedgerError {
  constructor() {
    super(
      "Reversal entries must be the exact negation of the original transaction",
      "reversal_mismatch",
      422
    );
  }
}

export class CurrencyMismatchError extends LedgerError {
  constructor() {
    super("All accounts and entries must use the transaction currency", "currency_mismatch", 422);
  }
}

export class AccountNotFoundError extends LedgerError {
  constructor(accountId: string) {
    super(`Account ${accountId} was not found`, "account_not_found", 404);
  }
}

export class ActorNotFoundError extends LedgerError {
  constructor() {
    super("The actor for this request does not exist", "actor_not_found", 404);
  }
}

export class TransactionNotFoundError extends LedgerError {
  constructor(transactionId: string) {
    super(`Transaction ${transactionId} was not found`, "transaction_not_found", 404);
  }
}

export class TransactionAlreadyReversedError extends LedgerError {
  constructor() {
    super("This transaction has already been reversed", "transaction_already_reversed", 409);
  }
}

export class LedgerInvariantError extends LedgerError {
  constructor(message: string) {
    super(message, "ledger_invariant_violation", 500);
  }
}

interface NormalizedEntry {
  accountId: string;
  amountCents: bigint;
}

interface StoredResponseBody {
  transactionId: string;
  txType: LedgerTransactionType;
  currency: Currency;
  actorId: string;
  createdAt: string;
  reversesTransactionId: string | null;
  entries: LedgerEntryResult[];
}

interface IdempotencyRow {
  request_hash: string;
  response_body: unknown;
  completed_at: Date | null;
}

interface LockedAccountRow {
  id: string;
  account_type: AccountType;
  currency: Currency;
  balance_cents: string;
}

interface PgError {
  code?: string;
  constraint?: string;
  detail?: string;
}

interface ExecuteRequest {
  actorId: string;
  idempotencyKey: string;
  requestHash: string;
  txType: LedgerTransactionType;
  currency?: Currency;
  entries?: readonly NormalizedEntry[];
  reversesTransactionId?: string | null;
  deriveReversal?: boolean;
  beforePost?: (client: PoolClient) => Promise<void>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INT64 = 9_223_372_036_854_775_807n;
const MIN_INT64 = -9_223_372_036_854_775_808n;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function assertUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function assertNonEmptyString(value: unknown, field: string, maxLength = 255): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new ValidationError(`${field} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value;
}

function assertCurrency(value: Currency | undefined): Currency {
  const currency = value ?? "PLAY";
  if (currency !== "PLAY") {
    throw new ValidationError(`Unsupported currency: ${String(currency)}`);
  }
  return currency;
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) {
        sorted[key] = canonicalValue(source[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalRequestHash(payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(payload)))
    .digest("hex");
}

function normalizeEntries(entries: readonly LedgerEntryInput[]): NormalizedEntry[] {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new ValidationError("A ledger transaction requires at least 2 entries");
  }

  const normalized: NormalizedEntry[] = [];
  const seen = new Set<string>();
  let sum = 0n;

  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") {
      throw new ValidationError("Each entry must have an accountId and an integer amountCents");
    }
    const accountId = assertUuid(entry.accountId, "entry.accountId");
    if (typeof entry.amountCents !== "bigint") {
      throw new ValidationError("amountCents must be a bigint (integer cents)");
    }
    if (entry.amountCents === 0n) {
      throw new ValidationError("Ledger entry amounts must be non-zero");
    }
    if (entry.amountCents > MAX_INT64 || entry.amountCents < MIN_INT64) {
      throw new ValidationError("amountCents is outside the signed 64-bit range");
    }
    if (seen.has(accountId)) {
      throw new ValidationError(
        `Account ${accountId} appears more than once; each account may be touched once per transaction`
      );
    }
    seen.add(accountId);
    sum += entry.amountCents;
    normalized.push({ accountId, amountCents: entry.amountCents });
  }

  if (sum !== 0n) {
    throw new ValidationError(`Ledger entries must sum to exactly zero (got ${sum.toString()} cents)`);
  }

  return normalized.sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0
  );
}

function validateCommon(input: {
  actorId: unknown;
  idempotencyKey: unknown;
  operation: unknown;
  path: unknown;
}): { actorId: string; idempotencyKey: string; operation: string; path: string } {
  return {
    actorId: assertUuid(input.actorId, "actorId"),
    idempotencyKey: assertNonEmptyString(input.idempotencyKey, "idempotencyKey", 255),
    operation: assertNonEmptyString(input.operation, "operation", 128),
    path: assertNonEmptyString(input.path, "path", 2048),
  };
}

function parseStoredBody(value: unknown): StoredResponseBody {
  if (value === null || typeof value !== "object") {
    throw new LedgerInvariantError("Stored idempotency response body is not an object");
  }
  const body = value as Partial<StoredResponseBody>;
  if (
    typeof body.transactionId !== "string" ||
    typeof body.txType !== "string" ||
    typeof body.currency !== "string" ||
    typeof body.actorId !== "string" ||
    typeof body.createdAt !== "string" ||
    !Array.isArray(body.entries)
  ) {
    throw new LedgerInvariantError("Stored idempotency response body is malformed");
  }
  return body as StoredResponseBody;
}

function getPgError(error: unknown): PgError | null {
  if (error !== null && typeof error === "object" && "code" in error) {
    return error as PgError;
  }
  return null;
}

function translateDatabaseError(error: unknown, txType: LedgerTransactionType): Error {
  if (error instanceof LedgerError) {
    return error;
  }

  const pgError = getPgError(error);
  if (!pgError) {
    return error instanceof Error ? error : new Error(String(error));
  }

  if (pgError.code === "23514") {
    switch (pgError.constraint) {
      case "accounts_nonnegative":
        return txType === "reversal"
          ? new ReversalWouldNegativeBalanceError()
          : new InsufficientFundsError();
      case "reversal_of_reversal":
        return new ReversalOfReversalError();
      case "reversal_entry_mismatch":
        return new ReversalMismatchError();
      case "ledger_transaction_min_entries":
      case "ledger_transaction_nonzero_sum":
        return new ValidationError("The database rejected an incomplete or unbalanced transaction");
      case "ledger_transaction_idempotency":
        return new LedgerInvariantError("A committed ledger transaction must have completed idempotency");
      case "ledger_entries_amount_nonzero":
        return new ValidationError("Ledger entry amounts must be non-zero");
      default:
        break;
    }
  }

  if (pgError.code === "23505") {
    if (pgError.constraint === "ledger_transactions_reverses_transaction_id_key") {
      return new TransactionAlreadyReversedError();
    }
    if (pgError.constraint === "idempotency_keys_pkey") {
      return new IdempotencyConflictError();
    }
  }

  if (pgError.code === "23503") {
    if (pgError.constraint?.includes("actor")) {
      return new ActorNotFoundError();
    }
    if (pgError.constraint?.includes("account")) {
      return new AccountNotFoundError("referenced by the transaction");
    }
  }

  if (pgError.code === "22P02") {
    return new ValidationError("A supplied identifier or amount has an invalid format");
  }

  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Post one balanced ledger transaction.
 *
 * Everything below happens in one database transaction: the idempotency
 * placeholder, account locks, ledger transaction, entries, balance updates
 * (via trigger), and idempotency completion. Any business-rule failure rolls
 * back all of it, including the idempotency row, so the client can correct the
 * request and retry with the same key.
 * The optional guard runs in this transaction only for a new idempotency key.
 */
export async function postLedgerTransaction(
  pool: Pool,
  input: PostLedgerInput,
  beforePost?: (client: PoolClient) => Promise<void>
): Promise<LedgerResult> {
  const common = validateCommon(input);
  const currency = assertCurrency(input.currency);
  const entries = normalizeEntries(input.entries);
  const reversesTransactionId =
    input.reversesTransactionId === undefined ? null : assertUuid(input.reversesTransactionId, "reversesTransactionId");

  if ((input.txType === "reversal") !== (reversesTransactionId !== null)) {
    throw new ValidationError(
      "txType 'reversal' and reversesTransactionId must be supplied together"
    );
  }

  const requestHash = canonicalRequestHash({
    version: 1,
    operation: common.operation,
    path: common.path,
    actorId: common.actorId,
    txType: input.txType,
    currency,
    reversesTransactionId,
    entries: entries.map((entry) => ({
      accountId: entry.accountId,
      amountCents: entry.amountCents.toString(),
    })),
  });

  return executePost(pool, {
    ...common,
    requestHash,
    txType: input.txType,
    currency,
    entries,
    reversesTransactionId,
    beforePost,
  });
}

/**
 * Reverse a transaction. The service derives the entries from the original,
 * so they are always the exact negation. The database independently enforces
 * the same rule for anyone writing SQL directly.
 */
export async function reverseLedgerTransaction(
  pool: Pool,
  input: ReverseLedgerInput
): Promise<LedgerResult> {
  const common = validateCommon(input);
  const transactionId = assertUuid(input.transactionId, "transactionId");

  const requestHash = canonicalRequestHash({
    version: 1,
    operation: common.operation,
    path: common.path,
    actorId: common.actorId,
    txType: "reversal",
    reversesTransactionId: transactionId,
  });

  return executePost(pool, {
    ...common,
    requestHash,
    txType: "reversal",
    reversesTransactionId: transactionId,
    deriveReversal: true,
  });
}

export async function recordTransactionIdempotency(
  client: PoolClient,
  kind: "cash" | "share",
  transactionId: string,
  actorId: string,
  idempotencyKey: string
): Promise<void> {
  await client.query(
    `INSERT INTO transaction_idempotency
       (transaction_kind, transaction_id, actor_id, idempotency_key)
     VALUES ($1, $2, $3, $4)`,
    [kind, transactionId, actorId, idempotencyKey]
  );
}

/**
 * Post one balanced cash transaction inside an already-open database
 * transaction. No idempotency handling is done here; the caller owns the
 * operation key and must call recordTransactionIdempotency.
 */
async function executeLedgerWithin(
  client: PoolClient,
  request: ExecuteRequest
): Promise<LedgerResult> {
  let txType = request.txType;
  let currency: Currency;
  let entries: NormalizedEntry[];

  if (request.deriveReversal) {
    if (!request.reversesTransactionId) {
      throw new ValidationError("A reversal requires a transactionId");
    }

    const original = await client.query<{
      tx_type: LedgerTransactionType;
      currency: Currency;
    }>(
      `SELECT tx_type, currency
         FROM ledger_transactions
        WHERE id = $1`,
      [request.reversesTransactionId]
    );

    const originalRow = original.rows[0];
    if (!originalRow) {
      throw new TransactionNotFoundError(request.reversesTransactionId);
    }
    if (originalRow.tx_type === "reversal") {
      throw new ReversalOfReversalError();
    }

    const priorReversal = await client.query(
      `SELECT 1
         FROM ledger_transactions
        WHERE reverses_transaction_id = $1`,
      [request.reversesTransactionId]
    );
    if (priorReversal.rowCount !== 0) {
      throw new TransactionAlreadyReversedError();
    }

    const originalEntries = await client.query<{
      account_id: string;
      amount_cents: string;
    }>(
      `SELECT account_id, amount_cents
         FROM ledger_entries
        WHERE transaction_id = $1
        ORDER BY account_id`,
      [request.reversesTransactionId]
    );

    entries = normalizeEntries(
      originalEntries.rows.map((row) => ({
        accountId: row.account_id,
        amountCents: -BigInt(row.amount_cents),
      }))
    );
    currency = originalRow.currency;
    txType = "reversal";
  } else {
    if (!request.entries || !request.currency) {
      throw new ValidationError("Ledger entries and currency are required");
    }
    entries = [...request.entries];
    currency = request.currency;
  }

  const accountIds = entries.map((entry) => entry.accountId);

  // lock_accounts is SECURITY DEFINER and performs
  // SELECT ... ORDER BY id FOR UPDATE on exactly the involved accounts.
  const locked = await client.query<LockedAccountRow>(
    `SELECT id, account_type, currency, balance_cents
       FROM lock_accounts($1::uuid[])`,
    [accountIds]
  );

  if (locked.rowCount !== accountIds.length) {
    const found = new Set(locked.rows.map((row) => row.id));
    const missing = accountIds.find((id) => !found.has(id)) ?? accountIds[0];
    throw new AccountNotFoundError(missing);
  }

  const lockedById = new Map(locked.rows.map((row) => [row.id, row]));

  for (const entry of entries) {
    const account = lockedById.get(entry.accountId);
    if (!account) {
      throw new AccountNotFoundError(entry.accountId);
    }
    if (account.currency !== currency) {
      throw new CurrencyMismatchError();
    }

    const balanceAfter = BigInt(account.balance_cents) + entry.amountCents;
    if (balanceAfter < 0n && account.account_type !== "system_faucet") {
      if (txType === "reversal") {
        throw new ReversalWouldNegativeBalanceError(entry.accountId);
      }
      throw new InsufficientFundsError(entry.accountId);
    }
  }

  const transaction = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO ledger_transactions
       (tx_type, currency, actor_id, reverses_transaction_id)
     VALUES ($1, $2, $3, $4)
     RETURNING id, created_at`,
    [txType, currency, request.actorId, request.reversesTransactionId ?? null]
  );

  const transactionRow = transaction.rows[0];
  if (!transactionRow) {
    throw new LedgerInvariantError("Ledger transaction insert returned no row");
  }

  for (const entry of entries) {
    await client.query(
      `INSERT INTO ledger_entries
         (transaction_id, account_id, currency, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [
        transactionRow.id,
        entry.accountId,
        currency,
        entry.amountCents.toString(),
      ]
    );
  }

  const responseBody: StoredResponseBody = {
    transactionId: transactionRow.id,
    txType,
    currency,
    actorId: request.actorId,
    createdAt: new Date(transactionRow.created_at).toISOString(),
    reversesTransactionId: request.reversesTransactionId ?? null,
    entries: entries.map((entry) => ({
      accountId: entry.accountId,
      amountCents: entry.amountCents.toString(),
    })),
  };

  return { ...responseBody, replayed: false };
}

/**
 * Post a cash transaction from inside an M2 operation. The operation's
 * idempotency placeholder must already exist in the same database transaction.
 * The mapping row is what makes the transaction count as covered at commit.
 */
export async function postCashWithin(
  client: PoolClient,
  input: CashPostInput
): Promise<LedgerResult> {
  const actorId = assertUuid(input.actorId, "actorId");
  const idempotencyKey = assertNonEmptyString(
    input.idempotencyKey,
    "idempotencyKey",
    255
  );
  const currency = assertCurrency(input.currency);
  const entries = normalizeEntries(input.entries);
  const reversesTransactionId =
    input.reversesTransactionId === undefined
      ? null
      : assertUuid(input.reversesTransactionId, "reversesTransactionId");

  if ((input.txType === "reversal") !== (reversesTransactionId !== null)) {
    throw new ValidationError(
      "txType 'reversal' and reversesTransactionId must be supplied together"
    );
  }

  const result = await executeLedgerWithin(client, {
    actorId,
    idempotencyKey,
    requestHash: "",
    txType: input.txType,
    currency,
    entries,
    reversesTransactionId,
  });

  await recordTransactionIdempotency(
    client,
    "cash",
    result.transactionId,
    actorId,
    idempotencyKey
  );

  return result;
}

async function executePost(pool: Pool, request: ExecuteRequest): Promise<LedgerResult> {
  const client = await pool.connect();
  let txType = request.txType;

  try {
    await client.query("BEGIN");

    // The placeholder is inserted in this transaction. A concurrent request
    // with the same key blocks here and then observes the committed result.
    const inserted = await client.query(
      `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (actor_id, idempotency_key) DO NOTHING
       RETURNING actor_id`,
      [request.actorId, request.idempotencyKey, request.requestHash]
    );

    if (inserted.rowCount === 0) {
      const existing = await client.query<IdempotencyRow>(
        `SELECT request_hash, response_body, completed_at
           FROM idempotency_keys
          WHERE actor_id = $1 AND idempotency_key = $2
          FOR UPDATE`,
        [request.actorId, request.idempotencyKey]
      );

      const row = existing.rows[0];
      if (!row) {
        throw new LedgerInvariantError("Idempotency row disappeared while locking it");
      }
      if (row.request_hash !== request.requestHash) {
        throw new IdempotencyConflictError();
      }
      if (row.completed_at === null) {
        throw new IdempotencyInProgressError();
      }

      const body = parseStoredBody(row.response_body);
      await client.query("COMMIT");
      return { ...body, replayed: true };
    }

    await request.beforePost?.(client);
    const result = await executeLedgerWithin(client, request);
    txType = result.txType;

    await recordTransactionIdempotency(
      client,
      "cash",
      result.transactionId,
      request.actorId,
      request.idempotencyKey
    );

    const { replayed: _replayed, ...responseBody } = result;
    await client.query(
      `UPDATE idempotency_keys
          SET response_status = 201,
              response_body = $3::jsonb,
              transaction_id = $4,
              completed_at = now()
        WHERE actor_id = $1 AND idempotency_key = $2`,
      [
        request.actorId,
        request.idempotencyKey,
        JSON.stringify(responseBody),
        result.transactionId,
      ]
    );

    await client.query("COMMIT");
    return { ...responseBody, replayed: false };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection may already be unusable; the original error matters.
    }
    throw translateDatabaseError(error, txType);
  } finally {
    client.release();
  }
}

export async function getAccountBalance(
  pool: Pool,
  accountId: string
): Promise<AccountBalance | null> {
  if (!UUID_PATTERN.test(accountId)) {
    throw new ValidationError("accountId must be a UUID");
  }

  const result = await pool.query<{
    id: string;
    account_type: AccountType;
    currency: Currency;
    balance_cents: string;
  }>(
    `SELECT id, account_type, currency, balance_cents
       FROM accounts
      WHERE id = $1`,
    [accountId]
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  return {
    accountId: row.id,
    accountType: row.account_type,
    currency: row.currency,
    balanceCents: row.balance_cents,
  };
}
