import { pathToFileURL } from "node:url";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  AccountNotFoundError,
  LedgerError,
  ValidationError,
  getAccountBalance,
  postLedgerTransaction,
  reverseLedgerTransaction,
  type Currency,
  type LedgerTransactionType,
} from "./ledger.js";
import {
  cancelOrder,
  closeMarket,
  getOrderBook,
  getPositions,
  getTrades,
  placeOrder,
  type MarketSpecInput,
  type Outcome,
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
  getPublicLog,
  openDispute,
  openMarket,
  proposeResolution,
  startTickLoop,
  updateMarketSpec,
  verifyPublicLog,
} from "./lifecycle.js";
import { reconcile } from "./reconcile.js";
import { createPool } from "./db.js";
import { loadConfig } from "./config.js";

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

export interface ServerOptions {
  pool: Pool;
  logger?: boolean;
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
  const app = Fastify({ logger: options.logger ?? false });

  app.get("/health", async () => ({ status: "ok", currency: "PLAY" }));

  app.post("/v1/ledger/faucet-grants", async (request, reply) => {
    const body = bodyObject(request.body);
    const userId = requiredString(body.userId, "userId");
    const amountCents = parseCents(body.amountCents, "amountCents");
    if (amountCents <= 0n) {
      throw new ValidationError("amountCents must be positive");
    }

    const actorId =
      body.actorId === undefined ? SYSTEM_USER_ID : requiredString(body.actorId, "actorId");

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

    const result = await postLedgerTransaction(pool, {
      actorId,
      idempotencyKey: idempotencyKeyFrom(request.headers),
      operation: "faucet.grant",
      path: "/v1/ledger/faucet-grants",
      txType: "faucet_grant",
      currency: "PLAY",
      entries: [
        { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -amountCents },
        { accountId: account.id, amountCents },
      ],
    });

    return reply.status(result.replayed ? 200 : 201).send(result);
  });

