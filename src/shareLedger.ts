import type { PoolClient } from "pg";
import {
  AccountNotFoundError,
  LedgerError,
  ValidationError,
  isUuid,
  recordTransactionIdempotency,
} from "./ledger.js";

export type ShareOutcome = "YES" | "NO";
export type ShareTransactionType = "mint" | "transfer" | "burn";

export interface ShareEntryInput {
  accountId: string;
  amountShares: bigint;
}

export interface PostShareInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  txType: ShareTransactionType;
  entries: readonly ShareEntryInput[];
}

export interface ShareEntryResult {
  accountId: string;
  outcome: ShareOutcome;
  amountShares: string;
}

export interface ShareResult {
  transactionId: string;
  txType: ShareTransactionType;
  marketId: string;
  actorId: string;
  createdAt: string;
  entries: ShareEntryResult[];
}

export class InsufficientSharesError extends LedgerError {
  constructor(accountId?: string) {
    super(
      accountId
        ? `Insufficient shares in account ${accountId}`
        : "Insufficient shares for this transaction",
      "insufficient_shares",
      422
    );
  }
}

interface NormalizedShareEntry {
  accountId: string;
  amountShares: bigint;
}

interface LockedShareAccount {
  id: string;
  account_type: "user_position" | "market_issuer";
  market_id: string;
  outcome: ShareOutcome;
  balance_shares: string;
}

const MAX_INT64 = 9_223_372_036_854_775_807n;
const MIN_INT64 = -9_223_372_036_854_775_808n;

function assertUuid(value: unknown, field: string): string {
  if (!isUuid(value)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function normalizeEntries(entries: readonly ShareEntryInput[]): NormalizedShareEntry[] {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new ValidationError("A share transaction requires at least 2 entries");
  }

  const normalized: NormalizedShareEntry[] = [];
  const seen = new Set<string>();
  let sum = 0n;

  for (const entry of entries) {
    const accountId = assertUuid(entry.accountId, "entry.accountId");
    if (typeof entry.amountShares !== "bigint") {
      throw new ValidationError("amountShares must be a bigint");
    }
    if (entry.amountShares === 0n) {
      throw new ValidationError("Share entry amounts must be non-zero");
    }
    if (entry.amountShares > MAX_INT64 || entry.amountShares < MIN_INT64) {
      throw new ValidationError("amountShares is outside the signed 64-bit range");
    }
    if (seen.has(accountId)) {
      throw new ValidationError(
        `Share account ${accountId} appears more than once; each account may be touched once per transaction`
      );
    }
    seen.add(accountId);
    sum += entry.amountShares;
    normalized.push({ accountId, amountShares: entry.amountShares });
  }

  if (sum !== 0n) {
    throw new ValidationError(
      `Share entries must sum to exactly zero (got ${sum.toString()} shares)`
    );
  }

  return normalized.sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0
  );
}

/**
 * Post a balanced share transaction inside an already-open operation. The
 * operation idempotency placeholder must exist; the mapping row is inserted
 * here so the deferred coverage trigger can see it at commit.
 */
export async function postShareWithin(
  client: PoolClient,
  input: PostShareInput
): Promise<ShareResult> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  if (
    input.idempotencyKey.length === 0 ||
    input.idempotencyKey.length > 255
  ) {
    throw new ValidationError("idempotencyKey must be 1..255 characters");
  }

  const entries = normalizeEntries(input.entries);
  const accountIds = entries.map((entry) => entry.accountId);

  const locked = await client.query<LockedShareAccount>(
    `SELECT id, account_type, market_id, outcome, balance_shares
       FROM lock_share_accounts($1::uuid[])`,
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
    if (account.market_id !== marketId) {
      throw new ValidationError("All share accounts must belong to the transaction market");
    }
    const after = BigInt(account.balance_shares) + entry.amountShares;
    if (after < 0n && account.account_type !== "market_issuer") {
      throw new InsufficientSharesError(entry.accountId);
    }
  }

  const transaction = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO share_transactions (tx_type, market_id, actor_id)
     VALUES ($1, $2, $3)
     RETURNING id, created_at`,
    [input.txType, marketId, actorId]
  );

  const row = transaction.rows[0];
  if (!row) {
    throw new LedgerError("Share transaction insert returned no row", "share_invariant_violation", 500);
  }

  for (const entry of entries) {
    const account = lockedById.get(entry.accountId);
    if (!account) {
      throw new AccountNotFoundError(entry.accountId);
    }
    await client.query(
      `INSERT INTO share_entries
         (transaction_id, account_id, market_id, outcome, amount_shares)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        row.id,
        entry.accountId,
        marketId,
        account.outcome,
        entry.amountShares.toString(),
      ]
    );
  }

  await recordTransactionIdempotency(
    client,
    "share",
    row.id,
    actorId,
    input.idempotencyKey
  );

  return {
    transactionId: row.id,
    txType: input.txType,
    marketId,
    actorId,
    createdAt: new Date(row.created_at).toISOString(),
    entries: entries.map((entry) => {
      const account = lockedById.get(entry.accountId);
      if (!account) {
        throw new AccountNotFoundError(entry.accountId);
      }
      return {
        accountId: entry.accountId,
        outcome: account.outcome,
        amountShares: entry.amountShares.toString(),
      };
    }),
  };
}
