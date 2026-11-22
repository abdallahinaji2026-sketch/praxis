import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
export const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";
export const RESOLVER_BOT_ID = "00000000-0000-0000-0000-000000000003";
export const MARKET_CREATOR_BOT_ID = "00000000-0000-0000-0000-000000000004";
export const DISPUTE_REVIEWER_BOT_ID = "00000000-0000-0000-0000-000000000005";

export type AdminRole =
  | "market_creator"
  | "resolver"
  | "dispute_reviewer"
  | "compliance"
  | "system";

export type AdminAction =
  | "market.create"
  | "market.spec.update"
  | "market.open"
  | "market.auto_close"
  | "market.close"
  | "resolution.propose"
  | "resolution.finalize"
  | "dispute.decide"
  | "dispute.auto_reject"
  | "market.timeout_void"
  | "market.emergency_void"
  | "admin_role.grant"
  | "admin_role.revoke";

export type PublicLogEventType =
  | "market_opened"
  | "market_closed"
  | "resolution_proposed"
  | "dispute_opened"
  | "dispute_rejected"
  | "dispute_upheld"
  | "dispute_auto_rejected"
  | "market_resolved"
  | "market_voided"
  | "settlement_completed";

export interface PublicLogActor {
  kind: "admin" | "participant" | "system";
  actorId: string | null;
  actorRole: AdminRole | null;
}

export interface PublicLogEntry {
  id: string;
  market_id: string;
  sequence: string;
  event_type: PublicLogEventType;
  actor_kind: "admin" | "participant" | "system";
  actor_id: string | null;
  actor_role: AdminRole | null;
  payload: Record<string, unknown>;
  previous_hash: string;
  entry_hash: string;
  created_at: Date;
}

export async function setAdminContext(
  client: PoolClient,
  actorId: string,
  role: AdminRole,
  action: AdminAction
): Promise<void> {
  await client.query("SELECT set_admin_context($1, $2, $3)", [
    actorId,
    role,
    action,
  ]);
}

export async function getAdminRole(
  client: Db,
  userId: string
): Promise<AdminRole | null> {
  if (userId === SYSTEM_USER_ID) {
    return "system";
  }
  const result = await client.query<{ role: AdminRole }>(
    `SELECT role
       FROM admin_roles
      WHERE user_id = $1
      ORDER BY CASE role
        WHEN 'market_creator' THEN 1
        WHEN 'resolver' THEN 2
        WHEN 'dispute_reviewer' THEN 3
        ELSE 4
      END
      LIMIT 1`,
    [userId]
  );
  return result.rows[0]?.role ?? null;
}

/**
 * Every role held by one actor. Admin read routes check the whole set against
 * a per-route allow-list, so an actor with multiple roles is not reduced to a
 * single priority role. The system actor is implicitly allowed everywhere.
 */
export async function getAdminRoles(
  db: Db,
  userId: string
): Promise<AdminRole[]> {
  if (userId === SYSTEM_USER_ID) {
    return ["system"];
  }
  const result = await db.query<{ role: AdminRole }>(
    `SELECT role FROM admin_roles WHERE user_id = $1 ORDER BY role`,
    [userId]
  );
  return result.rows.map((row) => row.role);
}

export async function appendPublicLog(
  client: PoolClient,
  input: {
    marketId: string;
    eventType: PublicLogEventType;
    actor: PublicLogActor;
    payload: Record<string, unknown>;
  }
): Promise<PublicLogEntry> {
  const result = await client.query<PublicLogEntry>(
    `SELECT * FROM append_public_log($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      input.marketId,
      input.eventType,
      input.actor.kind,
      input.actor.actorId,
      input.actor.actorRole,
      JSON.stringify(input.payload),
    ]
  );
  const entry = result.rows[0];
  if (!entry) {
    throw new Error("append_public_log returned no row");
  }
  return entry;
}

export function adminActor(
  actorId: string,
  role: Exclude<AdminRole, "system">
): PublicLogActor {
  return { kind: "admin", actorId, actorRole: role };
}

export function systemActor(): PublicLogActor {
  return { kind: "system", actorId: SYSTEM_USER_ID, actorRole: "system" };
}

export function participantActor(): PublicLogActor {
  return { kind: "participant", actorId: null, actorRole: null };
}
