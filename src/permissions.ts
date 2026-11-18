import type { Pool, PoolClient } from "pg";
import type { MarketStatus, ProductType } from "./market.js";
import { MarketNotFoundError } from "./marketErrors.js";
import { LedgerError, ValidationError, isUuid } from "./ledger.js";
import { getProfile, type KycStatus, type UserProfile } from "./auth.js";
import { normalizeCountryCode, normalizeRegionCode } from "./countries.js";

type Db = Pool | PoolClient;

export type MarketVisibility = "global" | "local";
/**
 * PLAY is the only live mode. REAL keeps the KYC and jurisdiction checks
 * implemented for a future release, but no HTTP route selects it.
 */
export type PermissionMode = "play" | "real";
export type EligibilityState =
  | "eligible"
  | "kyc_required"
  | "restricted"
  | "unavailable";

export class PermissionDeniedError extends LedgerError {
  constructor(message: string) {
    super(message, "permission_denied", 403);
  }
}

export interface PermissionDecision {
  user_id: string;
  market_id: string | null;
  permission_mode: PermissionMode;
  kyc_status: KycStatus;
  residency_country: string;
  residency_region: string | null;
  location_country: string | null;
  location_region: string | null;
  effective_country: string;
  effective_region: string | null;
  product_type: ProductType | null;
  market_visibility: MarketVisibility | null;
  market_status: MarketStatus | null;
  eligibility: EligibilityState;
  can_view_market: boolean;
  can_simulate: boolean;
  can_trade: boolean;
  can_deposit: boolean;
  can_withdraw: boolean;
  can_view_wallet: boolean;
  can_receive_payout: boolean;
  real_money_enabled: boolean;
  restriction_reason: string | null;
  daily_trade_limit_cents: string | null;
  daily_trade_notional_cents: string;
  daily_trade_remaining_cents: string | null;
}

interface MarketPermissionRow {
  id: string;
  symbol: string;
  status: MarketStatus;
  visibility: MarketVisibility;
  country_code: string | null;
  product_type: ProductType | null;
  question: string | null;
}

interface RestrictionRow {
  reason: string;
  market_id: string | null;
  product_type: ProductType | null;
}

interface PolicyRow {
  country_code: string;
  region_code: string;
  allowed: boolean;
  reason: string;
}

interface JurisdictionResult {
  allowed: boolean;
  reason: string | null;
}

export interface EvaluatePermissionsInput {
  userId: string;
  marketId?: string | null;
  /**
   * Permission regime. Defaults to "play", the only mode reachable over HTTP.
   * "real" is implemented and tested but deliberately not enabled.
   */
  mode?: PermissionMode;
  /** Only ever supplied by the server from a trusted proxy header. */
  locationCountry?: string | null;
  /** Only ever supplied by the server from a trusted proxy header. */
  locationRegion?: string | null;
  /** Optional order size for a pre-trade daily-limit check. */
  prospectiveNotionalCents?: bigint;
  now?: Date;
}

async function policyFor(
  db: Db,
  countryCode: string,
  regionCode: string | null,
  productType: ProductType
): Promise<JurisdictionResult> {
  const policyRegion = regionCode ?? "*";
  const result = await db.query<PolicyRow>(
    `SELECT country_code, region_code, allowed, reason
       FROM jurisdiction_policies
      WHERE country_code = $1
        AND region_code = $2
        AND product_type = $3`,
    [countryCode, policyRegion, productType]
  );
  const policy = result.rows[0];
  if (!policy) {
    return {
      allowed: false,
      reason:
        regionCode === null
          ? `This product is not available in ${countryCode}.`
          : `This product is not available in ${countryCode}-${regionCode}.`,
    };
  }
  return {
    allowed: policy.allowed,
    reason: policy.allowed ? null : policy.reason,
  };
}

async function jurisdictionFor(
  db: Db,
  residencyCountry: string,
  residencyRegion: string | null,
  locationCountry: string | null,
  locationRegion: string | null,
  productType: ProductType | null
): Promise<JurisdictionResult> {
  if (productType === null) {
    return {
      allowed: false,
      reason: "This market does not have a product policy yet.",
    };
  }

  const residency = await policyFor(
    db,
    residencyCountry,
    residencyRegion,
    productType
  );
  if (!residency.allowed) {
    return residency;
  }
  if (
    locationCountry !== null &&
    (locationCountry !== residencyCountry ||
      locationRegion !== residencyRegion)
  ) {
    const location = await policyFor(
      db,
      locationCountry,
      locationRegion,
      productType
    );
    if (!location.allowed) {
      return location;
    }
  }
  return { allowed: true, reason: null };
}

