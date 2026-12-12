import type { Outcome, Side } from "./market.js";

export type FillKind = "transfer" | "mint";

export interface MatchingOrder {
  id: string;
  sequence: string | number;
  user_id: string;
  side: Side;
  outcome: Outcome;
  price_cents: number;
  remaining_quantity: string;
}

export interface MatchingTaker {
  id: string;
  user_id: string;
  side: Side;
  outcome: Outcome;
  price_cents: number;
  remaining_quantity: string;
}

export interface MakerChoice<T extends MatchingOrder> {
  maker: T;
  kind: FillKind;
  takerPriceCents: number;
}

export function takerPriceForFill(kind: FillKind, makerPriceCents: number): number {
  return kind === "transfer" ? makerPriceCents : 100 - makerPriceCents;
}

export function fillKindFor(
  taker: Pick<MatchingTaker, "side" | "outcome" | "price_cents">,
  maker: MatchingOrder
): FillKind | null {
  if (maker.remaining_quantity === "0") {
    return null;
  }
  if (maker.outcome === taker.outcome) {
    if (taker.side === maker.side) {
      return null;
    }
    if (taker.side === "buy" && maker.price_cents <= taker.price_cents) {
      return "transfer";
    }
    if (taker.side === "sell" && maker.price_cents >= taker.price_cents) {
      return "transfer";
    }
    return null;
  }

  if (taker.side !== "buy" || maker.side !== "buy") {
    return null;
  }
  return 100 - maker.price_cents <= taker.price_cents ? "mint" : null;
}

function better<T extends MatchingOrder>(
  candidate: MakerChoice<T> | null,
  current: MakerChoice<T> | null
): MakerChoice<T> | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  if (candidate.takerPriceCents !== current.takerPriceCents) {
    return candidate.takerPriceCents < current.takerPriceCents
      ? candidate
      : current;
  }
  return BigInt(candidate.maker.sequence) < BigInt(current.maker.sequence)
    ? candidate
    : current;
}

/**
 * The same maker choice the order engine makes: best effective taker price,
 * then the lower resting sequence. This function is pure and is shared by the
 * execution and quote paths.
 */
export function chooseMaker<T extends MatchingOrder>(
  taker: MatchingTaker,
  orders: readonly T[]
): MakerChoice<T> | null {
  let best: MakerChoice<T> | null = null;
  for (const maker of orders) {
    if (maker.user_id === taker.user_id) {
      // Self-trade prevention happens after the price/sequence choice. Keep the
      // candidate in the choice so both paths cancel it and continue.
    }
    const kind = fillKindFor(taker, maker);
    if (kind === null) continue;
    best = better(best, {
      maker,
      kind,
      takerPriceCents: takerPriceForFill(kind, maker.price_cents),
    });
  }
  return best;
}

export function chooseBestMaker<T extends MatchingOrder>(
  taker: MatchingTaker,
  transfer: T | null,
  mint: T | null
): MakerChoice<T> | null {
  const choices: Array<MakerChoice<T>> = [];
  if (transfer !== null) {
    const kind = fillKindFor(taker, transfer);
    if (kind !== null) {
      choices.push({
        maker: transfer,
        kind,
        takerPriceCents: takerPriceForFill(kind, transfer.price_cents),
      });
    }
  }
  if (mint !== null) {
    const kind = fillKindFor(taker, mint);
    if (kind !== null) {
      choices.push({
        maker: mint,
        kind,
        takerPriceCents: takerPriceForFill(kind, mint.price_cents),
      });
    }
  }
  let best: MakerChoice<T> | null = null;
  for (const choice of choices) {
    best = better(best, choice);
  }
  return best;
}
