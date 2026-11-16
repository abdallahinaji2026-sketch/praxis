import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  Algorithm,
  hash as hashArgon2,
  hashSync as hashArgon2Sync,
  verify as verifyArgon2,
} from "@node-rs/argon2";
import type { Pool, PoolClient } from "pg";
import {
  ActorNotFoundError,
  LedgerError,
  ValidationError,
  isUuid,
} from "./ledger.js";
import { AdminRoleRequiredError } from "./marketErrors.js";
import { normalizeCountryCode, normalizeRegionCode } from "./countries.js";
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

export class InvalidCredentialsError extends LedgerError {
  constructor() {
    super("Invalid handle or password", "invalid_credentials", 401);
  }
}

export class HandleTakenError extends LedgerError {
  constructor() {
    super("That handle is already in use", "handle_taken", 409);
  }
}

export class PasswordPolicyError extends LedgerError {
  constructor(message: string) {
    super(message, "weak_password", 400);
  }
}

/**
 * OWASP's minimum Argon2id profile: 19 MiB, two passes, one lane. The exact
 * parameters are encoded in the PHC string, so a future policy change can be
 * detected and rehashed on the next successful login.
 */
const ARGON2_OPTIONS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
  algorithm: Algorithm.Argon2id,
} as const;

const DUMMY_PASSWORD_HASH = hashArgon2Sync(
  "praxis-invalid-account-password",
  ARGON2_OPTIONS
);

export interface AuthSession {
  sessionId: string;
  userId: string;
  expiresAt: Date;
}

export interface IssuedSession extends AuthSession {
  token: string;
  issuedAt: Date;
  rotatedFrom: string | null;
}

export interface UserProfile {
  userId: string;
  residencyCountry: string;
  residencyRegion: string | null;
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
  residency_region: string | null;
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
    residencyRegion: row.residency_region,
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
  rotatedFrom?: string | null;
}

export interface IssuedSessionView {
  session: IssuedSession;
}

/**
 * Issue an opaque bearer token. Only the SHA-256 digest is stored, so a
 * database read cannot recover a usable credential.
 */
export async function issueSession(
  db: Pool | PoolClient,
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
    rotated_from: string | null;
  }>(
    `INSERT INTO auth_sessions
       (user_id, token_hash, expires_at, user_agent, ip, rotated_from)
     SELECT u.id, $2, clock_timestamp() + make_interval(secs => $3), $4, $5::inet, $6
       FROM users u
      WHERE u.id = $1
     RETURNING id, issued_at, expires_at, rotated_from`,
    [
      input.userId,
      tokenHash,
      input.ttlSeconds,
      input.userAgent ?? null,
      input.ip ?? null,
      input.rotatedFrom ?? null,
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
    rotatedFrom: row.rotated_from,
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

/**
 * Rotate the current session: revoke the presented token and issue a new one
 * in one transaction. The old token is invalid immediately after commit.
 */
export async function rotateSession(
  pool: Pool,
  input: {
    authorization: string | undefined;
    ttlSeconds: number;
    userAgent?: string | null;
    ip?: string | null;
  }
): Promise<IssuedSession> {
  const token = bearerTokenFrom(input.authorization);
  const tokenHash = hashSessionToken(token);
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const current = await client.query<{ id: string; user_id: string }>(
      `SELECT id, user_id
         FROM auth_sessions
        WHERE token_hash = $1
          AND revoked_at IS NULL
          AND expires_at > clock_timestamp()
        FOR UPDATE`,
      [tokenHash]
    );
    const row = current.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      throw new AuthenticationError();
    }

    await client.query(
      `UPDATE auth_sessions SET revoked_at = clock_timestamp() WHERE id = $1`,
      [row.id]
    );
    const issued = await issueSession(client, {
      userId: row.user_id,
      ttlSeconds: input.ttlSeconds,
      userAgent: input.userAgent ?? null,
      ip: input.ip ?? null,
      rotatedFrom: row.id,
    });
    await client.query("COMMIT");
    committed = true;
    return issued;
  } catch (error) {
    if (!committed) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep the original failure.
      }
    }
    throw error;
  } finally {
    client.release();
  }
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

