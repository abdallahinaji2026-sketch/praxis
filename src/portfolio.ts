import type { Pool } from "pg";
import type { MarketStatus, Outcome, Side } from "./market.js";
import { getMarketDetail } from "./readModel.js";

export interface ExactCents {
  numerator: string;
  denominator: string;
}

export interface PortfolioPosition {
  marketId: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  outcome: Outcome;
  shares: string;
  costBasisCents: ExactCents;
  realizedPnlCents: ExactCents;
  unrealizedPnlCents: ExactCents | null;
  markPriceBps: number | null;
  estimatedExitFeeCents: string | null;
  feesPaidCents: string;
}

interface Fill {
  marketId: string;
  outcome: Outcome;
  side: Side;
  priceCents: number;
  quantity: string;
  cashCents: string;
  feeCents: string;
}

export interface PortfolioMarketInfo {
  marketId: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  takerFeeBps: number;
  markYesPriceBps: number | null;
  settlementPriceCents: number | null;
}

interface Fraction {
  numerator: bigint;
  denominator: bigint;
}

function gcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a === 0n ? 1n : a;
}

function fraction(numerator: bigint, denominator = 1n): Fraction {
  if (denominator === 0n) {
    throw new Error("Portfolio calculation produced a zero denominator");
  }
  const sign = denominator < 0n ? -1n : 1n;
  const divisor = gcd(numerator, denominator);
  return {
    numerator: (numerator / divisor) * sign,
    denominator: (denominator / divisor) * sign,
  };
}

function add(left: Fraction, right: Fraction): Fraction {
  return fraction(
    left.numerator * right.denominator +
      right.numerator * left.denominator,
    left.denominator * right.denominator
  );
}

function subtract(left: Fraction, right: Fraction): Fraction {
  return fraction(
    left.numerator * right.denominator -
      right.numerator * left.denominator,
    left.denominator * right.denominator
  );
}

function multiplyInteger(value: Fraction, multiplier: bigint): Fraction {
  return fraction(value.numerator * multiplier, value.denominator);
}

function exactCents(value: Fraction): ExactCents {
  return {
    numerator: value.numerator.toString(),
    denominator: value.denominator.toString(),
  };
}

function markForOutcome(
  info: PortfolioMarketInfo,
  outcome: Outcome
): number | null {
  if (info.markYesPriceBps === null) {
    return null;
  }
  return outcome === "YES" ? info.markYesPriceBps : 10_000 - info.markYesPriceBps;
}

function estimatedTakerFeeCents(
  quantity: bigint,
  priceBps: number,
  feeBps: number
): bigint {
  if (
    !Number.isInteger(priceBps) ||
    priceBps < 0 ||
    priceBps > 10_000 ||
    !Number.isInteger(feeBps) ||
    feeBps < 0 ||
    feeBps > 10_000
  ) {
    throw new Error("Portfolio price or fee is outside its valid range");
  }
  if (quantity <= 0n || feeBps === 0 || priceBps === 0 || priceBps === 10_000) {
    return 0n;
  }
  const numerator =
    BigInt(feeBps) *
    quantity *
    BigInt(priceBps) *
    BigInt(10_000 - priceBps);
  const denominator = 10_000_000_000n;
  return (numerator + denominator - 1n) / denominator;
}

export function calculatePortfolioPositions(
  fills: readonly Fill[],
  marketInfoById: ReadonlyMap<string, PortfolioMarketInfo>
): PortfolioPosition[] {
  const grouped = new Map<string, Fill[]>();
  for (const fill of fills) {
    const key = `${fill.marketId}:${fill.outcome}`;
    const group = grouped.get(key) ?? [];
    group.push(fill);
    grouped.set(key, group);
  }

  const positions: PortfolioPosition[] = [];
  for (const group of grouped.values()) {
    const first = group[0]!;
    const info = marketInfoById.get(first.marketId);
    if (!info) {
      throw new Error("Portfolio market information is missing");
    }

    let shares = 0n;
    let averageCostPerShare = fraction(0n);
    let realizedPnl = fraction(0n);
    let feesPaid = 0n;

    for (const fill of group) {
      const quantity = BigInt(fill.quantity);
      const cash = BigInt(fill.cashCents);
      const fee = BigInt(fill.feeCents);
      const principal = BigInt(fill.priceCents) * quantity;
      if (
        quantity <= 0n ||
        fee < 0n ||
        (fill.side === "buy" && cash !== -principal) ||
        (fill.side === "sell" && cash !== principal)
      ) {
        throw new Error("Portfolio trade data is inconsistent");
      }
      feesPaid += fee;

      if (fill.side === "buy") {
        const totalBasis = add(
          multiplyInteger(averageCostPerShare, shares),
          fraction(principal + fee)
        );
        shares += quantity;
        averageCostPerShare = fraction(
          totalBasis.numerator,
          totalBasis.denominator * shares
        );
      } else {
        if (quantity > shares) {
          throw new Error("Portfolio sale exceeds the recorded position");
        }
        realizedPnl = add(
          realizedPnl,
          subtract(
            fraction(principal - fee),
            multiplyInteger(averageCostPerShare, quantity)
          )
        );
        shares -= quantity;
        if (shares === 0n) {
          averageCostPerShare = fraction(0n);
        }
      }
    }

    const settled = info.status === "resolved" || info.status === "voided";
    if (settled) {
      if (info.settlementPriceCents === null) {
        throw new Error("A settled portfolio market has no settlement price");
      }
      const outcomePrice =
        first.outcome === "YES"
          ? info.settlementPriceCents
          : 100 - info.settlementPriceCents;
      realizedPnl = add(
        realizedPnl,
        subtract(
          fraction(BigInt(outcomePrice) * shares),
          multiplyInteger(averageCostPerShare, shares)
        )
      );
      shares = 0n;
      averageCostPerShare = fraction(0n);
    }

    const costBasis = multiplyInteger(averageCostPerShare, shares);
    const markPriceBps = markForOutcome(info, first.outcome);
    let estimatedExitFee: bigint | null = null;
    let unrealizedPnl: Fraction | null;
    if (shares === 0n) {
      estimatedExitFee = 0n;
      unrealizedPnl = fraction(0n);
    } else if (markPriceBps === null) {
      unrealizedPnl = null;
    } else {
      estimatedExitFee = estimatedTakerFeeCents(
        shares,
        markPriceBps,
        info.takerFeeBps
      );
      unrealizedPnl = subtract(
        subtract(
          fraction(BigInt(markPriceBps) * shares, 100n),
          costBasis
        ),
        fraction(estimatedExitFee)
      );
    }

    positions.push({
      marketId: info.marketId,
      symbol: info.symbol,
      question: info.question,
      status: info.status,
      outcome: first.outcome,
      shares: shares.toString(),
      costBasisCents: exactCents(costBasis),
      realizedPnlCents: exactCents(realizedPnl),
      unrealizedPnlCents:
        unrealizedPnl === null ? null : exactCents(unrealizedPnl),
      markPriceBps,
      estimatedExitFeeCents: estimatedExitFee?.toString() ?? null,
      feesPaidCents: feesPaid.toString(),
    });
  }

  return positions.sort(
    (left, right) =>
      left.symbol.localeCompare(right.symbol) ||
      left.outcome.localeCompare(right.outcome)
  );
}

