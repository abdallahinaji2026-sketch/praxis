import { pathToFileURL } from "node:url";
import path from "node:path";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
} from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  AccountNotFoundError,
  LedgerError,
  ValidationError,
  getAccountBalance,
  isUuid,
  postLedgerTransaction,
  reverseLedgerTransaction,
  type Currency,
  type LedgerTransactionType,
  type PostLedgerInput,
} from "./ledger.js";
import {
  cancelOrder,
  closeMarket,
  getOrderBook,
  getPositions,
  getTradesPage,
  placeOrder,
  type MarketSpecInput,
  type MarketStatus,
  type MarketVisibility,
  type Outcome,
  type ProductType,
  type Resolution,
  type Side,
} from "./market.js";
import {
  createDraftMarket,
  createOpenMarket,
  decideDispute,
  emergencyVoid,
  finalizeResolution,
  getMarketLifecycle,
  getPublicLogPage,
  openDispute,
  openMarket,
  proposeResolution,
  startTickLoop,
  updateMarketSpec,
  verifyPublicLog,
} from "./lifecycle.js";
import { reconcile } from "./reconcile.js";
import { createPool } from "./db.js";
import { loadAuthConfig, loadConfig, loadReadLimitConfig, type AuthConfig, type ReadLimitConfig } from "./config.js";
import {
  assertDevSessionUserAllowed,
  authenticateRequest,
  getProfile,
  issueSession,
  locationFromHeaders,
  login,
  revokeAllSessions,
  revokeSession,
  rotateSession,
  signup,
  updateKyc,
  updateSelfProfile,
  type AuthSession,
} from "./auth.js";
import { FixedWindowRateLimiter, RateLimitError } from "./rateLimit.js";
import {
  PermissionDeniedError,
  assertCanDeposit,
  evaluatePermissions,
  type PermissionDecision,
} from "./permissions.js";
import {
  LIST_STATUSES,
  MARKET_SORTS,
  getMarketDetail,
  listMarkets,
  type MarketSort,
} from "./readModel.js";
import { getMarketHistory, type HistoryBucket } from "./history.js";
import { quoteOrder } from "./quote.js";
import { MarketNotFoundError } from "./marketErrors.js";
import {
  listCategories,
  listTags,
  normalizeSlug,
  parseAssignmentInput,
  parseListCsv,
} from "./catalogue.js";
import {
  ADMIN_ROLE_MATRIX,
  getAdminDisputes,
  getAdminMarkets,
  getMarketAudit,
  getResolutionQueue,
  getSanctions,
  getUserRestrictions,
  requireAdminRole,
  type AdminMarketSort,
} from "./adminReads.js";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";

const transactionTypes = new Set<LedgerTransactionType>([
  "faucet_grant",
  "order_reserve",
  "order_release",
  "trade_cash",
  "fee_charge",
  "market_settlement",
  "market_void_refund",
  "reversal",
]);

const marketScopes = new Set(["all", "global", "local"]);
const statusSet = new Set<string>(LIST_STATUSES);
const sortSet = new Set<string>(MARKET_SORTS);
const adminSortSet = new Set<string>(["recent", "closing_soon", "symbol"]);
const historyBucketSet = new Set<string>(["1m", "5m", "15m", "1h", "6h", "1d"]);
const productTypeSet = new Set<string>([
  "event_contract",
  "sports_contract",
  "financial_contract",
]);

export interface ServerOptions {
  pool: Pool;
  logger?: boolean;
  /**
   * Tests and local demos may override auth settings. The standalone server
   * uses the environment-backed defaults from `loadAuthConfig`.
   */
  auth?: Partial<AuthConfig>;
  /** Tests may tighten the M5 read limiters. Defaults come from the env. */
  limits?: Partial<ReadLimitConfig>;
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function parseCents(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
    throw new ValidationError(`${field} must be an integer number of cents encoded as a string`);
  }
  return BigInt(value);
}

function idempotencyKeyFrom(headers: Record<string, unknown>): string {
  const value = headers["idempotency-key"];
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("The Idempotency-Key header is required");
  }
  return value;
}