export function normalizeHandle(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("handle must be a string");
  }
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9_]{3,32}$/.test(normalized)) {
    throw new ValidationError(
      "handle must be 3-32 characters using lowercase letters, digits, or underscore"
    );
  }
  return normalized;
}

export function validatePassword(
  value: unknown,
  minLength: number
): string {
  if (typeof value !== "string") {
    throw new PasswordPolicyError("password must be a string");
  }
  if (value.length < minLength) {
    throw new PasswordPolicyError(
      `password must be at least ${minLength} characters`
    );
  }
  if (value.length > 128) {
    throw new PasswordPolicyError("password must be at most 128 characters");
  }
  if (value.includes("\u0000")) {
    throw new PasswordPolicyError("password must not contain a NUL character");
  }
  return value;
}

export async function hashPassword(password: string): Promise<string> {
  return hashArgon2(password, ARGON2_OPTIONS);
}

export async function verifyPassword(
  passwordHash: string,
  password: string
): Promise<boolean> {
  try {
    return await verifyArgon2(passwordHash, password);
  } catch {
    return false;
  }
}

export function validateDateOfBirth(
  value: string | null | undefined
): string | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ValidationError("dateOfBirth must be YYYY-MM-DD");
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new ValidationError("dateOfBirth must be a real calendar date");
  }
  if (parsed.getTime() > Date.now()) {
    throw new ValidationError("dateOfBirth cannot be in the future");
  }
  return value;
}

export interface SignupInput {
  handle: string;
  password: string;
  residencyCountry?: string;
  residencyRegion?: string | null;
  dateOfBirth?: string | null;
  ttlSeconds: number;
  passwordMinLength?: number;
  userAgent?: string | null;
  ip?: string | null;
}

export interface SignupResult {
  user: { id: string; handle: string };
  profile: UserProfile;
  session: IssuedSession;
}

/**
 * Create a first-party account. The account starts unverified: creating a
 * profile never grants trading permission. Password hashing happens before the
 * transaction so the database lock is not held during Argon2.
 */
export async function signup(
  pool: Pool,
  input: SignupInput
): Promise<SignupResult> {
  const handle = normalizeHandle(input.handle);
  const password = validatePassword(
    input.password,
    input.passwordMinLength ?? 12
  );
  const residencyCountry = normalizeCountryCode(
    input.residencyCountry ?? "US",
    "residencyCountry"
  );
  const residencyRegion = normalizeRegionCode(
    input.residencyRegion,
    residencyCountry,
    "residencyRegion"
  );
  const dateOfBirth = validateDateOfBirth(input.dateOfBirth);
  const passwordHash = await hashPassword(password);
  const userId = randomUUID();
  const availableAccountId = randomUUID();
  const reservedAccountId = randomUUID();

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO users (id, handle) VALUES ($1, $2)", [
      userId,
      handle,
    ]);
    await client.query(
      `INSERT INTO user_credentials (user_id, password_hash)
       VALUES ($1, $2)`,
      [userId, passwordHash]
    );
    await client.query(
      `UPDATE user_profiles
          SET residency_country = $2,
              residency_region = $3,
              date_of_birth = $4::date
        WHERE user_id = $1`,
      [userId, residencyCountry, residencyRegion, dateOfBirth ?? null]
    );
    await client.query(
      `INSERT INTO accounts (id, account_type, user_id)
       VALUES ($1, 'user_cash_available', $3),
              ($2, 'user_cash_reserved', $3)`,
      [availableAccountId, reservedAccountId, userId]
    );
    const session = await issueSession(client, {
      userId,
      ttlSeconds: input.ttlSeconds,
      userAgent: input.userAgent ?? null,
      ip: input.ip ?? null,
    });
    const profile = await getProfile(client, userId);
    await client.query("COMMIT");
    committed = true;
    return { user: { id: userId, handle }, profile, session };
  } catch (error) {
    if (!committed) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep the original failure.
      }
    }
    const code = (error as { code?: string }).code;
    if (code === "23505") {
      throw new HandleTakenError();
    }
    throw error;
  } finally {
    client.release();
  }
}

