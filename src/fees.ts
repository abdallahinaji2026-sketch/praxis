/**
 * Pure fee function for M2. Prices and fees are integer cents; the only
 * non-integer operation is the final ceiling, implemented with integer
 * arithmetic so no floating point value enters the money path.
 */
export function takerFeeCents(
  quantity: bigint,
  priceCents: number,
  feeBps: number
): bigint {
  if (!Number.isInteger(priceCents) || priceCents < 1 || priceCents > 99) {
    throw new Error("priceCents must be an integer in 1..99");
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new Error("feeBps must be an integer in 0..10000");
  }
  if (quantity <= 0n) {
    return 0n;
  }

  const scaled =
    BigInt(feeBps) *
    quantity *
    BigInt(priceCents) *
    BigInt(100 - priceCents);

  return (scaled + 999_999n) / 1_000_000n;
}

/**
 * Worst-case taker fee per share, in cents, for an order placed at any price.
 * P*(1-P) is maximized at P=50, where the fee per share is feeBps/400 cents.
 * Ceiling once per share covers the per-fill ceiling even under one-share
 * fills.
 */
export function feeBufferCents(feeBps: number): number {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new Error("feeBps must be an integer in 0..10000");
  }
  return Math.ceil(feeBps / 400);
}