function queryString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a single query value`);
  }
  return value;
}

function csvFrom(value: unknown, field: string): string[] {
  const raw = queryString(value, field);
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function statusesFrom(value: unknown): MarketStatus[] | undefined {
  const entries = csvFrom(value, "status");
  if (entries.length === 0) {
    return undefined;
  }
  const statuses = new Set<MarketStatus>();
  for (const entry of entries) {
    if (entry === "draft") {
      throw new ValidationError("draft markets are never visible");
    }
    if (!statusSet.has(entry)) {
      throw new ValidationError(
        "status must contain only open, closed, proposed, resolved, or voided"
      );
    }
    statuses.add(entry as MarketStatus);
  }
  return [...statuses].sort() as MarketStatus[];
}

function adminStatusesFrom(value: unknown): MarketStatus[] | undefined {
  const entries = csvFrom(value, "status");
  if (entries.length === 0) {
    return undefined;
  }
  const statuses = new Set<MarketStatus>();
  for (const entry of entries) {
    if (entry !== "draft" && !statusSet.has(entry)) {
      throw new ValidationError(
        "status must contain only draft, open, closed, proposed, resolved, or voided"
      );
    }
    statuses.add(entry as MarketStatus);
  }
  return [...statuses].sort() as MarketStatus[];
}

function sortFrom(value: unknown): MarketSort | undefined {
  const sort = queryString(value, "sort");
  if (sort === undefined) {
    return undefined;
  }
  if (!sortSet.has(sort)) {
    throw new ValidationError(
      "sort must be recent, closing_soon, volume_24h, or symbol"
    );
  }
  return sort as MarketSort;
}

function adminSortFrom(value: unknown): AdminMarketSort {
  const sort = queryString(value, "sort") ?? "recent";
  if (!adminSortSet.has(sort)) {
    throw new ValidationError("sort must be recent, closing_soon, or symbol");
  }
  return sort as AdminMarketSort;
}

function productTypeFilterFrom(value: unknown): ProductType | undefined {
  const productType = queryString(value, "productType");
  if (productType === undefined) {
    return undefined;
  }
  if (!productTypeSet.has(productType)) {
    throw new ValidationError(
      "productType must be event_contract, sports_contract, or financial_contract"
    );
  }
  return productType as ProductType;
}

function visibilityFromQuery(
  value: unknown
): "global" | "local" | undefined {
  const visibility = queryString(value, "visibility");
  if (visibility === undefined) {
    return undefined;
  }
  if (visibility !== "global" && visibility !== "local") {
    throw new ValidationError("visibility must be global or local");
  }
  return visibility;
}

function tagModeFrom(value: unknown): "any" | "all" | undefined {
  const tagMode = queryString(value, "tagMode");
  if (tagMode === undefined) {
    return undefined;
  }
  if (tagMode !== "any" && tagMode !== "all") {
    throw new ValidationError("tagMode must be any or all");
  }
  return tagMode;
}

function historyBucketFrom(value: unknown): HistoryBucket | undefined {
  const bucket = queryString(value, "bucket");
  if (bucket === undefined) {
    return undefined;
  }
  if (!historyBucketSet.has(bucket)) {
    throw new ValidationError("bucket must be one of 1m, 5m, 15m, 1h, 6h, or 1d");
  }
  return bucket as HistoryBucket;
}

function cursorFrom(value: unknown): string | undefined {
  return queryString(value, "cursor");
}

function transactionTypeFrom(value: unknown): LedgerTransactionType {
  if (typeof value !== "string" || !transactionTypes.has(value as LedgerTransactionType)) {
    throw new ValidationError("txType is not a valid ledger transaction type");
  }
  return value as LedgerTransactionType;
}

function parsePositiveInteger(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw new ValidationError(`${field} must be a positive integer encoded as a string`);
  }
  return BigInt(value);
}

function parsePriceCents(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 99) {
    throw new ValidationError("priceCents must be an integer in 1..99");
  }
  return value;
}

function sideFrom(value: unknown): Side {
  if (value !== "buy" && value !== "sell") {
    throw new ValidationError("side must be buy or sell");
  }
  return value;
}

function outcomeFrom(value: unknown): Outcome {
  if (value !== "YES" && value !== "NO") {
    throw new ValidationError("outcome must be YES or NO");
  }
  return value;
}

function resolutionFrom(value: unknown): Resolution {
  if (value !== "YES" && value !== "NO" && value !== "VOID") {
    throw new ValidationError("resolution must be YES, NO, or VOID");
  }
  return value;
}

function productTypeFrom(value: unknown): ProductType {
  if (
    value !== "event_contract" &&
    value !== "sports_contract" &&
    value !== "financial_contract"
  ) {
    throw new ValidationError(
      "productType must be event_contract, sports_contract, or financial_contract"
    );
  }
  return value;
}

function visibilityFrom(value: unknown): MarketVisibility {
  if (value !== "global" && value !== "local") {
    throw new ValidationError("visibility must be global or local");
  }
  return value;
}

function positiveNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ValidationError(`${field} must be a positive number`);
  }
  return value;
}

function specFromBody(value: unknown): MarketSpecInput {
  const body = bodyObject(value);
  const cancellationRule = body.cancellationRule;
  if (
    cancellationRule !== "void_at_price" &&
    cancellationRule !== "last_trade_before_close"
  ) {
    throw new ValidationError(
      "spec.cancellationRule must be void_at_price or last_trade_before_close"
    );
  }

  return {
    productType:
      body.productType === undefined
        ? "event_contract"
        : productTypeFrom(body.productType),
    question: requiredString(body.question, "spec.question"),
    primarySourceName: requiredString(
      body.primarySourceName,
      "spec.primarySourceName"
    ),
    primarySourceUrl: requiredString(body.primarySourceUrl, "spec.primarySourceUrl"),
    fallbackSourceName: requiredString(
      body.fallbackSourceName,
      "spec.fallbackSourceName"
    ),
    fallbackSourceUrl: requiredString(
      body.fallbackSourceUrl,
      "spec.fallbackSourceUrl"
    ),
    resolutionTimezone: requiredString(
      body.resolutionTimezone,
      "spec.resolutionTimezone"
    ),
    closeTime: requiredString(body.closeTime, "spec.closeTime"),
    tieBreakRule: requiredString(body.tieBreakRule, "spec.tieBreakRule"),
    postponementRule: requiredString(
      body.postponementRule,
      "spec.postponementRule"
    ),
    cancellationRule,
    cancellationVoidPriceCents:
      cancellationRule === "void_at_price"
        ? parsePriceCents(body.cancellationVoidPriceCents)
        : undefined,
    lastTradeFallbackPriceCents:
      body.lastTradeFallbackPriceCents === undefined
        ? undefined
        : parsePriceCents(body.lastTradeFallbackPriceCents),
    maxResolutionTime: requiredString(
      body.maxResolutionTime,
      "spec.maxResolutionTime"
    ),
    disputeWindowMinutes: positiveNumber(
      body.disputeWindowMinutes,
      "spec.disputeWindowMinutes"
    ),
    disputeDecisionDeadlineMinutes:
      body.disputeDecisionDeadlineMinutes === undefined
        ? undefined
        : positiveNumber(
            body.disputeDecisionDeadlineMinutes,
            "spec.disputeDecisionDeadlineMinutes"
          ),
  };
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const { pool } = options;
  const auth: AuthConfig = {
    ...loadAuthConfig(),
    ...options.auth,
  };
  const app = Fastify({ logger: options.logger ?? false });
  const loginIpLimiter = new FixedWindowRateLimiter(
    auth.loginRateLimitPerMinute,
    60_000
  );
  const loginHandleLimiter = new FixedWindowRateLimiter(
    auth.loginRateLimitPerMinute,
    60_000
  );
  const signupIpLimiter = new FixedWindowRateLimiter(
    auth.signupRateLimitPerHour,
    3_600_000
  );
  const faucetActorLimiter = new FixedWindowRateLimiter(
    auth.faucetRateLimitPerMinute,
    60_000
  );
  const faucetIpLimiter = new FixedWindowRateLimiter(
    auth.faucetRateLimitPerMinute,
    60_000
  );
  const limits: ReadLimitConfig = {
    ...loadReadLimitConfig(),
    ...options.limits,
  };
  const readIpLimiter = new FixedWindowRateLimiter(
    limits.readRateLimitPerMinute,
    60_000
  );
  const quoteActorLimiter = new FixedWindowRateLimiter(
    limits.quoteRateLimitPerMinute,
    60_000
  );
  const adminActorLimiter = new FixedWindowRateLimiter(
    limits.adminReadRateLimitPerMinute,
    60_000
  );

  function consumeRead(request: FastifyRequest): void {
    if (!readIpLimiter.consume(request.ip)) {
      throw new RateLimitError();
    }
  }

  function consumeActor(
    limiter: FixedWindowRateLimiter,
    actor: AuthSession
  ): void {
    if (!limiter.consume(actor.userId)) {
      throw new RateLimitError();
    }
  }

  async function requireActor(
    request: FastifyRequest
  ): Promise<AuthSession> {
    return authenticateRequest(pool, request.headers.authorization);
  }

  /**
   * Location is taken only from headers named in server configuration. The
   * client can never supply these through a request body or query string.
   */
  function locationFor(request: FastifyRequest): {
    country: string | null;
    region: string | null;
  } {
    return locationFromHeaders(
      auth.trustedCountryHeader === null
        ? undefined
        : request.headers[auth.trustedCountryHeader],
      auth.trustedCountryHeader,
      auth.trustedRegionHeader === null
        ? undefined
        : request.headers[auth.trustedRegionHeader],
      auth.trustedRegionHeader
    );
  }

  function requireSystem(actor: AuthSession): void {
    if (actor.userId !== SYSTEM_USER_ID) {
      throw new PermissionDeniedError(
        "This endpoint is restricted to the system actor"
      );
    }
  }

  async function requireMarketView(
    actor: AuthSession,
    request: FastifyRequest,
    marketId: string
  ): Promise<PermissionDecision> {
    const location = locationFor(request);
    const decision = await evaluatePermissions(pool, {
      userId: actor.userId,
      marketId,
      locationCountry: location.country,
      locationRegion: location.region,
    });
    if (!decision.can_view_market) {
      throw new PermissionDeniedError(
        decision.restriction_reason ?? "This market is not visible to your account"
      );
    }
    return decision;
  }

  async function requirePublicMarketView(
    request: FastifyRequest,
    marketId: string
  ): Promise<void> {
    if (!isUuid(marketId)) {
      throw new ValidationError("marketId must be a UUID");
    }
    const market = await pool.query<{ visibility: MarketVisibility }>(
      "SELECT visibility FROM markets WHERE id = $1",
      [marketId]
    );
    if (market.rows[0]?.visibility !== "local") {
      return;
    }
    const actor = await requireActor(request);
    await requireMarketView(actor, request, marketId);
  }

  app.get("/health", async () => ({ status: "ok", currency: "PLAY" }));

  // -------------------------------------------------------------------------
  // Authentication and self-service identity
  // -------------------------------------------------------------------------

  /**
   * First-party signup. New accounts are unverified by default: a session is
   * not trading permission. The caller receives an opaque bearer token once.
   */
  app.post("/v1/auth/signup", async (request, reply) => {
    if (!signupIpLimiter.consume(request.ip)) {
      throw new RateLimitError();
    }
    const body = bodyObject(request.body);
    const result = await signup(pool, {
      handle: requiredString(body.handle, "handle"),
      password: body.password as string,
      residencyCountry:
        body.residencyCountry === undefined
          ? undefined
          : requiredString(body.residencyCountry, "residencyCountry"),
      residencyRegion:
        body.residencyRegion === undefined
          ? undefined
          : body.residencyRegion === null
            ? null
            : requiredString(body.residencyRegion, "residencyRegion"),
      dateOfBirth:
        body.dateOfBirth === undefined
          ? undefined
          : body.dateOfBirth === null
            ? null
            : requiredString(body.dateOfBirth, "dateOfBirth"),
      ttlSeconds: auth.sessionTtlSeconds,
      passwordMinLength: auth.passwordMinLength,
      playGrantCents: auth.signupPlayGrantCents,
      userAgent: request.headers["user-agent"] ?? null,
      ip: request.ip,
    });

    return reply.status(201).send({
      token: result.session.token,
      tokenType: "Bearer",
      sessionId: result.session.sessionId,
      userId: result.user.id,
      handle: result.user.handle,
      issuedAt: result.session.issuedAt.toISOString(),
      expiresAt: result.session.expiresAt.toISOString(),
      profile: result.profile,
      playGrant: {
        amountCents: result.playGrant.amountCents,
        currency: "PLAY",
        transactionId: result.playGrant.transactionId,
        replayed: result.playGrant.replayed,
      },
    });
  });

  /**
   * Login. Unknown handles, wrong passwords, and locked accounts return the
   * same 401 invalid_credentials response. Only the rate limiter (429) is
   * distinguishable before the account lookup.
   */
  app.post("/v1/auth/login", async (request) => {
    if (!loginIpLimiter.consume(request.ip)) {
      throw new RateLimitError();
    }
    const body = bodyObject(request.body);
    const handleKey =
      typeof body.handle === "string" ? body.handle.trim().toLowerCase() : "";
    if (!loginHandleLimiter.consume(`handle:${handleKey}`)) {
      throw new RateLimitError();
    }

    const result = await login(pool, {
      handle: requiredString(body.handle, "handle"),
      password: body.password as string,
      ttlSeconds: auth.sessionTtlSeconds,
      maxFailures: auth.loginMaxFailures,
      lockoutSeconds: auth.lockoutSeconds,
      userAgent: request.headers["user-agent"] ?? null,
      ip: request.ip,
    });

    return {
      token: result.session.token,
      tokenType: "Bearer",
      sessionId: result.session.sessionId,
      userId: result.user.id,
      handle: result.user.handle,
      issuedAt: result.session.issuedAt.toISOString(),
      expiresAt: result.session.expiresAt.toISOString(),
      profile: result.profile,
    };
  });

  /**
   * Rotate the presented session: the old token is revoked and a new one is
   * issued in one transaction. The old token stops working after commit.
   */
  app.post("/v1/auth/rotate", async (request) => {
    const issued = await rotateSession(pool, {
      authorization: request.headers.authorization,
      ttlSeconds: auth.sessionTtlSeconds,
      userAgent: request.headers["user-agent"] ?? null,
      ip: request.ip,
    });
    return {
      token: issued.token,
      tokenType: "Bearer",
      sessionId: issued.sessionId,
      userId: issued.userId,
      rotatedFrom: issued.rotatedFrom,
      issuedAt: issued.issuedAt.toISOString(),
      expiresAt: issued.expiresAt.toISOString(),
    };
  });

  app.post("/v1/auth/dev-session", async (request, reply) => {
    if (!auth.developmentIssuer) {
      throw new LedgerError(
        "The development session issuer is disabled",
        "auth_issuer_disabled",
        403
      );
    }
    const body = bodyObject(request.body);
    const userId = requiredString(body.userId, "userId");
    // A credential bypass must never mint the system actor or an admin session.
    await assertDevSessionUserAllowed(pool, userId);
    const issued = await issueSession(pool, {
      userId,
      ttlSeconds: auth.sessionTtlSeconds,
      userAgent: request.headers["user-agent"] ?? null,
      ip: request.ip,
    });
    return reply.status(201).send({
      token: issued.token,
      tokenType: "Bearer",
      sessionId: issued.sessionId,
      userId: issued.userId,
      issuedAt: issued.issuedAt.toISOString(),
      expiresAt: issued.expiresAt.toISOString(),
    });
  });

  app.post("/v1/auth/revoke", async (request) => {
    const actor = await requireActor(request);
    await revokeSession(pool, actor.sessionId);
    return { revoked: true };
  });

  app.post("/v1/auth/revoke-all", async (request) => {
    const actor = await requireActor(request);
    const revoked = await revokeAllSessions(pool, actor.userId);
    return { revoked };
  });

  app.get("/v1/me", async (request) => {
    const actor = await requireActor(request);
    const user = await pool.query<{
      id: string;
      handle: string;
      is_bot: boolean;
      created_at: Date;
    }>("SELECT id, handle, is_bot, created_at FROM users WHERE id = $1", [
      actor.userId,
    ]);
    const row = user.rows[0];
    const profile = await getProfile(pool, actor.userId);
    const location = locationFor(request);
    const permissions = await evaluatePermissions(pool, {
      userId: actor.userId,
      locationCountry: location.country,
      locationRegion: location.region,
    });
    return {
      user: row
        ? {
            id: row.id,
            handle: row.handle,
            isBot: row.is_bot,
            createdAt: row.created_at.toISOString(),
          }
        : { id: actor.userId },
      profile,
      permissions,
      session: {
        id: actor.sessionId,
        expiresAt: actor.expiresAt.toISOString(),
      },
    };
  });

  app.get("/v1/me/profile", async (request) => {
    const actor = await requireActor(request);
    return getProfile(pool, actor.userId);
  });

  app.patch("/v1/me/profile", async (request) => {
    const actor = await requireActor(request);
    const body = bodyObject(request.body);
    return updateSelfProfile(pool, actor.userId, {
      residencyCountry:
        body.residencyCountry === undefined
          ? undefined
          : requiredString(body.residencyCountry, "residencyCountry"),
      residencyRegion:
        body.residencyRegion === undefined
          ? undefined
          : body.residencyRegion === null
            ? null
            : requiredString(body.residencyRegion, "residencyRegion"),
      dateOfBirth:
        body.dateOfBirth === undefined
          ? undefined
          : body.dateOfBirth === null
            ? null
            : requiredString(body.dateOfBirth, "dateOfBirth"),
    });
  });

  /**
   * Real-money funding is permanently unavailable in this play-money release.
   * These routes exist so the deny is an explicit, stable API response rather
   * than an absent endpoint. `faucet-grants` is the only simulated funding path.
   */
  app.post("/v1/wallet/deposits", async (request) => {
    await requireActor(request);
    throw new LedgerError(
      "Real-money deposits are not enabled in this release",
      "real_money_not_enabled",
      403
    );
  });

  app.post("/v1/wallet/withdrawals", async (request) => {
    await requireActor(request);
    throw new LedgerError(
      "Real-money withdrawals are not enabled in this release",
      "real_money_not_enabled",
      403
    );
  });

  app.get("/v1/me/wallet", async (request) => {
    const actor = await requireActor(request);
    const location = locationFor(request);
    const permission = await evaluatePermissions(pool, {
      userId: actor.userId,
      locationCountry: location.country,
      locationRegion: location.region,
    });
    if (!permission.can_view_wallet) {
      throw new PermissionDeniedError("The wallet is not available for this account");
    }

    const accounts = await pool.query<{
      id: string;
      account_type: string;
      currency: Currency;
      balance_cents: string;
    }>(
      `SELECT id, account_type, currency, balance_cents::text AS balance_cents
         FROM accounts
        WHERE user_id = $1
          AND account_type IN ('user_cash_available', 'user_cash_reserved')
        ORDER BY account_type`,
      [actor.userId]
    );
    const available = accounts.rows.find(
      (row) => row.account_type === "user_cash_available"
    );
    const reserved = accounts.rows.find(
      (row) => row.account_type === "user_cash_reserved"
    );

    return {
      can_view_wallet: permission.can_view_wallet,
      can_deposit: permission.can_deposit,
      can_withdraw: permission.can_withdraw,
      can_receive_payout: permission.can_receive_payout,
      real_money_enabled: false,
      real_money_error: "real_money_not_enabled",
      restriction_reason: permission.restriction_reason,
      currency: "PLAY",
      availableCents: available?.balance_cents ?? "0",
      reservedCents: reserved?.balance_cents ?? "0",
      accounts: accounts.rows.map((row) => ({
        accountId: row.id,
        accountType: row.account_type,
        currency: row.currency,
        balanceCents: row.balance_cents,
      })),
    };
  });

  app.patch("/v1/admin/users/:userId/kyc", async (request) => {
    const actor = await requireActor(request);
    const { userId } = request.params as { userId: string };
    const body = bodyObject(request.body);
    const status = requiredString(body.kycStatus, "kycStatus");
    if (
      status !== "unverified" &&
      status !== "pending" &&
      status !== "verified" &&
      status !== "rejected"
    ) {
      throw new ValidationError(
        "kycStatus must be unverified, pending, verified, or rejected"
      );
    }
    return updateKyc(pool, {
      actorId: actor.userId,
      userId,
      kycStatus: status,
      residencyCountry:
        body.residencyCountry === undefined
          ? undefined
          : requiredString(body.residencyCountry, "residencyCountry"),
      residencyRegion:
        body.residencyRegion === undefined
          ? undefined
          : body.residencyRegion === null
            ? null
            : requiredString(body.residencyRegion, "residencyRegion"),
    });
  });

  // -------------------------------------------------------------------------
  // Admin read APIs (M5)
  // -------------------------------------------------------------------------

  app.get("/v1/admin/markets", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(pool, actor.userId, ADMIN_ROLE_MATRIX.markets);
    const query = request.query as Record<string, unknown>;
    return getAdminMarkets(pool, {
      statuses: adminStatusesFrom(query.status),
      sort: adminSortFrom(query.sort),
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/admin/markets/:marketId/audit", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(pool, actor.userId, ADMIN_ROLE_MATRIX.audit);
    const { marketId } = request.params as { marketId: string };
    const query = request.query as Record<string, unknown>;
    return getMarketAudit(pool, marketId, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/admin/resolution-queue", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(
      pool,
      actor.userId,
      ADMIN_ROLE_MATRIX.resolutionQueue
    );
    const query = request.query as Record<string, unknown>;
    return getResolutionQueue(pool, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/admin/disputes", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(pool, actor.userId, ADMIN_ROLE_MATRIX.disputes);
    const query = request.query as Record<string, unknown>;
    return getAdminDisputes(pool, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/admin/users/:userId/restrictions", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(pool, actor.userId, ADMIN_ROLE_MATRIX.restrictions);
    const { userId } = request.params as { userId: string };
    const query = request.query as Record<string, unknown>;
    return getUserRestrictions(pool, userId, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/admin/sanctions", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(pool, actor.userId, ADMIN_ROLE_MATRIX.sanctions);
    const query = request.query as Record<string, unknown>;
    return getSanctions(pool, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  // -------------------------------------------------------------------------
  // Market discovery and eligibility
  // -------------------------------------------------------------------------

  app.get("/v1/markets", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const query = request.query as Record<string, unknown>;
    const scope = queryString(query.scope, "scope");
    if (scope !== undefined && !marketScopes.has(scope)) {
      throw new ValidationError("scope must be all, global, or local");
    }
    const explicitVisibility = visibilityFromQuery(query.visibility);
    const scopeVisibility =
      scope === "global" || scope === "local" ? scope : undefined;
    const location = locationFor(request);
    return listMarkets(pool, {
      userId: actor.userId,
      locationCountry: location.country,
      locationRegion: location.region,
      statuses: statusesFrom(query.status),
      category:
        query.category === undefined
          ? null
          : normalizeSlug(query.category, "category"),
      tags: parseListCsv(query.tags, "tags"),
      tagMode: tagModeFrom(query.tagMode),
      productType: productTypeFilterFrom(query.productType),
      visibility: explicitVisibility ?? scopeVisibility ?? null,
      sort: sortFrom(query.sort),
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/categories", async (request) => {
    consumeRead(request);
    await requireActor(request);
    return { categories: await listCategories(pool) };
  });

  app.get("/v1/tags", async (request) => {
    consumeRead(request);
    await requireActor(request);
    return { tags: await listTags(pool) };
  });

  app.get("/v1/markets/:marketId/history", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    await requireMarketView(actor, request, marketId);
    const query = request.query as Record<string, unknown>;
    const outcome = queryString(query.outcome, "outcome");
    if (outcome !== undefined && outcome !== "YES" && outcome !== "NO") {
      throw new ValidationError("outcome must be YES or NO");
    }
    return getMarketHistory(pool, marketId, {
      outcome: outcome as Outcome | undefined,
      bucket: historyBucketFrom(query.bucket),
      from: queryString(query.from, "from") ?? null,
      to: queryString(query.to, "to") ?? null,
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/markets/:marketId", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    await requireMarketView(actor, request, marketId);
    return getMarketDetail(pool, marketId);
  });

  app.post("/v1/markets/:marketId/quote", async (request) => {
    const actor = await requireActor(request);
    consumeActor(quoteActorLimiter, actor);
    const { marketId } = request.params as { marketId: string };
    await requireMarketView(actor, request, marketId);
    const body = bodyObject(request.body);
    const side = requiredString(body.side, "side");
    if (side !== "buy" && side !== "sell") {
      throw new ValidationError("side must be buy or sell");
    }
    const outcome = requiredString(body.outcome, "outcome");
    if (outcome !== "YES" && outcome !== "NO") {
      throw new ValidationError("outcome must be YES or NO");
    }
    if (
      typeof body.priceCents !== "number" ||
      !Number.isInteger(body.priceCents)
    ) {
      throw new ValidationError("priceCents must be an integer");
    }
    return quoteOrder(pool, {
      marketId,
      actorId: actor.userId,
      side: side as Side,
      outcome: outcome as Outcome,
      priceCents: body.priceCents,
      quantity:
        typeof body.quantity === "number"
          ? String(body.quantity)
          : requiredString(body.quantity, "quantity"),
    });
  });

  app.get("/v1/markets/:marketId/eligibility", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const location = locationFor(request);
    const decision = await evaluatePermissions(pool, {
      userId: actor.userId,
      marketId,
      locationCountry: location.country,
      locationRegion: location.region,
    });
    if (!decision.can_view_market) {
      throw new MarketNotFoundError(marketId);
    }
    return decision;
  });

  app.get("/v1/markets/:marketId/lifecycle", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    await requireMarketView(actor, request, marketId);
    return getMarketLifecycle(pool, marketId);
  });

  app.get("/v1/markets/:marketId/book", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    await requireMarketView(actor, request, marketId);
    return getOrderBook(pool, marketId);
  });

  app.get("/v1/markets/:marketId/positions", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const location = locationFor(request);
    const decision = await evaluatePermissions(pool, {
      userId: actor.userId,
      marketId,
      locationCountry: location.country,
      locationRegion: location.region,
    });
    if (!decision.can_view_market) {
      throw new PermissionDeniedError(
        decision.restriction_reason ?? "This market is not visible to your account"
      );
    }
    const query = request.query as { userId?: string };
    let targetUserId = actor.userId;
    if (query.userId !== undefined && query.userId !== actor.userId) {
      requireSystem(actor);
      targetUserId = query.userId;
    }
    return {
      positions: await getPositions(pool, marketId, targetUserId),
    };
  });

  app.get("/v1/markets/:marketId/trades", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    await requireMarketView(actor, request, marketId);
    const query = request.query as Record<string, unknown>;
    return getTradesPage(pool, marketId, {
      limit:
        queryString(query.limit, "limit") === undefined
          ? undefined
          : Number(queryString(query.limit, "limit")),
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/markets/:marketId/log", async (request) => {
    consumeRead(request);
    const { marketId } = request.params as { marketId: string };
    await requirePublicMarketView(request, marketId);
    const query = request.query as Record<string, unknown>;
    return getPublicLogPage(pool, marketId, {
      limit: queryString(query.limit, "limit") ?? undefined,
      afterSequence: queryString(query.afterSequence, "afterSequence") ?? undefined,
    });
  });

  app.get("/v1/markets/:marketId/log/verify", async (request) => {
    consumeRead(request);
    const { marketId } = request.params as { marketId: string };
    await requirePublicMarketView(request, marketId);
    return verifyPublicLog(pool, marketId);
  });

  // -------------------------------------------------------------------------
  // Ledger and wallet routes
  // -------------------------------------------------------------------------

  app.post("/v1/ledger/faucet-grants", async (request, reply) => {
    const actor = await requireActor(request);
    const body = bodyObject(request.body);

    let userId: string;
    if (actor.userId === SYSTEM_USER_ID) {
      await requireAdminRole(pool, actor.userId, ["system"]);
      userId = requiredString(body.userId, "userId");
      if (!isUuid(userId)) {
        throw new ValidationError("userId must be a UUID");
      }
    } else {
      if (body.userId !== undefined && body.userId !== actor.userId) {
        throw new PermissionDeniedError(
          "A user may only request a faucet grant for their own account"
        );
      }
      userId = actor.userId;
      if (
        !faucetActorLimiter.consume(actor.userId) ||
        !faucetIpLimiter.consume(request.ip)
      ) {
        throw new RateLimitError();
      }
    }

    const amountCents = parseCents(body.amountCents, "amountCents");
    if (amountCents <= 0n) {
      throw new ValidationError("amountCents must be positive");
    }
    if (
      actor.userId !== SYSTEM_USER_ID &&
      amountCents !== BigInt(auth.faucetGrantCents)
    ) {
      throw new ValidationError(
        `Self-service faucet grants must be exactly ${auth.faucetGrantCents} cents`
      );
    }

    const accountResult = await pool.query<{ id: string }>(
      `SELECT id
         FROM accounts
        WHERE user_id = $1
          AND account_type = 'user_cash_available'
        LIMIT 1`,
      [userId]
    );
    const account = accountResult.rows[0];
    if (!account) {
      throw new AccountNotFoundError(`available cash account for user ${userId}`);
    }

    const grantInput: PostLedgerInput = {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      operation: "faucet.grant",
      path: "/v1/ledger/faucet-grants",
      txType: "faucet_grant",
      currency: "PLAY",
      entries: [
        { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -amountCents },
        { accountId: account.id, amountCents },
      ],
    };
    const grantGuard =
      actor.userId === SYSTEM_USER_ID
        ? undefined
        : async (client: PoolClient) => {
          await client.query(
            `SELECT user_id
               FROM user_profiles
              WHERE user_id = $1
              FOR UPDATE`,
            [userId]
          );
          await assertCanDeposit(client, userId);

          const dailyUsage = await client.query<{
            granted_cents: string;
            retry_after_seconds: number;
          }>(
            `WITH bounds AS (
               SELECT db_now,
                      date_trunc('day', db_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                        AS day_start
                 FROM (SELECT transaction_timestamp() AS db_now) clock
             )
             SELECT COALESCE((
                      SELECT SUM(entry.amount_cents)
                        FROM ledger_transactions ledger_tx
                        JOIN ledger_entries entry
                          ON entry.transaction_id = ledger_tx.id
                        JOIN accounts acct
                          ON acct.id = entry.account_id
                       WHERE ledger_tx.actor_id = $1
                         AND ledger_tx.tx_type = 'faucet_grant'
                         AND ledger_tx.created_at >= bounds.day_start
                         AND ledger_tx.created_at < bounds.day_start + interval '1 day'
                         AND acct.user_id = $1
                         AND acct.account_type = 'user_cash_available'
                         AND entry.amount_cents > 0
                    ), 0)::text AS granted_cents,
                    GREATEST(
                      1,
                      CEIL(EXTRACT(EPOCH FROM (
                        bounds.day_start + interval '1 day' - bounds.db_now
                      )))
                    )::integer AS retry_after_seconds
               FROM bounds`,
            [userId]
          );
          const usage = dailyUsage.rows[0];
          if (!usage) {
            throw new LedgerError(
              "Unable to check the daily faucet limit",
              "ledger_invariant_violation",
              500
            );
          }
          if (
            BigInt(usage.granted_cents) + amountCents >
            BigInt(auth.faucetDailyLimitCents)
          ) {
            throw new RateLimitError(usage.retry_after_seconds);
          }
        };
    const result = await postLedgerTransaction(pool, grantInput, grantGuard);

    return reply.status(result.replayed ? 200 : 201).send(result);
  });

  app.post("/v1/ledger/transactions", async (request, reply) => {
    const actor = await requireActor(request);
    requireSystem(actor);
    const body = bodyObject(request.body);
    if (!Array.isArray(body.entries)) {
      throw new ValidationError("entries must be an array");
    }

    const entries = body.entries.map((rawEntry, index) => {
      const entry = bodyObject(rawEntry);
      return {
        accountId: requiredString(entry.accountId, `entries[${index}].accountId`),
        amountCents: parseCents(entry.amountCents, `entries[${index}].amountCents`),
      };
    });

    const currency =
      body.currency === undefined ? "PLAY" : (requiredString(body.currency, "currency") as Currency);

    const result = await postLedgerTransaction(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      operation: "ledger.post",
      path: "/v1/ledger/transactions",
      txType: transactionTypeFrom(body.txType),
      currency,
      entries,
      reversesTransactionId:
        body.reversesTransactionId === undefined
          ? undefined
          : requiredString(body.reversesTransactionId, "reversesTransactionId"),
    });

    return reply.status(result.replayed ? 200 : 201).send(result);
  });

  app.post("/v1/ledger/reversals", async (request, reply) => {
    const actor = await requireActor(request);
    requireSystem(actor);
    const body = bodyObject(request.body);

    const result = await reverseLedgerTransaction(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      operation: "ledger.reverse",
      path: "/v1/ledger/reversals",
      transactionId: requiredString(body.transactionId, "transactionId"),
    });

    return reply.status(result.replayed ? 200 : 201).send(result);
  });

  app.get("/v1/accounts/:accountId/balance", async (request, reply) => {
    const actor = await requireActor(request);
    const { accountId } = request.params as { accountId: string };
    if (!isUuid(accountId)) {
      throw new ValidationError("accountId must be a UUID");
    }

    const owner = await pool.query<{ user_id: string | null }>(
      "SELECT user_id FROM accounts WHERE id = $1",
      [accountId]
    );
    const row = owner.rows[0];
    if (!row || (actor.userId !== SYSTEM_USER_ID && row.user_id !== actor.userId)) {
      return reply.status(404).send({
        error: "account_not_found",
        message: "Account not found",
      });
    }

    const balance = await getAccountBalance(pool, accountId);
    if (!balance) {
      return reply.status(404).send({
        error: "account_not_found",
        message: "Account not found",
      });
    }
    return balance;
  });

  app.get("/v1/reconciliation", async (request, reply) => {
    const actor = await requireActor(request);
    requireSystem(actor);
    const report = await reconcile(pool);
    return reply.status(report.ok ? 200 : 409).send(report);
  });

  // -------------------------------------------------------------------------
  // Market creation and lifecycle actions
  // -------------------------------------------------------------------------

  app.post("/v1/markets", async (request, reply) => {
    const actor = await requireActor(request);
    const body = bodyObject(request.body);
    const symbol = requiredString(body.symbol, "symbol");
    const takerFeeBps =
      body.takerFeeBps === undefined ? undefined : Number(body.takerFeeBps);
    const spec =
      body.spec === undefined ? undefined : specFromBody(body.spec);
    const assignment = parseAssignmentInput(body);
    const visibility =
      body.visibility === undefined ? "global" : visibilityFrom(body.visibility);
    const countryCode =
      body.countryCode === undefined
        ? null
        : requiredString(body.countryCode, "countryCode");

    const market = await createOpenMarket(pool, {
      symbol,
      takerFeeBps,
      actorId: actor.userId,
      visibility,
      countryCode,
      spec,
      categories: assignment.categories,
      tags: assignment.tags,
    });

    return reply.status(201).send(market);
  });

  app.post("/v1/markets/drafts", async (request, reply) => {
    const actor = await requireActor(request);
    const body = bodyObject(request.body);
    const symbol = requiredString(body.symbol, "symbol");
    const takerFeeBps =
      body.takerFeeBps === undefined ? undefined : Number(body.takerFeeBps);
    const spec =
      body.spec === undefined ? undefined : specFromBody(body.spec);
    const assignment = parseAssignmentInput(body);
    const visibility =
      body.visibility === undefined ? "global" : visibilityFrom(body.visibility);
    const countryCode =
      body.countryCode === undefined
        ? null
        : requiredString(body.countryCode, "countryCode");

    const market = await createDraftMarket(pool, {
      symbol,
      takerFeeBps,
      actorId: actor.userId,
      visibility,
      countryCode,
      spec,
      categories: assignment.categories,
      tags: assignment.tags,
    });

    return reply.status(201).send(market);
  });

  app.patch("/v1/markets/:marketId/spec", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);
    const assignment = parseAssignmentInput(body);
    const spec = await updateMarketSpec(pool, {
      actorId: actor.userId,
      marketId,
      spec: body.spec === undefined ? undefined : specFromBody(body.spec),
      categories: assignment.categories,
      tags: assignment.tags,
    });
    return { status: "draft", spec };
  });

  app.post("/v1/markets/:marketId/open", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    return openMarket(pool, {
      actorId: actor.userId,
      marketId,
    });
  });

  app.post("/v1/orders", async (request, reply) => {
    const actor = await requireActor(request);
    const body = bodyObject(request.body);
    const location = locationFor(request);

    const { result, replayed } = await placeOrder(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId: requiredString(body.marketId, "marketId"),
      side: sideFrom(body.side),
      outcome: outcomeFrom(body.outcome),
      priceCents: parsePriceCents(body.priceCents),
      quantity: parsePositiveInteger(body.quantity, "quantity"),
      locationCountry: location.country,
      locationRegion: location.region,
    });

    return reply.status(replayed ? 200 : 201).send(result);
  });

  app.post("/v1/orders/:orderId/cancel", async (request) => {
    const actor = await requireActor(request);
    const { orderId } = request.params as { orderId: string };
    const { result } = await cancelOrder(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      orderId,
    });
    return result;
  });

  app.post("/v1/markets/:marketId/close", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const { result } = await closeMarket(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
    });
    return result;
  });

  app.post("/v1/markets/:marketId/proposals", async (request, reply) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result, replayed } = await proposeResolution(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      outcome: resolutionFrom(body.outcome),
      evidenceUrl: requiredString(body.evidenceUrl, "evidenceUrl"),
      notes: requiredString(body.notes, "notes"),
    });

    return reply.status(replayed ? 200 : 201).send(result);
  });

  app.post("/v1/markets/:marketId/disputes", async (request, reply) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result, replayed } = await openDispute(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      reason: requiredString(body.reason, "reason"),
    });

    return reply.status(replayed ? 200 : 201).send(result);
  });

  app.post("/v1/markets/:marketId/disputes/decision", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);
    const decision = body.decision;
    if (decision !== "upheld" && decision !== "rejected") {
      throw new ValidationError("decision must be upheld or rejected");
    }

    const { result } = await decideDispute(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      decision,
      outcome:
        body.outcome === undefined ? undefined : resolutionFrom(body.outcome),
      reasoning: requiredString(body.reasoning, "reasoning"),
    });

    return result;
  });

  app.post("/v1/markets/:marketId/finalize", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    bodyObject(request.body);

    // A caller-supplied `now` and actorId are deliberately ignored.
    // Production finalization and the tick scheduler use the database clock
    // only, and the actor comes from the authenticated session.
    const { result } = await finalizeResolution(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
    });

    return result;
  });

  app.post("/v1/markets/:marketId/void", async (request) => {
    const actor = await requireActor(request);
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result } = await emergencyVoid(pool, {
      actorId: actor.userId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      reason: requiredString(body.reason, "reason"),
    });

    return result;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RateLimitError) {
      reply.header("retry-after", String(error.retryAfterSeconds));
      return reply.status(429).send({
        error: error.code,
        message: error.message,
      });
    }
    if (error instanceof LedgerError) {
      return reply.status(error.httpStatus).send({
        error: error.code,
        message: error.message,
      });
    }

    request.log.error(error);
    return reply.status(500).send({
      error: "internal_error",
      message: "Internal server error",
    });
  });

  return app;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  const config = loadConfig();
  const pool = createPool(config.appDatabaseUrl, "praxis-api");
  const app = buildServer({ pool, logger: true, auth: config.auth });
  const stopTickLoop = startTickLoop(pool, {
    onError: (error) => app.log.error(error),
  });

  await app.listen({ host: config.host, port: config.port });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    stopTickLoop();
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
