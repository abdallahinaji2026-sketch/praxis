import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  ActorNotFoundError,
  LedgerError,
  ValidationError,
  isUuid,
} from "./ledger.js";
import { AdminRoleRequiredError } from "./marketErrors.js";
import { normalizeCountryCode, optionalCountryCode } from "./countries.js";
import { SYSTEM_USER_ID } from "./m3Context.js";

export type KycStatus = "unverified" | "pending" | "verified" | "rejected";
export type WithdrawalStatus =
  | "unavailable"
  | "pending"
  | "approved"
  | "rejected";

export class AuthenticationError extends LedgerError {
  constructor(message = "A valid bearer token is required") {
    super(message, "authentication_required", 401);
  }
}

export interface AuthSession {
  sessionId: string;
  userId: string;
  expiresAt: Date;
}

export interface IssuedSession extends AuthSession {
  token: string;
  issuedAt: Date;
}

export interface UserProfile {
  userId: string;
  residencyCountry: string;
  kycStatus: KycStatus;
  kycVerifiedAt: string | null;
  dateOfBirth: string | null;
  withdrawalStatus: WithdrawalStatus;
  dailyTradeLimitCents: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProfileRow {
  user_id: string;
  residency_country: string;
  kyc_status: KycStatus;
  kyc_verified_at: Date | null;
  date_of_birth: Date | string | null;
  withdrawal_status: WithdrawalStatus;
  daily_trade_limit_cents: string | null;
  created_at: Date;
  updated_at: Date;
}

function iso(value: Date): string {
  return value.toISOString();
}

function dateOnly(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : value;
}

function profileView(row: ProfileRow): UserProfile {
  return {
    userId: row.user_id,
    residencyCountry: row.residency_country,
    kycStatus: row.kyc_status,
    kycVerifiedAt: row.kyc_verified_at ? iso(row.kyc_verified_at) : null,
    dateOfBirth: row.date_of_birth ? dateOnly(row.date_of_birth) : null,
    withdrawalStatus: row.withdrawal_status,
    dailyTradeLimitCents: row.daily_trade_limit_cents,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function bearerTokenFrom(
  authorization: string | undefined
): string {
  if (typeof authorization !== "string") {
    throw new AuthenticationError();
  }
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(authorization.trim());
  if (!match?.[1]) {
    throw new AuthenticationError();
  }
  return match[1];
}

export interface IssueSessionInput {
  userId: string;
  ttlSeconds: number;
  userAgent?: string | null;
  ip?: string | null;
}

export interface IssuedSessionView {
  session: IssuedSession;
}

/**
 * Issue an opaque bearer token. Only the SHA-256 digest is stored, so a
 * database read cannot recover a usable credential. The deployment replaces
 * this dev-only issuer with an identity provider that performs the same
 * session insert after its own authentication.
 */
export async function issueSession(
  db: Pool,
  input: IssueSessionInput
): Promise<IssuedSession> {
  if (!isUuid(input.userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < 1 ||
    input.ttlSeconds > 31_536_000
  ) {
    throw new ValidationError("session TTL must be between 1 and 31536000 seconds");
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(token);
  const result = await db.query<{
    id: string;
    issued_at: Date;
    expires_at: Date;
  }>(
    `INSERT INTO auth_sessions
       (user_id, token_hash, expires_at, user_agent, ip)
     SELECT u.id, $2, clock_timestamp() + make_interval(secs => $3), $4, $5::inet
       FROM users u
      WHERE u.id = $1
     RETURNING id, issued_at, expires_at`,
    [
      input.userId,
      tokenHash,
      input.ttlSeconds,
      input.userAgent ?? null,
      input.ip ?? null,
    ]
  );

  const row = result.rows[0];
  if (!row) {
    throw new ActorNotFoundError();
  }

  return {
    sessionId: row.id,
    userId: input.userId,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    token,
  };
}

/**
 * Authenticate a bearer token and touch its last-seen time in one statement.
 * Expired and revoked sessions are indistinguishable to the caller.
 */
export async function authenticateRequest(
  db: Pool,
  authorization: string | undefined
): Promise<AuthSession> {
  const token = bearerTokenFrom(authorization);
  const tokenHash = hashSessionToken(token);

  const result = await db.query<{
    id: string;
    user_id: string;
    expires_at: Date;
  }>(
    `UPDATE auth_sessions
        SET last_seen_at = clock_timestamp()
      WHERE token_hash = $1
        AND revoked_at IS NULL
        AND expires_at > clock_timestamp()
      RETURNING id, user_id, expires_at`,
    [tokenHash]
  );

  const row = result.rows[0];
  if (!row) {
    throw new AuthenticationError();
  }

  return {
    sessionId: row.id,
    userId: row.user_id,
    expiresAt: row.expires_at,
  };
}

export async function revokeSession(
  db: Pool,
  sessionId: string
): Promise<void> {
  if (!isUuid(sessionId)) {
    throw new ValidationError("sessionId must be a UUID");
  }
  await db.query(
    `UPDATE auth_sessions
        SET revoked_at = clock_timestamp()
      WHERE id = $1 AND revoked_at IS NULL`,
    [sessionId]
  );
}

export async function revokeAllSessions(
  db: Pool,
  userId: string
): Promise<number> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const result = await db.query(
    `UPDATE auth_sessions
        SET revoked_at = clock_timestamp()
      WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId]
  );
  return result.rowCount ?? 0;
}

export async function getProfile(
  db: Pool | PoolClient,
  userId: string
): Promise<UserProfile> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const result = await db.query<ProfileRow>(
    `SELECT user_id, residency_country, kyc_status, kyc_verified_at,
            date_of_birth, withdrawal_status, daily_trade_limit_cents,
            created_at, updated_at
       FROM user_profiles
      WHERE user_id = $1`,
    [userId]
  );
  const row = result.rows[0];
  if (!row) {
    throw new ActorNotFoundError();
  }
  return profileView(row);
}

export interface SelfProfileUpdate {
  residencyCountry?: string;
  dateOfBirth?: string | null;
}

/**
 * Self-service fields do not include KYC status or limits. A residency change
 * invalidates KYC: otherwise a verified user could move to a new jurisdiction
 * without any review.
 */
export async function updateSelfProfile(
  db: Pool,
  userId: string,
  input: SelfProfileUpdate
): Promise<UserProfile> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  if (input.residencyCountry === undefined && input.dateOfBirth === undefined) {
    throw new ValidationError("At least one profile field is required");
  }

  const residency =
    input.residencyCountry === undefined
      ? null
      : normalizeCountryCode(input.residencyCountry, "residencyCountry");

  let dateOfBirth: string | null | undefined = input.dateOfBirth;
  if (dateOfBirth !== undefined && dateOfBirth !== null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
      throw new ValidationError("dateOfBirth must be YYYY-MM-DD");
    }
    const parsed = new Date(`${dateOfBirth}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateOfBirth) {
      throw new ValidationError("dateOfBirth must be a real calendar date");
    }
    if (parsed.getTime() > Date.now()) {
      throw new ValidationError("dateOfBirth cannot be in the future");
    }
  }

  const result = await db.query<ProfileRow>(
    `UPDATE user_profiles
        SET residency_country = COALESCE($2, residency_country),
            date_of_birth = CASE WHEN $3::boolean THEN $4::date ELSE date_of_birth END,
            kyc_status = CASE
              WHEN $2 IS NOT NULL AND $2 <> residency_country THEN 'unverified'::kyc_status
              ELSE kyc_status
            END,
            kyc_verified_at = CASE
              WHEN $2 IS NOT NULL AND $2 <> residency_country THEN NULL
              ELSE kyc_verified_at
            END
      WHERE user_id = $1
      RETURNING user_id, residency_country, kyc_status, kyc_verified_at,
                date_of_birth, withdrawal_status, daily_trade_limit_cents,
                created_at, updated_at`,
    [
      userId,
      residency,
      dateOfBirth !== undefined,
      dateOfBirth ?? null,
    ]
  );

  const row = result.rows[0];
  if (!row) {
    throw new ActorNotFoundError();
  }
  return profileView(row);
}

export interface ComplianceUpdate {
  actorId: string;
  userId: string;
  kycStatus: KycStatus;
  residencyCountry?: string;
}

export async function hasAdminRole(
  db: Pool | PoolClient,
  userId: string,
  role: string
): Promise<boolean> {
  if (userId === SYSTEM_USER_ID) {
    return true;
  }
  const result = await db.query(
    `SELECT 1 FROM admin_roles WHERE user_id = $1 AND role = $2`,
    [userId, role]
  );
  return result.rowCount === 1;
}

/**
 * A compliance reviewer records the KYC decision and the verified residency.
 * The runtime cannot insert compliance roles; they are owner/migration data.
 */
export async function updateKyc(
  db: Pool,
  input: ComplianceUpdate
): Promise<UserProfile> {
  if (!isUuid(input.actorId)) {
    throw new ValidationError("actorId must be a UUID");
  }
  if (!isUuid(input.userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  if (
    input.kycStatus !== "unverified" &&
    input.kycStatus !== "pending" &&
    input.kycStatus !== "verified" &&
    input.kycStatus !== "rejected"
  ) {
    throw new ValidationError(
      "kycStatus must be unverified, pending, verified, or rejected"
    );
  }

  if (!(await hasAdminRole(db, input.actorId, "compliance"))) {
    throw new AdminRoleRequiredError("The actor does not hold the compliance role");
  }

  const residency =
    input.residencyCountry === undefined
      ? null
      : normalizeCountryCode(input.residencyCountry, "residencyCountry");

  const result = await db.query<ProfileRow>(
    `UPDATE user_profiles
        SET kyc_status = $2,
            kyc_verified_at = CASE
              WHEN $2::kyc_status = 'verified' THEN clock_timestamp()
              ELSE NULL
            END,
            residency_country = COALESCE($3, residency_country)
      WHERE user_id = $1
      RETURNING user_id, residency_country, kyc_status, kyc_verified_at,
                date_of_birth, withdrawal_status, daily_trade_limit_cents,
                created_at, updated_at`,
    [input.userId, input.kycStatus, residency]
  );

  const row = result.rows[0];
  if (!row) {
    throw new ActorNotFoundError();
  }
  return profileView(row);
}

/** Parse an optional trusted country from request headers. */
export function locationFromHeader(
  headerValue: string | string[] | undefined,
  headerName: string | null
): string | null {
  if (!headerName || headerValue === undefined) {
    return null;
  }
  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return optionalCountryCode(value, headerName);
}
