import { createHash } from "node:crypto";
import { ValidationError, isUuid } from "./ledger.js";
import { InvalidCursorError } from "./marketErrors.js";

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 2_048;

export type CursorKey = string | number | null;
export type CursorKeyType =
  | "string"
  | "integer-string"
  | "timestamp"
  | "nullable-timestamp"
  | "uuid";

export interface CursorPayload {
  v: 1;
  sort: string;
  filterHash: string;
  k: CursorKey[];
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
    .join(",")}}`;
}

export function filterHash(filters: Record<string, unknown>): string {
  return createHash("sha256").update(stableJson(filters)).digest("hex").slice(0, 32);
}

export function encodeCursor(
  sort: string,
  hash: string,
  key: readonly CursorKey[]
): string {
  const payload: CursorPayload = {
    v: CURSOR_VERSION,
    sort,
    filterHash: hash,
    k: [...key],
  };
  const cursor = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  if (cursor.length > MAX_CURSOR_LENGTH) {
    throw new ValidationError("cursor is too long");
  }
  return cursor;
}

function isCursorTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function matchesCursorKeyType(value: unknown, type: CursorKeyType): boolean {
  switch (type) {
    case "string":
      return typeof value === "string" && value.length > 0;
    case "integer-string":
      return typeof value === "string" && /^\d+$/.test(value);
    case "timestamp":
      return isCursorTimestamp(value);
    case "nullable-timestamp":
      return value === null || isCursorTimestamp(value);
    case "uuid":
      return isUuid(value);
  }
}

export function decodeCursor(
  cursor: string,
  expectedSort: string,
  expectedFilterHash: string,
  expectedKeyTypes: readonly CursorKeyType[]
): CursorPayload {
  if (typeof cursor !== "string" || cursor.length === 0) {
    throw new InvalidCursorError();
  }
  if (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new InvalidCursorError();
  }

  let decoded: unknown;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) {
      throw new Error("non-canonical base64url");
    }
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }

  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new InvalidCursorError();
  }
  const payload = decoded as Record<string, unknown>;
  if (
    payload.v !== CURSOR_VERSION ||
    typeof payload.sort !== "string" ||
    typeof payload.filterHash !== "string" ||
    !Array.isArray(payload.k) ||
    payload.k.length !== expectedKeyTypes.length ||
    !payload.k.every(
      (key, index) => matchesCursorKeyType(key, expectedKeyTypes[index]!)
    )
  ) {
    throw new InvalidCursorError();
  }
  if (payload.sort !== expectedSort || payload.filterHash !== expectedFilterHash) {
    throw new InvalidCursorError();
  }

  return {
    v: CURSOR_VERSION,
    sort: payload.sort,
    filterHash: payload.filterHash,
    k: payload.k,
  };
}

export function limitFrom(
  value: unknown,
  fallback: number,
  max: number
): number {
  if (value === undefined || value === null) {
    return fallback;
  }
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string" && /^\d+$/.test(value)) {
    parsed = Number(value);
  } else {
    throw new ValidationError("limit must be a positive integer");
  }
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ValidationError(`limit must be an integer in 1..${max}`);
  }
  return parsed;
}

export function cursorFrom(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidCursorError();
  }
  return value;
}
