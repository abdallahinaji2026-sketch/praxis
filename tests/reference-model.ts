/**
 * Independent reference model for M2 fuzz tests.
 *
 * Deliberately plain: arrays, objects, integers. It does not import the
 * engine, the database, or any production helper. Every rule is spelled out
 * here a second time so a bug in the engine cannot hide by sharing code.
 */

export type RefSide = "buy" | "sell";
export type RefOutcome = "YES" | "NO";
export type RefResolution = "YES" | "NO" | "VOID";
export type RefOrderStatus = "open" | "partially_filled" | "filled" | "cancelled";

export interface RefUser {
  id: string;
  available: number;
  reserved: number;
  yes: number;
  no: number;
}

export interface RefOrder {
  id: number;
  sequence: number;
  userId: string;
  side: RefSide;
  outcome: RefOutcome;
  price: number;
  quantity: number;
  filled: number;
  remaining: number;
  feeBps: number;
  feeBuffer: number;
  reservedCents: number;
  reservedShares: number;
  status: RefOrderStatus;
}

export interface RefTrade {
  kind: "transfer" | "mint";
  quantity: number;
  takerOrderId: number;
  makerOrderId: number;
  takerPrice: number;
  makerPrice: number;
  fee: number;
}

export interface RefEvent {
  type: "placed" | "filled" | "cancelled" | "self_trade_cancelled";
  orderId: number;
  relatedOrderId?: number;
  quantity?: number;
}

export interface RefSettlement {
  resolution: RefResolution;
  settlementPrice: number;
  totalPairs: number;
  totalPayout: number;
}

export interface RefPlaceResult {
  order: RefOrder;
  trades: RefTrade[];
  selfTradeCancellations: number[];
}

export interface RefQuoteFill {
  kind: "transfer" | "mint";
  price: number;
  quantity: number;
  fee: number;
}

export interface RefQuote {
  fills: RefQuoteFill[];
  selfTradeCancellations: Array<{ orderId: number; quantity: number }>;
  filledQuantity: number;
  unfilledQuantity: number;
  takerPrincipalCents: number;
  takerFeeCents: number;
  netCashCents: number;
  requiredAvailableCents: number;
  requiredFreeShares: number;
}

function feeBufferFor(feeBps: number): number {
  return Math.ceil(feeBps / 400);
}

export function referenceFee(quantity: number, price: number, feeBps: number): number {
  return Math.ceil((feeBps * quantity * price * (100 - price)) / 1_000_000);
}

function copyOrder(order: RefOrder): RefOrder {
  return { ...order };
}

function statusFor(filled: number, remaining: number): RefOrderStatus {
  if (remaining === 0) return "filled";
  if (filled > 0) return "partially_filled";
  return "open";
}

export class ReferenceMarket {
  readonly users = new Map<string, RefUser>();
  readonly orders: RefOrder[] = [];
  readonly trades: RefTrade[] = [];
  readonly events: RefEvent[] = [];
  collateral = 0;
  fees = 0;
  status: "open" | "closed" | "resolved" | "voided" = "open";
  settlement: RefSettlement | null = null;
  private nextOrderId = 1;

  constructor(
    users: Array<{ id: string; available: number; yes?: number; no?: number }>,
    readonly marketFeeBps = 700
  ) {
    for (const user of users) {
      this.users.set(user.id, {
        id: user.id,
        available: user.available,
        reserved: 0,
        yes: user.yes ?? 0,
        no: user.no ?? 0,
      });
    }
  }

  private user(id: string): RefUser {
    const user = this.users.get(id);
    if (!user) throw new Error(`unknown user ${id}`);
    return user;
  }

  private openOrders(): RefOrder[] {
    return this.orders.filter(
      (order) => order.status === "open" || order.status === "partially_filled"
    );
  }

  private freeShares(userId: string, outcome: RefOutcome): number {
    const position = outcome === "YES" ? this.user(userId).yes : this.user(userId).no;
    const reserved = this.openOrders()
      .filter(
        (order) =>
          order.userId === userId &&
          order.side === "sell" &&
          order.outcome === outcome
      )
      .reduce((sum, order) => sum + order.reservedShares, 0);
    return position - reserved;
  }