  app.post("/v1/ledger/transactions", async (request, reply) => {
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
      actorId: requiredString(body.actorId, "actorId"),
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
    const body = bodyObject(request.body);

    const result = await reverseLedgerTransaction(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      operation: "ledger.reverse",
      path: "/v1/ledger/reversals",
      transactionId: requiredString(body.transactionId, "transactionId"),
    });

    return reply.status(result.replayed ? 200 : 201).send(result);
  });

  app.get("/v1/accounts/:accountId/balance", async (request, reply) => {
    const { accountId } = request.params as { accountId: string };
    const balance = await getAccountBalance(pool, accountId);
    if (!balance) {
      return reply.status(404).send({ error: "account_not_found", message: "Account not found" });
    }
    return balance;
  });

  app.post("/v1/markets", async (request, reply) => {
    const body = bodyObject(request.body);
    const symbol = requiredString(body.symbol, "symbol");
    const takerFeeBps =
      body.takerFeeBps === undefined ? undefined : Number(body.takerFeeBps);
    const actorId =
      body.actorId === undefined ? undefined : requiredString(body.actorId, "actorId");
    const spec =
      body.spec === undefined ? undefined : specFromBody(body.spec);

    const market = await createOpenMarket(pool, {
      symbol,
      takerFeeBps,
      actorId,
      spec,
    });

    return reply.status(201).send(market);
  });

  app.post("/v1/markets/drafts", async (request, reply) => {
    const body = bodyObject(request.body);
    const symbol = requiredString(body.symbol, "symbol");
    const takerFeeBps =
      body.takerFeeBps === undefined ? undefined : Number(body.takerFeeBps);
    const actorId =
      body.actorId === undefined ? undefined : requiredString(body.actorId, "actorId");
    const spec =
      body.spec === undefined ? undefined : specFromBody(body.spec);

    const market = await createDraftMarket(pool, {
      symbol,
      takerFeeBps,
      actorId,
      spec,
    });

    return reply.status(201).send(market);
  });

  app.patch("/v1/markets/:marketId/spec", async (request) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);
    const spec = await updateMarketSpec(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      marketId,
      spec: specFromBody(body.spec),
    });
    return { status: "draft", spec };
  });

  app.post("/v1/markets/:marketId/open", async (request) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);
    return openMarket(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      marketId,
    });
  });

  app.get("/v1/markets/:marketId/lifecycle", async (request) => {
    const { marketId } = request.params as { marketId: string };
    return getMarketLifecycle(pool, marketId);
  });

  app.get("/v1/markets/:marketId/log", async (request) => {
    const { marketId } = request.params as { marketId: string };
    const { afterSequence } = request.query as { afterSequence?: string };
    return {
      entries: await getPublicLog(pool, marketId, {
        afterSequence: afterSequence === undefined ? 0 : Number(afterSequence),
      }),
    };
  });

  app.get("/v1/markets/:marketId/log/verify", async (request) => {
    const { marketId } = request.params as { marketId: string };
    return verifyPublicLog(pool, marketId);
  });

  app.post("/v1/orders", async (request, reply) => {
    const body = bodyObject(request.body);

    const { result, replayed } = await placeOrder(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId: requiredString(body.marketId, "marketId"),
      side: sideFrom(body.side),
      outcome: outcomeFrom(body.outcome),
      priceCents: parsePriceCents(body.priceCents),
      quantity: parsePositiveInteger(body.quantity, "quantity"),
    });

    return reply.status(replayed ? 200 : 201).send(result);
  });

  app.post("/v1/orders/:orderId/cancel", async (request, reply) => {
    const { orderId } = request.params as { orderId: string };
    const body = bodyObject(request.body);

    const { result, replayed } = await cancelOrder(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      orderId,
    });

    return reply.status(200).send(result);
  });

  app.post("/v1/markets/:marketId/close", async (request, reply) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result, replayed } = await closeMarket(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
    });

    return reply.status(replayed ? 200 : 200).send(result);
  });

  app.post("/v1/markets/:marketId/proposals", async (request, reply) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result, replayed } = await proposeResolution(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      outcome: resolutionFrom(body.outcome),
      evidenceUrl: requiredString(body.evidenceUrl, "evidenceUrl"),
      notes: requiredString(body.notes, "notes"),
    });

    return reply.status(replayed ? 200 : 201).send(result);
  });

  app.post("/v1/markets/:marketId/disputes", async (request, reply) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result, replayed } = await openDispute(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      reason: requiredString(body.reason, "reason"),
    });

    return reply.status(replayed ? 200 : 201).send(result);
  });

  app.post("/v1/markets/:marketId/disputes/decision", async (request) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);
    const decision = body.decision;
    if (decision !== "upheld" && decision !== "rejected") {
      throw new ValidationError("decision must be upheld or rejected");
    }

    const { result } = await decideDispute(pool, {
      actorId: requiredString(body.actorId, "actorId"),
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
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    // A caller-supplied `now` is deliberately ignored. Production finalization
    // and the tick scheduler use the database clock only.
    const { result } = await finalizeResolution(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
    });

    return result;
  });

  app.post("/v1/markets/:marketId/void", async (request) => {
    const { marketId } = request.params as { marketId: string };
    const body = bodyObject(request.body);

    const { result } = await emergencyVoid(pool, {
      actorId: requiredString(body.actorId, "actorId"),
      idempotencyKey: idempotencyKeyFrom(request.headers),
      marketId,
      reason: requiredString(body.reason, "reason"),
    });

    return result;
  });

  app.get("/v1/markets/:marketId/book", async (request) => {
    const { marketId } = request.params as { marketId: string };
    return getOrderBook(pool, marketId);
  });

  app.get("/v1/markets/:marketId/positions", async (request) => {
    const { marketId } = request.params as { marketId: string };
    const { userId } = request.query as { userId?: string };
    return {
      positions: await getPositions(pool, marketId, userId),
    };
  });

  app.get("/v1/markets/:marketId/trades", async (request) => {
    const { marketId } = request.params as { marketId: string };
    return {
      trades: await getTrades(pool, marketId),
    };
  });

  app.get("/v1/reconciliation", async (_request, reply) => {
    const report = await reconcile(pool);
    return reply.status(report.ok ? 200 : 409).send(report);
  });

  app.setErrorHandler((error, request, reply) => {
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
  const app = buildServer({ pool, logger: true });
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
