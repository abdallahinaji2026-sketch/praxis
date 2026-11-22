import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  closeMarket,
  type CloseMarketResult,
  type Resolution,
  type SettlementView,
} from "../src/market.js";
import {
  finalizeResolution,
  proposeResolution,
} from "../src/lifecycle.js";
import { SYSTEM_USER_ID } from "./helpers.js";

export const RESOLVER_BOT_ID = "00000000-0000-0000-0000-000000000003";
export const MARKET_CREATOR_BOT_ID = "00000000-0000-0000-0000-000000000004";
export const DISPUTE_REVIEWER_BOT_ID = "00000000-0000-0000-0000-000000000005";

/** A time comfortably past any default dispute window. */
export function afterDisputeWindow(extraMs = 7 * 24 * 60 * 60 * 1000): Date {
  return new Date(Date.now() + extraMs);
}

/** Owner-only in production; tests use the owner pool to assign roles. */
export async function grantRole(
  ownerPool: Pool,
  userId: string,
  role: "market_creator" | "resolver" | "dispute_reviewer" | "compliance"
): Promise<void> {
  await ownerPool.query(
    `INSERT INTO admin_roles (user_id, role)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [userId, role]
  );
}

export interface SettleOutcomeOptions {
  outcome: Resolution;
  finalizeKey?: string;
  finalizeAt?: Date;
  actorId?: string;
}

export interface SettleOutcomeResult {
  close: CloseMarketResult;
  proposalId: string;
  settlement: SettlementView;
  status: "resolved" | "voided";
  resolution: Resolution;
  replayed: boolean;
}

/**
 * Drive the M2 fixture market through the M3 lifecycle:
 * close -> propose -> finalize. Settlement itself still calls the M2 engine.
 */
export async function closeProposeFinalize(
  pool: Pool,
  marketId: string,
  options: SettleOutcomeOptions
): Promise<SettleOutcomeResult> {
  const actorId = options.actorId ?? RESOLVER_BOT_ID;

  const closed = await closeMarket(pool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: randomUUID(),
    marketId,
  });

  const proposal = await proposeResolution(pool, {
    actorId,
    idempotencyKey: randomUUID(),
    marketId,
    outcome: options.outcome,
    evidenceUrl: "https://example.com/resolution-evidence",
    notes: `Test resolution: ${options.outcome}`,
  });

  const finalized = await finalizeResolution(pool, {
    actorId,
    idempotencyKey: options.finalizeKey ?? randomUUID(),
    marketId,
    effectiveNow: options.finalizeAt ?? afterDisputeWindow(),
  });

  return {
    close: closed.result,
    proposalId: proposal.result.proposal.id,
    settlement: finalized.result.settlement,
    status: finalized.result.status,
    resolution: finalized.result.resolution,
    replayed: finalized.replayed,
  };
}
