import { describe, expect, it } from "vitest";
import { InvalidCursorError } from "../src/marketErrors.js";
import {
  decodeCursor,
  encodeCursor,
  filterHash,
  type CursorKey,
} from "../src/pagination.js";

describe("cursor key validation", () => {
  it("rejects wrong key counts and values that do not match the sort schema", () => {
    const sort = "recent";
    const hash = filterHash({});
    const expectedKeyTypes = ["timestamp", "uuid"] as const;
    const invalidKeys: CursorKey[][] = [
      ["2025-01-01T00:00:00.000Z"],
      [123, "123e4567-e89b-12d3-a456-426614174000"],
      ["2025-01-01T00:00:00.000Z", "not-a-uuid"],
    ];

    for (const keys of invalidKeys) {
      const cursor = encodeCursor(sort, hash, keys);
      expect(() =>
        decodeCursor(cursor, sort, hash, expectedKeyTypes)
      ).toThrowError(InvalidCursorError);
    }
  });
});
