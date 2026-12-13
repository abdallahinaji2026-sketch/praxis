const MAX_INT64 = 9_223_372_036_854_775_807n;

export function parsePlayAmountCents(value) {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  const cents = whole * 100n + fraction;
  return cents > 0n && cents <= MAX_INT64 ? cents.toString() : null;
}

export function parseWholeShares(value) {
  const normalized = value.trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    return null;
  }
  const quantity = BigInt(normalized);
  return quantity <= MAX_INT64 ? quantity.toString() : null;
}

export function formatAveragePriceCents(principalCents, quantity) {
  const principal = BigInt(principalCents);
  const shares = BigInt(quantity);
  if (shares <= 0n) {
    return null;
  }
  const absolutePrincipal = principal < 0n ? -principal : principal;
  const hundredthsOfCent = (absolutePrincipal * 100n + shares / 2n) / shares;
  const cents = hundredthsOfCent / 100n;
  const fraction = (hundredthsOfCent % 100n).toString().padStart(2, "0");
  return `${cents}.${fraction}¢`;
}

export function ticketErrorMessage(error) {
  if (error?.code === "insufficient_funds") {
    return "There isn't enough available PLAY to place this order.";
  }
  const message =
    error instanceof Error ? error.message : "The request could not be completed.";
  if (error?.retryAfterMs > 0) {
    return `${message} Try again in about ${Math.ceil(error.retryAfterMs / 1_000)} seconds.`;
  }
  return message;
}