  place(
    userId: string,
    side: RefSide,
    outcome: RefOutcome,
    price: number,
    quantity: number,
    feeBps = this.marketFeeBps
  ): RefPlaceResult {
    if (this.status !== "open") throw new Error("market is not open");
    if (!Number.isInteger(price) || price < 1 || price > 99) {
      throw new Error("price out of range");
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error("quantity out of range");
    }

    const user = this.user(userId);
    const buffer = feeBufferFor(feeBps);

    if (side === "buy") {
      const reservation = quantity * (price + buffer);
      if (user.available < reservation) throw new Error("insufficient cash");
    } else if (this.freeShares(userId, outcome) < quantity) {
      throw new Error("insufficient shares");
    }

    const order: RefOrder = {
      id: this.nextOrderId++,
      sequence: this.nextOrderId - 1,
      userId,
      side,
      outcome,
      price,
      quantity,
      filled: 0,
      remaining: quantity,
      feeBps,
      feeBuffer: buffer,
      reservedCents: 0,
      reservedShares: 0,
      status: "open",
    };

    if (side === "buy") {
      const reservation = quantity * (price + buffer);
      user.available -= reservation;
      user.reserved += reservation;
      order.reservedCents = reservation;
    } else {
      order.reservedShares = quantity;
    }

    this.orders.push(order);
    this.events.push({ type: "placed", orderId: order.id });

    const tradesBefore = this.trades.length;
    const selfTradeCancellations: number[] = [];
    this.match(order, selfTradeCancellations);

    return {
      order: copyOrder(order),
      trades: this.trades.slice(tradesBefore).map((trade) => ({ ...trade })),
      selfTradeCancellations,
    };
  }

  private releaseBuy(order: RefOrder, quantity: number): void {
    const amount = quantity * (order.price + order.feeBuffer);
    const user = this.user(order.userId);
    user.reserved -= amount;
    user.available += amount;
    order.reservedCents -= amount;
  }

  private releaseSell(order: RefOrder, quantity: number): void {
    order.reservedShares -= quantity;
  }

  private releaseRemaining(order: RefOrder): void {
    if (order.side === "buy") {
      const amount = order.reservedCents;
      const user = this.user(order.userId);
      user.reserved -= amount;
      user.available += amount;
      order.reservedCents = 0;
    } else {
      order.reservedShares = 0;
    }
  }

  private bestTransfer(taker: RefOrder): RefOrder | null {
    const candidates = this.openOrders().filter((order) => {
      if (order.outcome !== taker.outcome) return false;
      if (taker.side === "buy") {
        return order.side === "sell" && order.price <= taker.price;
      }
      return order.side === "buy" && order.price >= taker.price;
    });

    candidates.sort((a, b) => {
      if (taker.side === "buy" && a.price !== b.price) return a.price - b.price;
      if (taker.side === "sell" && a.price !== b.price) return b.price - a.price;
      return a.sequence - b.sequence;
    });

    return candidates[0] ?? null;
  }

  private bestMint(taker: RefOrder): RefOrder | null {
    if (taker.side !== "buy") return null;

    const candidates = this.openOrders().filter((order) => {
      if (order.side !== "buy") return false;
      if (order.outcome === taker.outcome) return false;
      return 100 - order.price <= taker.price;
    });

    candidates.sort((a, b) => {
      const aEffective = 100 - a.price;
      const bEffective = 100 - b.price;
      if (aEffective !== bEffective) return aEffective - bEffective;
      return a.sequence - b.sequence;
    });

    return candidates[0] ?? null;
  }