export interface LoginInput {
  handle: string;
  password: string;
  ttlSeconds: number;
  maxFailures?: number;
  lockoutSeconds?: number;
  userAgent?: string | null;
  ip?: string | null;
}

export interface LoginResult {
  user: { id: string; handle: string };
  profile: UserProfile;
  session: IssuedSession;
}

/**
 * Verify a password and issue a session. Unknown handles, wrong passwords,
 * and locked accounts all return the same generic error. A row lock makes the
 * lockout counter correct under concurrent attempts.
 */
export async function login(
  pool: Pool,
  input: LoginInput
): Promise<LoginResult> {
  const handle = normalizeHandle(input.handle);
  if (
    typeof input.password !== "string" ||
    input.password.length === 0 ||
    input.password.length > 128
  ) {
    throw new InvalidCredentialsError();
  }
  const maxFailures = input.maxFailures ?? 5;
  const lockoutSeconds = input.lockoutSeconds ?? 900;
  if (!Number.isInteger(maxFailures) || maxFailures < 1) {
    throw new ValidationError("maxFailures must be a positive integer");
  }
  if (!Number.isInteger(lockoutSeconds) || lockoutSeconds < 1) {
    throw new ValidationError("lockoutSeconds must be a positive integer");
  }

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const credentials = await client.query<{
      user_id: string;
      handle: string;
      password_hash: string;
      failed_login_attempts: number;
      locked_until: Date | null;
    }>(
      `SELECT u.id AS user_id, u.handle, c.password_hash,
              c.failed_login_attempts, c.locked_until
         FROM users u
         JOIN user_credentials c ON c.user_id = u.id
        WHERE u.handle = $1
        FOR UPDATE OF c`,
      [handle]
    );
    const row = credentials.rows[0];
    if (!row) {
      // Equalize the unknown-handle path against a real Argon2 verification.
      await verifyPassword(DUMMY_PASSWORD_HASH, input.password);
      await client.query("ROLLBACK");
      throw new InvalidCredentialsError();
    }

    const now = new Date(
      (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now"))
        .rows[0]!.now
    );
    if (row.locked_until !== null && row.locked_until > now) {
      await verifyPassword(row.password_hash, input.password);
      await client.query("ROLLBACK");
      throw new InvalidCredentialsError();
    }

    const attempts = row.locked_until === null ? row.failed_login_attempts : 0;
    const valid = await verifyPassword(row.password_hash, input.password);
    if (!valid) {
      const failed = attempts + 1;
      const lockedUntil =
        failed >= maxFailures
          ? new Date(now.getTime() + lockoutSeconds * 1000)
          : null;
      await client.query(
        `UPDATE user_credentials
            SET failed_login_attempts = $2,
                locked_until = $3,
                last_failed_at = clock_timestamp()
          WHERE user_id = $1`,
        [row.user_id, failed, lockedUntil]
      );
      await client.query("COMMIT");
      committed = true;
      throw new InvalidCredentialsError();
    }

    await client.query(
      `UPDATE user_credentials
          SET failed_login_attempts = 0,
              locked_until = NULL,
              last_login_at = clock_timestamp()
        WHERE user_id = $1`,
      [row.user_id]
    );
    const session = await issueSession(client, {
      userId: row.user_id,
      ttlSeconds: input.ttlSeconds,
      userAgent: input.userAgent ?? null,
      ip: input.ip ?? null,
    });
    const profile = await getProfile(client, row.user_id);
    await client.query("COMMIT");
    committed = true;
    return {
      user: { id: row.user_id, handle: row.handle },
      profile,
      session,
    };
  } catch (error) {
    if (!committed) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep the original failure.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function getProfile(
  db: Pool | PoolClient,
  userId: string
): Promise<UserProfile> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const result = await db.query<ProfileRow>(
    `SELECT user_id, residency_country, residency_region, kyc_status,
            kyc_verified_at, date_of_birth, withdrawal_status,
            daily_trade_limit_cents, created_at, updated_at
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
  residencyRegion?: string | null;
  dateOfBirth?: string | null;
}

/**
 * Self-service fields do not include KYC status or limits. A residency change
 * (country or region) invalidates KYC: otherwise a verified user could move to
 * a new jurisdiction without any review.
 */
export async function updateSelfProfile(
  db: Pool,
  userId: string,
  input: SelfProfileUpdate
): Promise<UserProfile> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  if (
    input.residencyCountry === undefined &&
    input.residencyRegion === undefined &&
    input.dateOfBirth === undefined
  ) {
    throw new ValidationError("At least one profile field is required");
  }

  const current = await getProfile(db, userId);
  const residencyCountry =
    input.residencyCountry === undefined
      ? current.residencyCountry
      : normalizeCountryCode(input.residencyCountry, "residencyCountry");
  const countryChanged = residencyCountry !== current.residencyCountry;

  let residencyRegion: string | null;
  if (input.residencyRegion === undefined) {
    residencyRegion = countryChanged ? null : current.residencyRegion;
  } else {
    residencyRegion = normalizeRegionCode(
      input.residencyRegion,
      residencyCountry,
      "residencyRegion"
    );
  }
  const regionChanged = residencyRegion !== current.residencyRegion;
  const dateOfBirth = validateDateOfBirth(input.dateOfBirth);

  const result = await db.query<ProfileRow>(
    `UPDATE user_profiles
        SET residency_country = $2,
            residency_region = $3,
            date_of_birth = CASE WHEN $4::boolean THEN $5::date ELSE date_of_birth END,
            kyc_status = CASE
              WHEN $6::boolean THEN 'unverified'::kyc_status
              ELSE kyc_status
            END,
            kyc_verified_at = CASE
              WHEN $6::boolean THEN NULL
              ELSE kyc_verified_at
            END
      WHERE user_id = $1
      RETURNING user_id, residency_country, residency_region, kyc_status,
                kyc_verified_at, date_of_birth, withdrawal_status,
                daily_trade_limit_cents, created_at, updated_at`,
    [
      userId,
      residencyCountry,
      residencyRegion,
      dateOfBirth !== undefined,
      dateOfBirth ?? null,
      countryChanged || regionChanged,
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
  residencyRegion?: string | null;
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

  const current = await getProfile(db, input.userId);
  const residencyCountry =
    input.residencyCountry === undefined
      ? current.residencyCountry
      : normalizeCountryCode(input.residencyCountry, "residencyCountry");
  const countryChanged = residencyCountry !== current.residencyCountry;

  let residencyRegion: string | null;
  if (input.residencyRegion === undefined) {
    residencyRegion = countryChanged ? null : current.residencyRegion;
  } else {
    residencyRegion = normalizeRegionCode(
      input.residencyRegion,
      residencyCountry,
      "residencyRegion"
    );
  }

  const result = await db.query<ProfileRow>(
    `UPDATE user_profiles
        SET kyc_status = $2,
            kyc_verified_at = CASE
              WHEN $2::kyc_status = 'verified' THEN clock_timestamp()
              ELSE NULL
            END,
            residency_country = $3,
            residency_region = $4
      WHERE user_id = $1
      RETURNING user_id, residency_country, residency_region, kyc_status,
                kyc_verified_at, date_of_birth, withdrawal_status,
                daily_trade_limit_cents, created_at, updated_at`,
    [input.userId, input.kycStatus, residencyCountry, residencyRegion]
  );

  const row = result.rows[0];
  if (!row) {
    throw new ActorNotFoundError();
  }
  return profileView(row);
}

/**
 * Parse the optional trusted country and region headers. Location is used only
 * when the server is explicitly configured with the header names; a missing
 * country disables the region as well.
 */
export function locationFromHeaders(
  countryValue: string | string[] | undefined,
  countryHeader: string | null,
  regionValue: string | string[] | undefined,
  regionHeader: string | null
): { country: string | null; region: string | null } {
  if (!countryHeader || countryValue === undefined) {
    return { country: null, region: null };
  }
  const rawCountry = Array.isArray(countryValue) ? countryValue[0] : countryValue;
  const country = normalizeCountryCode(rawCountry, countryHeader);
  if (!regionHeader || regionValue === undefined) {
    return { country, region: null };
  }
  const rawRegion = Array.isArray(regionValue) ? regionValue[0] : regionValue;
  return {
    country,
    region: normalizeRegionCode(rawRegion, country, regionHeader),
  };
}
