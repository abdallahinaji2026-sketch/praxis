import { describe, expect, it } from "vitest";
import {
  formatAveragePriceCents,
  parsePlayAmountCents,
  parseWholeShares,
  ticketErrorMessage,
} from "../web/order-ticket.js";

describe("M6 order ticket money inputs", () => {
  it("parses PLAY amounts to exact cents without rounding", () => {
    expect(parsePlayAmountCents("10")).toBe("1000");
    expect(parsePlayAmountCents("10.5")).toBe("1050");
    expect(parsePlayAmountCents("0.01")).toBe("1");
    expect(parsePlayAmountCents("10.005")).toBeNull();
    expect(parsePlayAmountCents("1e2")).toBeNull();
    expect(parsePlayAmountCents("0")).toBeNull();
    expect(parsePlayAmountCents("92233720368547758.08")).toBeNull();
  });

  it("accepts only positive whole-share quantities within the database range", () => {
    expect(parseWholeShares("12")).toBe("12");
    expect(parseWholeShares("0")).toBeNull();
    expect(parseWholeShares("1.5")).toBeNull();
    expect(parseWholeShares("9223372036854775807")).toBe("9223372036854775807");
    expect(parseWholeShares("9223372036854775808")).toBeNull();
  });

  it("rounds the displayed average price to hundredths of a cent", () => {
    expect(formatAveragePriceCents("-508", "10")).toBe("50.80¢");
    expect(formatAveragePriceCents("2", "3")).toBe("0.67¢");
    expect(formatAveragePriceCents("0", "0")).toBeNull();
  });

  it("does not show internal account identifiers for insufficient-funds errors", () => {
    const message = ticketErrorMessage({
      code: "insufficient_funds",
      message: "Insufficient funds in account 123e4567-e89b-12d3-a456-426614174000",
    });

    expect(message).toBe("There isn't enough available PLAY to place this order.");
    expect(message).not.toContain("123e4567");
  });
});