function pickRestriction(
  rows: RestrictionRow[]
): RestrictionRow | null {
  // Market-specific restrictions beat product-wide restrictions, which beat
  // account-wide restrictions.
  return (
    rows.find((row) => row.market_id !== null) ??
    rows.find((row) => row.product_type !== null) ??
    rows[0] ??
    null
  );
}

async function activeRestrictions(
  db: Db,
  input: {
    userId: string;
    marketId: string | null;
    productType: ProductType | null;
    now: Date;
  }
): Promise<RestrictionRow[]> {
  const result = await db.query<RestrictionRow>(
    `SELECT reason, market_id, product_type
       FROM account_restrictions
      WHERE user_id = $1
        AND starts_at <= $2
        AND (ends_at IS NULL OR ends_at > $2)
        AND (market_id IS NULL OR market_id = $3)
        AND (product_type IS NULL OR product_type = $4)
      ORDER BY (market_id IS NOT NULL) DESC,
               (product_type IS NOT NULL) DESC,
               starts_at DESC`,
    [
      input.userId,
      input.now.toISOString(),
      input.marketId,
      input.productType,
    ]
  );
  return result.rows;
}

/**
 * The sanctions list is a small, owner-managed table. A country on it is
 * denied in both PLAY and REAL mode, whether it is the verified residency or
 * a trusted actual location.
 */
async function sanctionedCountries(db: Db): Promise<Set<string>> {
  const result = await db.query<{ country_code: string }>(
    `SELECT country_code FROM sanctioned_countries`
  );
  return new Set(result.rows.map((row) => row.country_code.trim()));
}

/**
 * Total executed notional for the user in the current UTC day. Both maker and
 * taker legs count: maker fills consume the same daily risk budget as taker
 * fills. Open orders are not counted until they execute.
 */
async function dailyNotional(
  db: Db,
  userId: string,
  now: Date
): Promise<bigint> {
  const result = await db.query<{ notional: string }>(
    `SELECT COALESCE(SUM(tl.price_cents::bigint * tl.quantity), 0)::text AS notional
       FROM trade_legs tl
       JOIN orders o ON o.id = tl.order_id
       JOIN trades t ON t.id = tl.trade_id
      WHERE o.user_id = $1
        AND t.created_at >= date_trunc('day', $2::timestamptz)
        AND t.created_at < date_trunc('day', $2::timestamptz) + interval '1 day'`,
    [userId, now.toISOString()]
  );
  return BigInt(result.rows[0]?.notional ?? "0");
}

async function loadMarketForPermission(
  db: Db,
  marketId: string
): Promise<MarketPermissionRow> {
  const result = await db.query<MarketPermissionRow>(
    `SELECT m.id, m.symbol, m.status, m.visibility, m.country_code,
            s.product_type, s.question
       FROM markets m
       LEFT JOIN market_specs s ON s.market_id = m.id
      WHERE m.id = $1`,
    [marketId]
  );
  const row = result.rows[0];
  if (!row) {
    throw new MarketNotFoundError(marketId);
  }
  return row;
}

/**
 * Compute every permission flag from database state. This function is the one
 * source of truth for REST views and for the in-transaction trade guard.
 *
 * `locationCountry` is accepted only from server configuration (a trusted
 * proxy header); nothing in a user body reaches it.
 */