  private match(taker: RefOrder, selfTradeCancellations: number[]): void {
    while (true) {
      const transfer = this.bestTransfer(taker);
      const mint = this.bestMint(taker);

      let maker: RefOrder | null = null;
      let kind: "transfer" | "mint" = "transfer";

      if (transfer && mint) {
        const transferPrice = transfer.price;
        const mintPrice = 100 - mint.price;
        if (mintPrice < transferPrice) {
          maker = mint;
          kind = "mint";
        } else if (transferPrice < mintPrice) {
          maker = transfer;
          kind = "transfer";
        } else if (mint.sequence < transfer.sequence) {
          maker = mint;
          kind = "mint";
        } else {
          maker = transfer;
          kind = "transfer";
        }
      } else if (transfer) {
        maker = transfer;
        kind = "transfer";
      } else if (mint) {
        maker = mint;
        kind = "mint";
      } else {
        return;
      }

      if (maker.userId === taker.userId) {
        const cancelledQuantity = maker.remaining;
        this.releaseRemaining(maker);
        maker.status = "cancelled";
        selfTradeCancellations.push(maker.id);
        this.events.push({
          type: "self_trade_cancelled",
          orderId: maker.id,
          relatedOrderId: taker.id,
          quantity: cancelledQuantity,
        });
        continue;
      }

      const quantity = Math.min(taker.remaining, maker.remaining);
      const takerPrice = kind === "transfer" ? maker.price : 100 - maker.price;
      const makerPrice = maker.price;

      if (taker.side === "buy") this.releaseBuy(taker, quantity);
      else this.releaseSell(taker, quantity);

      if (maker.side === "buy") this.releaseBuy(maker, quantity);
      else this.releaseSell(maker, quantity);

      const takerUser = this.user(taker.userId);
      const makerUser = this.user(maker.userId);

      if (kind === "transfer") {
        const buyer = taker.side === "buy" ? takerUser : makerUser;
        const seller = taker.side === "sell" ? takerUser : makerUser;
        const amount = takerPrice * quantity;
        buyer.available -= amount;
        seller.available += amount;
        if (taker.side === "buy") {
          buyer.yes = taker.outcome === "YES" ? buyer.yes + quantity : buyer.yes;
          buyer.no = taker.outcome === "NO" ? buyer.no + quantity : buyer.no;
          seller.yes = maker.outcome === "YES" ? seller.yes - quantity : seller.yes;
          seller.no = maker.outcome === "NO" ? seller.no - quantity : seller.no;
        } else {
          seller.yes = taker.outcome === "YES" ? seller.yes - quantity : seller.yes;
          seller.no = taker.outcome === "NO" ? seller.no - quantity : seller.no;
          buyer.yes = maker.outcome === "YES" ? buyer.yes + quantity : buyer.yes;
          buyer.no = maker.outcome === "NO" ? buyer.no + quantity : buyer.no;
        }
      } else {
        takerUser.available -= takerPrice * quantity;
        makerUser.available -= makerPrice * quantity;
        this.collateral += 100 * quantity;
        if (taker.outcome === "YES") takerUser.yes += quantity;
        else takerUser.no += quantity;
        if (maker.outcome === "YES") makerUser.yes += quantity;
        else makerUser.no += quantity;
      }

      const fee = referenceFee(quantity, takerPrice, taker.feeBps);
      takerUser.available -= fee;
      this.fees += fee;

      for (const order of [taker, maker]) {
        order.filled += quantity;
        order.remaining -= quantity;
        order.status = statusFor(order.filled, order.remaining);
      }

      this.trades.push({
        kind,
        quantity,
        takerOrderId: taker.id,
        makerOrderId: maker.id,
        takerPrice,
        makerPrice,
        fee,
      });
      this.events.push({
        type: "filled",
        orderId: taker.id,
        relatedOrderId: maker.id,
        quantity,
      });

      if (taker.remaining === 0) return;
    }
  }

  /**
   * Non-mutating quote. It performs the same maker selection and fee
   * arithmetic as `place`, but never touches users, orders, trades, events,
   * collateral, or fees. It is written independently of the production code.
   */
  quote(
    userId: string,
    side: RefSide,
    outcome: RefOutcome,
    price: number,
    quantity: number,
    feeBps = this.marketFeeBps
  ): RefQuote {
    if (this.status !== "open") throw new Error("market is not open");
    if (!Number.isInteger(price) || price < 1 || price > 99) {
      throw new Error("price out of range");
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error("quantity out of range");
    }
    this.user(userId);

    const working = this.openOrders().map(copyOrder);
    const buffer = feeBufferFor(feeBps);
    const fills: RefQuoteFill[] = [];
    const selfTradeCancellations: Array<{ orderId: number; quantity: number }> = [];
    let remaining = quantity;
    let principal = 0;
    let fees = 0;

    while (remaining > 0) {
      let maker: RefOrder | null = null;
      let kind: "transfer" | "mint" = "transfer";
      let effective = 0;

      for (const candidate of working) {
        if (
          candidate.status !== "open" &&
          candidate.status !== "partially_filled"
        ) {
          continue;
        }
        if (candidate.remaining <= 0) continue;

        let candidateKind: "transfer" | "mint";
        let candidateEffective: number;
        if (candidate.outcome === outcome) {
          if (side === "buy") {
            if (candidate.side !== "sell" || candidate.price > price) continue;
          } else if (candidate.side !== "buy" || candidate.price < price) {
            continue;
          }
          candidateKind = "transfer";
          candidateEffective = candidate.price;
        } else {
          if (side !== "buy" || candidate.side !== "buy") continue;
          candidateEffective = 100 - candidate.price;
          if (candidateEffective > price) continue;
          candidateKind = "mint";
        }

        if (
          maker === null ||
          candidateEffective < effective ||
          (candidateEffective === effective &&
            candidate.sequence < maker.sequence)
        ) {
          maker = candidate;
          kind = candidateKind;
          effective = candidateEffective;
        }
      }

      if (maker === null) break;

      if (maker.userId === userId) {
        selfTradeCancellations.push({
          orderId: maker.id,
          quantity: maker.remaining,
        });
        maker.remaining = 0;
        continue;
      }

      const filled = Math.min(remaining, maker.remaining);
      const fee = referenceFee(filled, effective, feeBps);
      fills.push({ kind, price: effective, quantity: filled, fee });
      principal += (side === "buy" ? -1 : 1) * effective * filled;
      fees += fee;
      remaining -= filled;
      maker.remaining -= filled;
    }

    return {
      fills,
      selfTradeCancellations,
      filledQuantity: quantity - remaining,
      unfilledQuantity: remaining,
      takerPrincipalCents: principal,
      takerFeeCents: fees,
      netCashCents: principal - fees,
      requiredAvailableCents: side === "buy" ? quantity * (price + buffer) : 0,
      requiredFreeShares: side === "sell" ? quantity : 0,
    };
  }

