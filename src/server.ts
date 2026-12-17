import { pathToFileURL } from "node:url";
import path from "node:path";
import { readFile } from "node:fs/promises";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
  getUserOpenOrders,
  getUserPositions,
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
  submitKyc,
  updateKyc,
  updateSelfProfile,
  type AuthSession,
} from "./auth.js";
import { FixedWindowRateLimiter, RateLimitError } from "./rateLimit.js";
import {
  PermissionDeniedError,
  assertCanDeposit,
  evaluatePermissions,
  listVisibleMarkets,
  type PermissionDecision,
} from "./permissions.js";
import {
  LIST_STATUSES,
  MARKET_SORTS,
  getMarketDetail,
  getPublicLogSummary,
  listMarkets,
  type MarketSort,
} from "./readModel.js";
import { getMarketHistory, type HistoryBucket } from "./history.js";
import { getUserPlayActivity } from "./activity.js";
import { quoteOrder } from "./quote.js";
import { getUserPortfolioPositions } from "./portfolio.js";
import { utcDayRange } from "./faucetPolicy.js";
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
  getFinalizationQueue,
  getKycQueue,
  getAdminMarkets,
  getMarketAudit,
  getResolutionQueue,
  getSanctions,
  getUserRestrictions,
  requireComplianceQueueRole,
  requireAdminRole,
  type AdminMarketSort,
} from "./adminReads.js";
import { getAdminRoles } from "./m3Context.js";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";
const SESSION_COOKIE_NAME = "__Host-praxis_session";
const PRE_AUTH_COOKIE_NAME = "__Host-praxis_pre_auth";
const CSRF_COOKIE_NAME = "__Host-praxis_csrf";
const CSRF_HEADER_NAME = "x-csrf-token";
const AUTH_TRANSPORT_HEADER_NAME = "x-auth-transport";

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
const SELF_SERVICE_FAUCET_BALANCE_CAP_CENTS = 5_000n;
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

function cookieValue(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== "string") {
    return undefined;
  }

  let value: string | undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) {
      continue;
    }
    if (value !== undefined) {
      return undefined;
    }
    value = part.slice(separator + 1).trim();
  }
  return value;
}

function isStateChangingMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function cookieAuthRequested(request: FastifyRequest): boolean {
  const transport = request.headers[AUTH_TRANSPORT_HEADER_NAME];
  return (
    transport === "cookie" ||
    cookieValue(request, SESSION_COOKIE_NAME) !== undefined ||
    cookieValue(request, PRE_AUTH_COOKIE_NAME) !== undefined ||
    cookieValue(request, CSRF_COOKIE_NAME) !== undefined
  );
}

function authorizationFromRequest(request: FastifyRequest): string | undefined {
  const cookieToken = cookieValue(request, SESSION_COOKIE_NAME);
  if (request.headers.authorization && cookieToken) {
    throw new LedgerError(
      "Use either bearer authorization or a session cookie, not both",
      "ambiguous_credentials",
      400
    );
  }
  return (
    request.headers.authorization ??
    (cookieToken === undefined ? undefined : `Bearer ${cookieToken}`)
  );
}

function cookieAuthCredentialRoute(request: FastifyRequest): boolean {
  const path = request.url.split("?", 1)[0];
  return (
    (path === "/v1/auth/signup" ||
      path === "/v1/auth/login" ||
      path === "/v1/auth/rotate") &&
    request.headers.origin !== undefined
  );
}

