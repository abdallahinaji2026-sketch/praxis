export function parsePlayAmountCents(value: string): string | null;
export function parseWholeShares(value: string): string | null;
export function formatAveragePriceCents(
  principalCents: string,
  quantity: string
): string | null;
export function ticketErrorMessage(error: {
  code?: string;
  message?: string;
  retryAfterMs?: number | null;
} | null | undefined): string;
