import type { Pool } from "pg";
import type { Outcome, Side } from "./market.js";
import { feeBufferCents, takerFeeCents } from "./fees.js";
import { ValidationError, isUuid } from "./ledger.js";
import { MarketNotFoundError, MarketNotOpenError } from "./marketErrors.js";
import {
  chooseMaker,
  type FillKind,
  type MatchingOrder,
  type MatchingTaker,
} from "./matching.js";

export const QUOTE_VERSION = "m5-quote-v1";

export interface QuoteInput {
  marketId: string;
  actorId: string;
  side: Side;
  outcome: Outcome;
  priceCents: number;
  quantity?: string;
  budgetCents?: string;
}

export interface QuoteFill {
  kind: FillKind;
  priceCents: number;
  quantity: string;
  takerFeeCents: string;
}

export interface QuoteSelfTradeCancellation {
  orderId: string;
  quantity: string;
}

export interface QuoteResult {
  quoteVersion: typeof QUOTE_VERSION;
  marketId: string;
  side: Side;
  outcome: Outcome;
  limitPriceCents: number;
  quantity: string;
  requestedBudgetCents?: string;
  asOf: string;
  bookVersion: string;
  fills: QuoteFill[];
  selfTradeCancellations: QuoteSelfTradeCancellation[];
  totals: {
    filledQuantity: string;
    unfilledQuantity: string;
    takerPrincipalCents: string;
    takerFeeCents: string;
    netCashCents: string;
    requiredAvailableCents: string;
    requiredFreeShares: string;
  };
  resting: {
    wouldRest: boolean;
    quantity: string;
    reservedCents: string;
    reservedShares: string;
  };
}

export interface QuoteOrderRow extends MatchingOrder {
  price_cents: number;
  remaining_quantity: string;
}

export interface QuoteSimulationInput {
  actorId: string;
  side: Side;
  outcome: Outcome;
  priceCents: number;
  quantity: bigint;
  takerFeeBps: number;
  orders: readonly QuoteOrderRow[];
}

export interface QuoteSimulation {
  fills: QuoteFill[];
  selfTradeCancellations: QuoteSelfTradeCancellation[];
  filledQuantity: bigint;
  unfilledQuantity: bigint;
  takerPrincipalCents: bigint;
  takerFeeCents: bigint;
}

/**
 * Pure quote simulation. The execution path calls the same `chooseMaker`,
 * `takerPriceForFill`, and `takerFeeCents` functions, so transfer/mint
 * selection, price priority, sequence ties, self-trade cancellation, partial
 * fills, and per-fill fee rounding cannot drift between quote and execution.
 */
export function simulateQuote(input: QuoteSimulationInput): QuoteSimulation {
  const working: QuoteOrderRow[] = input.orders.map((order) => ({ ...order }));
  const fills: QuoteFill[] = [];
  const selfTradeCancellations: QuoteSelfTradeCancellation[] = [];
  let remaining = input.quantity;
  let takerPrincipalCents = 0n;
  let takerFee = 0n;

  while (remaining > 0n) {
    const taker: MatchingTaker = {
      id: "quote",
      user_id: input.actorId,
      side: input.side,
      outcome: input.outcome,
      price_cents: input.priceCents,
      remaining_quantity: remaining.toString(),
    };
    const choice = chooseMaker(taker, working);
    if (choice === null) {
      break;
    }
    const maker = choice.maker;
    if (maker.user_id === input.actorId) {
      selfTradeCancellations.push({
        orderId: maker.id,
        quantity: maker.remaining_quantity,
      });
      maker.remaining_quantity = "0";
      continue;
    }

    const makerRemaining = BigInt(maker.remaining_quantity);
    const quantity = remaining < makerRemaining ? remaining : makerRemaining;
    if (quantity <= 0n) {
      maker.remaining_quantity = "0";
      continue;
    }

    const fee = takerFeeCents(quantity, choice.takerPriceCents, input.takerFeeBps);
    fills.push({
      kind: choice.kind,
      priceCents: choice.takerPriceCents,
      quantity: quantity.toString(),
      takerFeeCents: fee.toString(),
    });
    takerPrincipalCents +=
      (input.side === "buy" ? -1n : 1n) *
      BigInt(choice.takerPriceCents) *
      quantity;
    takerFee += fee;
    remaining -= quantity;
    maker.remaining_quantity = (makerRemaining - quantity).toString();
  }

  return {
    fills,
    selfTradeCancellations,
    filledQuantity: input.quantity - remaining,
    unfilledQuantity: remaining,
    takerPrincipalCents,
    takerFeeCents: takerFee,
  };
}

interface QuoteMarketRow {
  id: string;
  status: string;
  taker_fee_bps: number;
  visibility: "global" | "local";
  country_code: string | null;
  book_version: string;
  as_of: Date;
}

const MAX_INT64 = 9_223_372_036_854_775_807n;