function assertCookieMutation(request: FastifyRequest, auth: AuthConfig): void {
  if (!auth.browserOrigin || request.headers.origin !== auth.browserOrigin) {
    throw new LedgerError(
      "A trusted Origin is required for cookie-authenticated changes",
      "origin_not_allowed",
      403
    );
  }

  const csrfCookie = cookieValue(request, CSRF_COOKIE_NAME);
  const csrfHeader = request.headers[CSRF_HEADER_NAME];
  const path = request.url.split("?", 1)[0];
  const bindingToken =
    path === "/v1/auth/signup" || path === "/v1/auth/login"
      ? cookieValue(request, PRE_AUTH_COOKIE_NAME)
      : cookieValue(request, SESSION_COOKIE_NAME) ??
        cookieValue(request, PRE_AUTH_COOKIE_NAME);
  const expectedCsrf = bindingToken
    ? csrfTokenForSession(bindingToken)
    : undefined;
  if (
    !csrfCookie ||
    csrfCookie !== expectedCsrf ||
    !/^[A-Za-z0-9_-]{43}$/.test(csrfCookie) ||
    typeof csrfHeader !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(csrfHeader)
  ) {
    throw new LedgerError(
      "A valid CSRF token is required for cookie-authenticated changes",
      "csrf_validation_failed",
      403
    );
  }

  const cookieBytes = Buffer.from(csrfCookie, "utf8");
  const headerBytes = Buffer.from(csrfHeader, "utf8");
  if (
    cookieBytes.length !== headerBytes.length ||
    !timingSafeEqual(cookieBytes, headerBytes)
  ) {
    throw new LedgerError(
      "A valid CSRF token is required for cookie-authenticated changes",
      "csrf_validation_failed",
      403
    );
  }
}

function csrfTokenForSession(sessionToken: string): string {
  return createHmac("sha256", sessionToken)
    .update("praxis-cookie-csrf-v1", "utf8")
    .digest("base64url");
}

