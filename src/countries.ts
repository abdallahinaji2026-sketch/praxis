import { ValidationError } from "./ledger.js";

/**
 * Jurisdictions are ISO 3166-1 alpha-2 codes. They are kept uppercase in the
 * database and in every server-side comparison. A country supplied by a user
 * or a trusted proxy is normalized here, never trusted as-is.
 */
export function normalizeCountryCode(
  value: unknown,
  field = "country"
): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a two-letter country code`);
  }
  const normalized = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(normalized)) {
    throw new ValidationError(`${field} must be a two-letter country code`);
  }
  return normalized;
}

export function optionalCountryCode(
  value: unknown,
  field = "country"
): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return normalizeCountryCode(value, field);
}