export async function evaluatePermissions(
  db: Db,
  input: EvaluatePermissionsInput
): Promise<PermissionDecision> {
  if (!isUuid(input.userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const marketId = input.marketId ?? null;
  if (marketId !== null && !isUuid(marketId)) {
    throw new ValidationError("marketId must be a UUID");
  }
  const locationCountry =
    input.locationCountry === undefined || input.locationCountry === null
      ? null
      : normalizeCountryCode(input.locationCountry, "locationCountry");
  const locationRegion =
    locationCountry === null ||
    input.locationRegion === undefined ||
    input.locationRegion === null
      ? null
      : normalizeRegionCode(
          input.locationRegion,
          locationCountry,
          "locationRegion"
        );
  const mode = input.mode ?? "play";
  if (mode !== "play" && mode !== "real") {
    throw new ValidationError("mode must be play or real");
  }
  const now = input.now ?? new Date();

  const profile: UserProfile = await getProfile(db, input.userId);
  const market =
    marketId === null ? null : await loadMarketForPermission(db, marketId);
  const productType = market?.product_type ?? null;
  const effectiveCountry = locationCountry ?? profile.residencyCountry;
  // If an actual location is supplied, do not fall back to the profile region:
  // a country-only location must fail closed at state level for US policy.
  const effectiveRegion =
    locationCountry === null ? profile.residencyRegion : locationRegion;

  const restrictions = await activeRestrictions(db, {
    userId: input.userId,
    marketId,
    productType,
    now,
  });
  const restriction = pickRestriction(restrictions);
  const globalRestriction =
    restrictions.find(
      (row) => row.market_id === null && row.product_type === null
    ) ?? null;
  const accountLevelRestriction = market === null ? globalRestriction : restriction;

  const sanctioned = await sanctionedCountries(db);
  const sanctionedResidency = sanctioned.has(profile.residencyCountry);
  const sanctionedLocation =
    locationCountry !== null && sanctioned.has(locationCountry);
  const isSanctioned = sanctionedResidency || sanctionedLocation;
  const sanctionedCountry = sanctionedResidency
    ? profile.residencyCountry
    : sanctionedLocation
      ? locationCountry
      : null;

  // REAL keeps the KYC and product/state jurisdiction checks. PLAY is the
  // live mode and deliberately skips both; it still requires an authenticated,
  // non-restricted, non-sanctioned account.
  const realMode = mode === "real";
  const jurisdiction = realMode
    ? await jurisdictionFor(
        db,
        profile.residencyCountry,
        profile.residencyRegion,
        locationCountry,
        locationRegion,
        productType
      )
    : { allowed: true, reason: null };

  const visible =
    market !== null &&
    market.status !== "draft" &&
    (market.visibility === "global" ||
      market.country_code === effectiveCountry);

  const notional = await dailyNotional(db, input.userId, now);
  const limit =
    profile.dailyTradeLimitCents === null
      ? null
      : BigInt(profile.dailyTradeLimitCents);
  const prospective = input.prospectiveNotionalCents ?? 0n;
  if (prospective < 0n) {
    throw new ValidationError("prospectiveNotionalCents cannot be negative");
  }
  // A view without a prospective order must still show "cannot trade" once
  // today's notional has consumed the whole limit; otherwise the only
  // affordable order size is zero.
  const limitReached =
    limit !== null && (notional >= limit || notional + prospective > limit);

  const kycVerified = profile.kycStatus === "verified";
  const identityAllowed = !realMode || kycVerified;
  const canViewMarket = visible;
  const canSimulate =
    visible &&
    market?.status === "open";
  const canTrade =
    visible &&
    market?.status === "open" &&
    identityAllowed &&
    restriction === null &&
    !isSanctioned &&
    jurisdiction.allowed &&
    !limitReached;
  const canDeposit =
    identityAllowed &&
    globalRestriction === null &&
    !isSanctioned;
  const canReceivePayout =
    identityAllowed &&
    globalRestriction === null &&
    !isSanctioned &&
    (market === null ||
      (visible && restriction === null && jurisdiction.allowed));

  let restrictionReason: string | null = null;
  if (market !== null && !visible) {
    restrictionReason =
      market.visibility === "local" && market.country_code
        ? `This market is only available in ${market.country_code}.`
        : "This market is not available.";
  } else if (accountLevelRestriction !== null) {
    restrictionReason = accountLevelRestriction.reason;
  } else if (isSanctioned && sanctionedCountry !== null) {
    restrictionReason = `This service is not available in ${sanctionedCountry}.`;
  } else if (realMode && !kycVerified) {
    restrictionReason =
      profile.kycStatus === "pending"
        ? "Your identity verification is still under review."
        : profile.kycStatus === "rejected"
          ? "Identity verification was not successful. Contact support."
          : "Verify your identity before trading.";
  } else if (realMode && market !== null && !jurisdiction.allowed) {
    restrictionReason = jurisdiction.reason;
  } else if (market !== null && market.status !== "open") {
    restrictionReason =
      market.status === "closed" || market.status === "proposed"
        ? "Trading is closed for this market."
        : "This market is not open for trading.";
  } else if (limitReached) {
    restrictionReason = `This order would exceed your daily trading limit of ${limit?.toString()} cents.`;
  }

  let eligibility: EligibilityState;
  if (!visible) {
    eligibility = "unavailable";
  } else if (accountLevelRestriction !== null || isSanctioned) {
    eligibility = "restricted";
  } else if (realMode && !kycVerified) {
    eligibility = "kyc_required";
  } else if (canTrade) {
    eligibility = "eligible";
  } else {
    eligibility = "restricted";
  }

  const remaining =
    limit === null
      ? null
      : limit > notional
        ? (limit - notional).toString()
        : "0";

  return {
    user_id: input.userId,
    market_id: marketId,
    permission_mode: mode,
    kyc_status: profile.kycStatus,
    residency_country: profile.residencyCountry,
    residency_region: profile.residencyRegion,
    location_country: locationCountry,
    location_region: locationRegion,
    effective_country: effectiveCountry,
    effective_region: effectiveRegion,
    product_type: productType,
    market_visibility: market?.visibility ?? null,
    market_status: market?.status ?? null,
    eligibility,
    can_view_market: canViewMarket,
    can_simulate: canSimulate,
    can_trade: canTrade,
    can_deposit: canDeposit,
    // The play-money release deliberately has no withdrawal capability.
    can_withdraw: false,
    can_view_wallet: true,
    can_receive_payout: canReceivePayout,
    // Real-money deposit/withdraw is a permanent deny in this release.
    real_money_enabled: false,
    restriction_reason: restrictionReason,
    daily_trade_limit_cents: profile.dailyTradeLimitCents,
    daily_trade_notional_cents: notional.toString(),
    daily_trade_remaining_cents: remaining,
  };
}

export interface AssertCanTradeInput {
  actorId: string;
  marketId: string;
  locationCountry?: string | null;
  locationRegion?: string | null;
  prospectiveNotionalCents?: bigint;
}

/**
 * The trade guard used inside the order transaction. It deliberately runs on
 * the same client as the order and ledger writes: no permission decision is
 * made against a different snapshot.
 */
export async function assertCanTrade(
  client: PoolClient,
  input: AssertCanTradeInput
): Promise<PermissionDecision> {
  // Serialize all order admission for one user, across markets. Without this,
  // two concurrent orders on different markets could both read yesterday's
  // notional and both pass the daily limit. The profile row is also the
  // authoritative KYC/residency record, so an in-flight KYC change cannot race
  // the permission decision. This is step 3 of the global lock order: market
  // advisory -> market row -> profile -> cash by id -> share by id.
  await client.query(
    `SELECT 1 FROM user_profiles WHERE user_id = $1 FOR UPDATE`,
    [input.actorId]
  );

  const decision = await evaluatePermissions(client, {
    userId: input.actorId,
    marketId: input.marketId,
    locationCountry: input.locationCountry ?? null,
    locationRegion: input.locationRegion ?? null,
    prospectiveNotionalCents: input.prospectiveNotionalCents,
  });
  if (!decision.can_trade) {
    throw new PermissionDeniedError(
      decision.restriction_reason ?? "Trading is not permitted for this account"
    );
  }
  return decision;
}

export async function assertCanDeposit(
  db: Db,
  userId: string
): Promise<PermissionDecision> {
  const decision = await evaluatePermissions(db, { userId });
  if (!decision.can_deposit) {
    throw new PermissionDeniedError(
      decision.restriction_reason ?? "Deposits are not permitted for this account"
    );
  }
  return decision;
}

export interface MarketCatalogueItem {
  marketId: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  visibility: MarketVisibility;
  countryCode: string | null;
  productType: ProductType | null;
  permissions: PermissionDecision;
}

export interface ListMarketsInput {
  userId: string;
  locationCountry?: string | null;
  locationRegion?: string | null;
  scope?: "all" | "global" | "local";
}

export async function listVisibleMarkets(
  db: Db,
  input: ListMarketsInput
): Promise<{
  country: string;
  region: string | null;
  markets: MarketCatalogueItem[];
}> {
  if (!isUuid(input.userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const scope = input.scope ?? "all";
  if (scope !== "all" && scope !== "global" && scope !== "local") {
    throw new ValidationError("scope must be all, global, or local");
  }

  const profile = await getProfile(db, input.userId);
  const locationCountry =
    input.locationCountry === undefined || input.locationCountry === null
      ? null
      : normalizeCountryCode(input.locationCountry, "locationCountry");
  const locationRegion =
    locationCountry === null ||
    input.locationRegion === undefined ||
    input.locationRegion === null
      ? null
      : normalizeRegionCode(
          input.locationRegion,
          locationCountry,
          "locationRegion"
        );
  const country = locationCountry ?? profile.residencyCountry;
  const region =
    locationCountry === null ? profile.residencyRegion : locationRegion;

  const result = await db.query<{
    id: string;
    symbol: string;
    status: MarketStatus;
    visibility: MarketVisibility;
    country_code: string | null;
    product_type: ProductType | null;
    question: string | null;
  }>(
    `SELECT m.id, m.symbol, m.status, m.visibility, m.country_code,
            s.product_type, s.question
       FROM markets m
       LEFT JOIN market_specs s ON s.market_id = m.id
      WHERE m.status <> 'draft'
        AND (m.visibility = 'global'
             OR (m.visibility = 'local' AND m.country_code = $1))
        AND ($2::text = 'all' OR m.visibility::text = $2::text)
      ORDER BY m.created_at DESC, m.id`,
    [country, scope]
  );

  const markets: MarketCatalogueItem[] = [];
  for (const row of result.rows) {
    markets.push({
      marketId: row.id,
      symbol: row.symbol,
      question: row.question,
      status: row.status,
      visibility: row.visibility,
      countryCode: row.country_code,
      productType: row.product_type,
      permissions: await evaluatePermissions(db, {
        userId: input.userId,
        marketId: row.id,
        locationCountry,
        locationRegion,
      }),
    });
  }

  return { country, region, markets };
}