function setSessionCookies(
  reply: FastifyReply,
  token: string,
  expiresAt: Date
): string {
  const maxAge = Math.max(
    1,
    Math.floor((expiresAt.getTime() - Date.now()) / 1000)
  );
  const csrfToken = csrfTokenForSession(token);
  reply
    .header("cache-control", "no-store")
    .header("set-cookie", [
      `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
      `${CSRF_COOKIE_NAME}=${csrfToken}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Strict`,
      `${PRE_AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
    ]);
  return csrfToken;
}

function clearSessionCookies(reply: FastifyReply): void {
  reply
    .header("cache-control", "no-store")
    .header("set-cookie", [
      `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      `${CSRF_COOKIE_NAME}=; Path=/; Max-Age=0; Secure; SameSite=Strict`,
      `${PRE_AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
    ]);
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

function quoteQuantityFrom(value: unknown): string {
  if (typeof value !== "number") {
    return requiredString(value, "quantity");
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError("quantity must be a positive safe integer");
  }
  return String(value);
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
  app.addHook("preHandler", async (request) => {
    if (
      isStateChangingMethod(request.method) &&
      (cookieAuthRequested(request) || cookieAuthCredentialRoute(request))
    ) {
      assertCookieMutation(request, auth);
    }
  });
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
    return authenticateRequest(pool, authorizationFromRequest(request));
  }

  async function sendWebPage(reply: FastifyReply): Promise<FastifyReply> {
    const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
    return reply
      .header("cache-control", "no-store")
      .header(
        "content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
      )
      .header("referrer-policy", "same-origin")
      .header("x-content-type-options", "nosniff")
      .type("text/html; charset=utf-8")
      .send(html);
  }

  async function sendWebAsset(
    reply: FastifyReply,
    fileName:
      | "app.css"
      | "app.js"
      | "order-ticket.js"
      | "public-log-verifier.js"
      | "manifest.webmanifest"
      | "favicon.svg",
    contentType: string
  ): Promise<FastifyReply> {
    const contents = await readFile(new URL(`../web/${fileName}`, import.meta.url), "utf8");
    return reply
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .type(contentType)
      .send(contents);
  }

  async function serveProtectedWebPage(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const requestedPath = request.url.split("?", 1)[0] || "/";
    const loginUrl = `/login?next=${encodeURIComponent(requestedPath)}`;
    if (!cookieValue(request, SESSION_COOKIE_NAME)) {
      return reply.redirect(loginUrl);
    }

    try {
      await requireActor(request);
    } catch (error) {
      if (error instanceof LedgerError && error.httpStatus === 401) {
        clearSessionCookies(reply);
        return reply.redirect(loginUrl);
      }
      throw error;
    }

    return sendWebPage(reply);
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

  async function visibleMarketIdsFor(
    actor: AuthSession,
    request: FastifyRequest
  ): Promise<string[]> {
    const location = locationFor(request);
    const visible = await listVisibleMarkets(pool, {
      userId: actor.userId,
      locationCountry: location.country,
      locationRegion: location.region,
    });
    return visible.markets.map((market) => market.marketId);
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

  app.get("/login", async (_request, reply) => sendWebPage(reply));
  app.get("/signup", async (_request, reply) => sendWebPage(reply));
  app.get("/help", async (_request, reply) => sendWebPage(reply));
  app.get("/assets/app.css", async (_request, reply) =>
    sendWebAsset(reply, "app.css", "text/css; charset=utf-8")
  );
  app.get("/assets/app.js", async (_request, reply) =>
    sendWebAsset(reply, "app.js", "text/javascript; charset=utf-8")
  );
  app.get("/assets/order-ticket.js", async (_request, reply) =>
    sendWebAsset(reply, "order-ticket.js", "text/javascript; charset=utf-8")
  );
  app.get("/assets/public-log-verifier.js", async (_request, reply) =>
    sendWebAsset(reply, "public-log-verifier.js", "text/javascript; charset=utf-8")
  );
  app.get("/assets/manifest.webmanifest", async (_request, reply) =>
    sendWebAsset(reply, "manifest.webmanifest", "application/manifest+json; charset=utf-8")
  );
  app.get("/assets/favicon.svg", async (_request, reply) =>
    sendWebAsset(reply, "favicon.svg", "image/svg+xml")
  );
  app.get("/", serveProtectedWebPage);
  app.get("/markets/:marketId", serveProtectedWebPage);
  app.get("/markets/:marketId/log", async (_request, reply) => sendWebPage(reply));
  app.get("/portfolio", serveProtectedWebPage);
  app.get("/kyc", serveProtectedWebPage);
  app.get("/log", serveProtectedWebPage);
  app.get("/admin", serveProtectedWebPage);

  // -------------------------------------------------------------------------
  // Authentication and self-service identity
  // -------------------------------------------------------------------------

  app.get("/v1/auth/csrf", async (_request, reply) => {
    if (!auth.browserOrigin) {
      throw new LedgerError(
        "Cookie authentication is not configured",
        "browser_auth_unavailable",
        503
      );
    }
    const preAuthToken = randomBytes(32).toString("base64url");
    const csrfToken = csrfTokenForSession(preAuthToken);
    const maxAge = auth.sessionTtlSeconds;
    reply
      .header("cache-control", "no-store")
      .header("set-cookie", [
        `${PRE_AUTH_COOKIE_NAME}=${preAuthToken}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`,
        `${CSRF_COOKIE_NAME}=${csrfToken}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Strict`,
      ]);
    return { csrfToken };
  });

  /**
   * First-party signup. New accounts are unverified by default: a session is
   * not trading permission. API clients receive a bearer token; browser
   * cookie-auth requests receive an HttpOnly session cookie instead.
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

    if (cookieAuthRequested(request)) {
      const csrfToken = setSessionCookies(
        reply,
        result.session.token,
        result.session.expiresAt
      );
      return reply.status(201).send({
        csrfToken,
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
    }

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
  app.post("/v1/auth/login", async (request, reply) => {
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

    if (cookieAuthRequested(request)) {
      const csrfToken = setSessionCookies(
        reply,
        result.session.token,
        result.session.expiresAt
      );
      return {
        csrfToken,
        sessionId: result.session.sessionId,
        userId: result.user.id,
        handle: result.user.handle,
        issuedAt: result.session.issuedAt.toISOString(),
        expiresAt: result.session.expiresAt.toISOString(),
        profile: result.profile,
      };
    }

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
  app.post("/v1/auth/rotate", async (request, reply) => {
    const cookieToken = cookieValue(request, SESSION_COOKIE_NAME);
    const issued = await rotateSession(pool, {
      authorization: authorizationFromRequest(request),
      ttlSeconds: auth.sessionTtlSeconds,
      userAgent: request.headers["user-agent"] ?? null,
      ip: request.ip,
    });
    if (cookieAuthRequested(request)) {
      const csrfToken = setSessionCookies(reply, issued.token, issued.expiresAt);
      return {
        csrfToken,
        sessionId: issued.sessionId,
        userId: issued.userId,
        rotatedFrom: issued.rotatedFrom,
        issuedAt: issued.issuedAt.toISOString(),
        expiresAt: issued.expiresAt.toISOString(),
      };
    }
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
    if (
      request.headers.origin !== undefined ||
      cookieAuthRequested(request)
    ) {
      throw new LedgerError(
        "The development session issuer is available only to non-browser API clients",
        "dev_session_browser_forbidden",
        403
      );
    }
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

  app.post("/v1/auth/revoke", async (request, reply) => {
    const actor = await requireActor(request);
    await revokeSession(pool, actor.sessionId);
    if (cookieValue(request, SESSION_COOKIE_NAME) !== undefined) {
      clearSessionCookies(reply);
    }
    return { revoked: true };
  });

  app.post("/v1/auth/revoke-all", async (request, reply) => {
    const actor = await requireActor(request);
    const revoked = await revokeAllSessions(pool, actor.userId);
    if (cookieValue(request, SESSION_COOKIE_NAME) !== undefined) {
      clearSessionCookies(reply);
    }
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

  app.get("/v1/me/admin-roles", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const query = request.query as Record<string, unknown>;
    if (query.userId !== undefined) {
      throw new ValidationError("Admin roles are scoped to the authenticated user");
    }
    return { roles: await getAdminRoles(pool, actor.userId) };
  });

  app.get("/v1/me/positions", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const query = request.query as Record<string, unknown>;
    if (query.userId !== undefined) {
      throw new ValidationError("Positions are scoped to the authenticated user");
    }
    return getUserPositions(
      pool,
      actor.userId,
      await visibleMarketIdsFor(actor, request),
      {
        limit:
          queryString(query.limit, "limit") === undefined
            ? undefined
            : Number(queryString(query.limit, "limit")),
        cursor: cursorFrom(query.cursor) ?? null,
      }
    );
  });

  app.get("/v1/me/portfolio", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const query = request.query as Record<string, unknown>;
    if (query.userId !== undefined) {
      throw new ValidationError("Portfolio data is scoped to the authenticated user");
    }
    return getUserPortfolioPositions(
      pool,
      actor.userId,
      await visibleMarketIdsFor(actor, request)
    );
  });

  app.get("/v1/me/open-orders", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    const query = request.query as Record<string, unknown>;
    if (query.userId !== undefined) {
      throw new ValidationError("Open orders are scoped to the authenticated user");
    }
    return getUserOpenOrders(
      pool,
      actor.userId,
      await visibleMarketIdsFor(actor, request),
      {
        limit:
          queryString(query.limit, "limit") === undefined
            ? undefined
            : Number(queryString(query.limit, "limit")),
        cursor: cursorFrom(query.cursor) ?? null,
      }
    );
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

  app.patch("/v1/me/kyc", async (request) => {
    const actor = await requireActor(request);
    const body = bodyObject(request.body);
    return submitKyc(pool, actor.userId, {
      residencyCountry: requiredString(
        body.residencyCountry,
        "residencyCountry"
      ),
      residencyRegion:
        body.residencyRegion === undefined
          ? undefined
          : body.residencyRegion === null
            ? null
            : requiredString(body.residencyRegion, "residencyRegion"),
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
    const clockResult = await pool.query<{ db_now: Date }>(
      "SELECT transaction_timestamp() AS db_now"
    );
    const dbNow = clockResult.rows[0]?.db_now;
    if (!(dbNow instanceof Date) || Number.isNaN(dbNow.getTime())) {
      throw new LedgerError(
        "Unable to read the database clock for the daily faucet limit",
        "ledger_invariant_violation",
        500
      );
    }
    const { start, end } = utcDayRange(dbNow);
    const dailyUsageResult = await pool.query<{ granted_cents: string }>(
      `SELECT COALESCE(SUM(entry.amount_cents), 0)::text AS granted_cents
         FROM ledger_transactions ledger_tx
         JOIN ledger_entries entry ON entry.transaction_id = ledger_tx.id
         JOIN accounts acct ON acct.id = entry.account_id
        WHERE ledger_tx.actor_id = $1
          AND ledger_tx.tx_type = 'faucet_grant'
          AND ledger_tx.created_at >= $2
          AND ledger_tx.created_at < $3
          AND acct.user_id = $1
          AND acct.account_type = 'user_cash_available'
          AND entry.amount_cents > 0`,
      [actor.userId, start, end]
    );
    const grantedCents = BigInt(
      dailyUsageResult.rows[0]?.granted_cents ?? "0"
    );
    const totalBalanceCents =
      BigInt(available?.balance_cents ?? "0") +
      BigInt(reserved?.balance_cents ?? "0");
    const grantAmountCents = BigInt(auth.faucetGrantCents);
    let faucetUnavailableReason: string | null = null;
    let faucetAvailableAt: string | null = null;
    if (!permission.can_deposit) {
      faucetUnavailableReason =
        permission.restriction_reason ??
        "PLAY grants are unavailable for this account.";
    } else if (grantedCents > 0n) {
      faucetUnavailableReason = "Today's PLAY grant has already been used.";
      faucetAvailableAt = end.toISOString();
    } else if (grantAmountCents > BigInt(auth.faucetDailyLimitCents)) {
      faucetUnavailableReason =
        "Self-service PLAY grants are unavailable under the current daily limit.";
      faucetAvailableAt = end.toISOString();
    } else if (totalBalanceCents >= SELF_SERVICE_FAUCET_BALANCE_CAP_CENTS) {
      faucetUnavailableReason =
        "Top-ups are available when your available and reserved balance is below 50.00 PLAY.";
    }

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
      faucet: {
        canRequest: faucetUnavailableReason === null,
        grantAmountCents: auth.faucetGrantCents.toString(),
        balanceLimitCents: SELF_SERVICE_FAUCET_BALANCE_CAP_CENTS.toString(),
        unavailableReason: faucetUnavailableReason,
        availableAt: faucetAvailableAt,
      },
      accounts: accounts.rows.map((row) => ({
        accountId: row.id,
        accountType: row.account_type,
        currency: row.currency,
        balanceCents: row.balance_cents,
      })),
    };
  });

  app.get("/v1/me/activity", async (request) => {
    consumeRead(request);
    const actor = await requireActor(request);
    return getUserPlayActivity(pool, actor.userId);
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

  app.get("/v1/admin/kyc-queue", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireComplianceQueueRole(pool, actor.userId);
    const query = request.query as Record<string, unknown>;
    return getKycQueue(pool, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

  app.get("/v1/admin/finalization-queue", async (request) => {
    const actor = await requireActor(request);
    consumeActor(adminActorLimiter, actor);
    await requireAdminRole(
      pool,
      actor.userId,
      ADMIN_ROLE_MATRIX.finalizationQueue
    );
    const query = request.query as Record<string, unknown>;
    return getFinalizationQueue(pool, {
      limit: queryString(query.limit, "limit") ?? undefined,
      cursor: cursorFrom(query.cursor) ?? null,
    });
  });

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
      search: queryString(query.search, "search"),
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
    const hasQuantity = body.quantity !== undefined;
    const hasBudget = body.budgetCents !== undefined;
    if (hasQuantity === hasBudget) {
      throw new ValidationError(
        "Provide either quantity or budgetCents, but not both"
      );
    }
    const quoteInput = {
      marketId,
      actorId: actor.userId,
      side: side as Side,
      outcome: outcome as Outcome,
      priceCents: body.priceCents,
    };
    if (hasBudget) {
      return quoteOrder(pool, {
        ...quoteInput,
        budgetCents: requiredString(body.budgetCents, "budgetCents"),
      });
    }
    return quoteOrder(pool, {
      ...quoteInput,
      quantity: quoteQuantityFrom(body.quantity),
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

  app.get("/v1/markets/:marketId/log/summary", async (request) => {
    consumeRead(request);
    const { marketId } = request.params as { marketId: string };
    await requirePublicMarketView(request, marketId);
    return getPublicLogSummary(pool, marketId);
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
      const withinUserLimit = faucetActorLimiter.consume(actor.userId);
      const withinIpLimit = faucetIpLimiter.consume(request.ip);
      if (!withinUserLimit || !withinIpLimit) {
        throw new RateLimitError();
      }
    }

    const amountCents = parseCents(body.amountCents, "amountCents");
    if (amountCents <= 0n) {
      throw new ValidationError("amountCents must be positive");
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
          if (amountCents !== BigInt(auth.faucetGrantCents)) {
            throw new ValidationError(
              `Self-service faucet grants must be exactly ${auth.faucetGrantCents} cents`
            );
          }
          await client.query(
            `SELECT user_id
               FROM user_profiles
              WHERE user_id = $1
              FOR UPDATE`,
            [userId]
          );
          await assertCanDeposit(client, userId);

          const databaseClock = await client.query<{ db_now: Date }>(
            "SELECT transaction_timestamp() AS db_now"
          );
          const dbNow = databaseClock.rows[0]?.db_now;
          if (!(dbNow instanceof Date) || Number.isNaN(dbNow.getTime())) {
            throw new LedgerError(
              "Unable to read the database clock for the daily faucet limit",
              "ledger_invariant_violation",
              500
            );
          }
          const { start, end } = utcDayRange(dbNow);
          const dailyUsage = await client.query<{
            granted_cents: string;
          }>(
            `SELECT COALESCE(SUM(entry.amount_cents), 0)::text AS granted_cents
               FROM ledger_transactions ledger_tx
               JOIN ledger_entries entry
                 ON entry.transaction_id = ledger_tx.id
               JOIN accounts acct
                 ON acct.id = entry.account_id
              WHERE ledger_tx.actor_id = $1
                AND ledger_tx.tx_type = 'faucet_grant'
                AND ledger_tx.created_at >= $2
                AND ledger_tx.created_at < $3
                AND acct.user_id = $1
                AND acct.account_type = 'user_cash_available'
                AND entry.amount_cents > 0`,
            [userId, start, end]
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
            BigInt(usage.granted_cents) > 0n ||
            BigInt(usage.granted_cents) + amountCents >
              BigInt(auth.faucetDailyLimitCents)
          ) {
            throw new RateLimitError(
              Math.max(
                1,
                Math.ceil((end.getTime() - dbNow.getTime()) / 1000)
              )
            );
          }

          // Freeze cash balances through the grant commit using ledger lock order.
          const cashAccounts = await client.query<{ id: string }>(
            `SELECT id
               FROM accounts
              WHERE (user_id = $1
                     AND account_type IN ('user_cash_available', 'user_cash_reserved'))
                 OR id = $2
              ORDER BY id`,
            [userId, SYSTEM_FAUCET_ACCOUNT_ID]
          );
          const accountIds = cashAccounts.rows.map((row) => row.id);
          const lockedAccounts = await client.query<{ id: string }>(
            "SELECT id FROM lock_accounts($1::uuid[])",
            [accountIds]
          );
          if (accountIds.length !== 3 || lockedAccounts.rowCount !== 3) {
            throw new LedgerError(
              "Unable to lock the faucet and user cash accounts",
              "ledger_invariant_violation",
              500
            );
          }

          const walletBalance = await client.query<{ total_cents: string }>(
            `SELECT COALESCE(SUM(balance_cents), 0)::text AS total_cents
               FROM accounts
              WHERE user_id = $1
                AND account_type IN ('user_cash_available', 'user_cash_reserved')`,
            [userId]
          );
          const totalCents = walletBalance.rows[0]?.total_cents;
          if (totalCents === undefined) {
            throw new LedgerError(
              "Unable to check the available and reserved PLAY balance",
              "ledger_invariant_violation",
              500
            );
          }
          if (BigInt(totalCents) >= SELF_SERVICE_FAUCET_BALANCE_CAP_CENTS) {
            throw new ValidationError(
              "Self-service top-ups require available plus reserved balance below 5000 cents"
            );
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
      expectedBookVersion:
        body.expectedBookVersion === undefined
          ? undefined
          : requiredString(body.expectedBookVersion, "expectedBookVersion"),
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