function assertQuoteInput(input: QuoteInput): {
  quantity: bigint | undefined;
  budgetCents: bigint | undefined;
  priceCents: number;
} {
  if (!isUuid(input.marketId)) {
    throw new ValidationError("marketId must be a UUID");
  }
  if (!isUuid(input.actorId)) {
    throw new ValidationError("actorId must be a UUID");
  }
  if (input.side !== "buy" && input.side !== "sell") {
    throw new ValidationError("side must be buy or sell");
  }
  if (input.outcome !== "YES" && input.outcome !== "NO") {
    throw new ValidationError("outcome must be YES or NO");
  }
  if (
    !Number.isInteger(input.priceCents) ||
    input.priceCents < 1 ||
    input.priceCents > 99
  ) {
    throw new ValidationError("priceCents must be an integer in 1..99");
  }
  if ((input.quantity === undefined) === (input.budgetCents === undefined)) {
    throw new ValidationError("Provide either quantity or budgetCents, but not both");
  }
  let quantity: bigint | undefined;
  if (input.quantity !== undefined) {
    if (
      typeof input.quantity !== "string" ||
      input.quantity.length > 19 ||
      !/^[1-9]\d*$/.test(input.quantity)
    ) {
      throw new ValidationError("quantity must be a positive integer encoded as a string");
    }
    quantity = BigInt(input.quantity);
    if (quantity > MAX_INT64) {
      throw new ValidationError("quantity is outside the signed 64-bit range");
    }
  }
  let budgetCents: bigint | undefined;
  if (input.budgetCents !== undefined) {
    if (
      input.side !== "buy" ||
      typeof input.budgetCents !== "string" ||
      input.budgetCents.length > 19 ||
      !/^[1-9]\d*$/.test(input.budgetCents)
    ) {
      throw new ValidationError(
        "budgetCents must be a positive integer amount in cents for buy quotes"
      );
    }
    budgetCents = BigInt(input.budgetCents);
    if (budgetCents > MAX_INT64) {
      throw new ValidationError("budgetCents is outside the signed 64-bit range");
    }
  }
  return { quantity, budgetCents, priceCents: input.priceCents };
}

/**
 * Read-only quote. Two queries inside one REPEATABLE READ READ ONLY
 * transaction: the market/book-version snapshot and the open order set. It
 * never inserts, updates, deletes, reserves, cancels, or appends a log entry.
 */
export async function quoteOrder(
  pool: Pool,
  input: QuoteInput
): Promise<QuoteResult> {
  const { quantity: requestedQuantity, budgetCents, priceCents } =
    assertQuoteInput(input);
  const client = await pool.connect();
  try {
    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
    );

    const market = await client.query<QuoteMarketRow>(
      `SELECT m.id, m.status, m.taker_fee_bps, m.visibility, m.country_code,
              COALESCE(b.version, 0)::text AS book_version, now() AS as_of
         FROM markets m
         LEFT JOIN market_book_state b ON b.market_id = m.id
        WHERE m.id = $1`,
      [input.marketId]
    );
    const marketRow = market.rows[0];
    if (!marketRow) {
      throw new MarketNotFoundError(input.marketId);
    }
    if (marketRow.status !== "open") {
      throw new MarketNotOpenError(marketRow.status);
    }

    const buffer = feeBufferCents(marketRow.taker_fee_bps);
    const reservationPerShare = BigInt(priceCents + buffer);
    const quantity =
      requestedQuantity ??
      (budgetCents === undefined ? 0n : budgetCents / reservationPerShare);
    if (quantity === 0n) {
      throw new ValidationError(
        "budgetCents must cover at least one whole share including its fee reserve"
      );
    }
    if (quantity > MAX_INT64) {
      throw new ValidationError("quantity is outside the signed 64-bit range");
    }
    if (
      input.side === "buy" &&
      quantity * reservationPerShare > MAX_INT64
    ) {
      throw new ValidationError(
        "required available balance is outside the signed 64-bit range"
      );
    }

    const orders = await client.query<QuoteOrderRow>(
      `SELECT id, sequence::text AS sequence, user_id, side, outcome,
              price_cents, remaining_quantity::text AS remaining_quantity
         FROM orders
        WHERE market_id = $1
          AND status IN ('open', 'partially_filled')
        ORDER BY sequence`,
      [input.marketId]
    );

    const simulation = simulateQuote({
      actorId: input.actorId,
      side: input.side,
      outcome: input.outcome,
      priceCents,
      quantity,
      takerFeeBps: marketRow.taker_fee_bps,
      orders: orders.rows,
    });

    await client.query("COMMIT");

    const requiredAvailableCents =
      input.side === "buy" ? quantity * reservationPerShare : 0n;
    const requiredFreeShares = input.side === "sell" ? quantity : 0n;
    const restingQuantity = simulation.unfilledQuantity;
    const reservedCents =
      input.side === "buy" ? restingQuantity * reservationPerShare : 0n;
    const reservedShares = input.side === "sell" ? restingQuantity : 0n;

    return {
      quoteVersion: QUOTE_VERSION,
      marketId: marketRow.id,
      side: input.side,
      outcome: input.outcome,
      limitPriceCents: priceCents,
      quantity: quantity.toString(),
      ...(budgetCents === undefined
        ? {}
        : { requestedBudgetCents: budgetCents.toString() }),
      asOf: marketRow.as_of.toISOString(),
      bookVersion: marketRow.book_version,
      fills: simulation.fills,
      selfTradeCancellations: simulation.selfTradeCancellations,
      totals: {
        filledQuantity: simulation.filledQuantity.toString(),
        unfilledQuantity: restingQuantity.toString(),
        takerPrincipalCents: simulation.takerPrincipalCents.toString(),
        takerFeeCents: simulation.takerFeeCents.toString(),
        netCashCents: (
          simulation.takerPrincipalCents - simulation.takerFeeCents
        ).toString(),
        requiredAvailableCents: requiredAvailableCents.toString(),
        requiredFreeShares: requiredFreeShares.toString(),
      },
      resting: {
        wouldRest: restingQuantity > 0n,
        quantity: restingQuantity.toString(),
        reservedCents: reservedCents.toString(),
        reservedShares: reservedShares.toString(),
      },
    };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Keep the original failure.
    }
    throw error;
  } finally {
    client.release();
  }
}