  cancel(orderId: number): void {
    const order = this.orders.find((candidate) => candidate.id === orderId);
    if (!order) throw new Error("unknown order");
    if (order.status === "filled") throw new Error("filled order cannot be cancelled");
    if (order.status === "cancelled") return;

    this.releaseRemaining(order);
    order.status = "cancelled";
    this.events.push({
      type: "cancelled",
      orderId: order.id,
      quantity: order.remaining,
    });
  }

  close(): void {
    if (this.status !== "open") return;
    for (const order of this.openOrders()) {
      this.releaseRemaining(order);
      order.status = "cancelled";
      this.events.push({
        type: "cancelled",
        orderId: order.id,
        quantity: order.remaining,
      });
    }
    this.status = "closed";
  }

  resolve(resolution: RefResolution, voidPrice?: number): RefSettlement {
    if (this.settlement) {
      if (this.settlement.resolution !== resolution) {
        throw new Error("market already resolved differently");
      }
      return { ...this.settlement };
    }
    if (this.status === "resolved") throw new Error("market already resolved");

    this.close();

    const settlementPrice =
      resolution === "YES" ? 100 : resolution === "NO" ? 0 : (voidPrice ?? -1);
    if (settlementPrice < 0 || settlementPrice > 100) {
      throw new Error("invalid settlement price");
    }

    let totalPayout = 0;
    let totalPairs = 0;
    for (const user of this.users.values()) {
      const payout = user.yes * settlementPrice + user.no * (100 - settlementPrice);
      totalPayout += payout;
      totalPairs += user.yes;
      user.available += payout;
      user.yes = 0;
      user.no = 0;
    }

    if (totalPayout !== this.collateral) {
      throw new Error("settlement would not clear collateral");
    }

    this.collateral = 0;
    this.status = resolution === "VOID" ? "voided" : "resolved";
    this.settlement = {
      resolution,
      settlementPrice,
      totalPairs,
      totalPayout,
    };
    return { ...this.settlement };
  }

  snapshot(): unknown {
    const orders = [...this.orders].sort((a, b) => a.sequence - b.sequence);
    const users = [...this.users.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((user) => ({
        id: user.id,
        available: user.available,
        reserved: user.reserved,
        yes: user.yes,
        no: user.no,
      }));

    return {
      users,
      orders: orders.map((order) => ({
        sequence: order.sequence,
        userId: order.userId,
        side: order.side,
        outcome: order.outcome,
        price: order.price,
        quantity: order.quantity,
        filled: order.filled,
        remaining: order.remaining,
        feeBps: order.feeBps,
        feeBuffer: order.feeBuffer,
        reservedCents: order.reservedCents,
        reservedShares: order.reservedShares,
        status: order.status,
      })),
      trades: this.trades.map((trade) => ({ ...trade })),
      events: this.events.map((event) => ({ ...event })),
      collateral: this.collateral,
      fees: this.fees,
      status: this.status,
      settlement: this.settlement ? { ...this.settlement } : null,
    };
  }
}
