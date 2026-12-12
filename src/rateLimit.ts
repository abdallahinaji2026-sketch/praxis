import { LedgerError } from "./ledger.js";

export class RateLimitError extends LedgerError {
  constructor(public readonly retryAfterSeconds = 60) {
    super("Too many attempts. Try again later.", "rate_limited", 429);
  }
}

/**
 * A small fixed-window limiter for a single server process. Production should
 * replace this with a shared store (for example Redis) when more than one API
 * instance is running.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number
  ) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("rate limit must be a positive integer");
    }
    if (!Number.isInteger(windowMs) || windowMs < 1) {
      throw new Error("rate window must be a positive integer");
    }
  }

  consume(key: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    if (bucket === undefined || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      this.prune(now);
      return true;
    }
    if (bucket.count >= this.limit) {
      return false;
    }
    bucket.count += 1;
    return true;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  private prune(now: number): void {
    if (this.buckets.size < 10_000) {
      return;
    }
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(key);
      }
    }
  }
}