export async function getUserPortfolioPositions(
  db: Pool,
  userId: string,
  visibleMarketIds: readonly string[]
): Promise<{ positions: PortfolioPosition[] }> {
  if (visibleMarketIds.length === 0) {
    return { positions: [] };
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await client.query<Fill>(
      `SELECT m.id AS "marketId", tl.outcome, tl.side, tl.price_cents AS "priceCents",
              tl.quantity::text AS quantity, tl.cash_cents::text AS "cashCents",
              tl.fee_cents::text AS "feeCents"
         FROM orders o
         JOIN trade_legs tl ON tl.order_id = o.id
         JOIN trades t ON t.id = tl.trade_id
         JOIN orders taker_order ON taker_order.id = t.taker_order_id
         JOIN orders maker_order ON maker_order.id = t.maker_order_id
         JOIN markets m ON m.id = t.market_id
        WHERE o.user_id = $1
          AND m.id = ANY($2::uuid[])
        ORDER BY m.id, tl.outcome, t.created_at,
                 taker_order.sequence, maker_order.sequence, t.id, tl.order_id`,
      [userId, visibleMarketIds]
    );

    const marketIds = [...new Set(result.rows.map((row) => row.marketId))];
    const marketInfoById = new Map<string, PortfolioMarketInfo>();
    for (const marketId of marketIds) {
      const [detail, settlement] = await Promise.all([
        getMarketDetail(client, marketId),
        client.query<{ settlement_price_cents: number }>(
          `SELECT settlement_price_cents
             FROM settlements
            WHERE market_id = $1`,
          [marketId]
        ),
      ]);
      marketInfoById.set(marketId, {
        marketId,
        symbol: detail.symbol,
        question: detail.question,
        status: detail.status,
        takerFeeBps: detail.takerFeeBps,
        markYesPriceBps: detail.pricing.impliedProbabilityBps,
        settlementPriceCents:
          settlement.rows[0]?.settlement_price_cents ?? null,
      });
    }

    const positions = calculatePortfolioPositions(result.rows, marketInfoById);
    const currentShares = await client.query<{
      market_id: string;
      outcome: Outcome;
      balance_shares: string;
    }>(
      `SELECT market_id, outcome, balance_shares::text AS balance_shares
         FROM share_accounts
        WHERE user_id = $1
          AND account_type = 'user_position'
          AND market_id = ANY($2::uuid[])
          AND balance_shares <> 0`,
      [userId, marketIds]
    );
    const calculatedShares = new Map(
      positions.map((position) => [
        `${position.marketId}:${position.outcome}`,
        position.shares,
      ])
    );
    const actualShares = new Map(
      currentShares.rows.map((row) => [
        `${row.market_id}:${row.outcome}`,
        row.balance_shares,
      ])
    );
    for (const position of positions) {
      const info = marketInfoById.get(position.marketId);
      if (
        info &&
        info.status !== "resolved" &&
        info.status !== "voided" &&
        (actualShares.get(`${position.marketId}:${position.outcome}`) ?? "0") !==
          position.shares
      ) {
        throw new Error("Portfolio fills do not reconcile with current shares");
      }
    }
    for (const row of currentShares.rows) {
      const info = marketInfoById.get(row.market_id);
      if (
        info &&
        info.status !== "resolved" &&
        info.status !== "voided" &&
        (calculatedShares.get(`${row.market_id}:${row.outcome}`) ?? "0") !==
          row.balance_shares
      ) {
        throw new Error("Portfolio fills do not reconcile with current shares");
      }
    }

    await client.query("COMMIT");
    return { positions };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
