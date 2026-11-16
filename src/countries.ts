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

/**
 * US state, DC, and territory codes. US jurisdiction policy is state-level;
 * an unknown code is rejected rather than silently treated as a country-wide
 * policy.
 */
export const US_SUBDIVISION_CODES: ReadonlySet<string> = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA",
  "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD",
  "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
  "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC",
  "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
  "DC", "AS", "GU", "MP", "PR", "VI",
]);

/**
 * Normalize a state/region code relative to its country. The database stores
 * the bare subdivision code (NV), while APIs accept either NV or US-NV.
 */
export function normalizeRegionCode(
  value: unknown,
  countryCode: string,
  field = "region"
): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a state or region code`);
  }
  const country = normalizeCountryCode(countryCode, "countryCode");
  let normalized = value.trim().toUpperCase();
  if (normalized.startsWith(`${country}-`)) {
    normalized = normalized.slice(country.length + 1);
  }
  if (!/^[A-Z0-9]{1,3}$/.test(normalized)) {
    throw new ValidationError(
      `${field} must be a state or region code such as NV or US-NV`
    );
  }
  if (country === "US" && !US_SUBDIVISION_CODES.has(normalized)) {
    throw new ValidationError(
      `${field} must be a valid US state, DC, or territory code`
    );
  }
  return normalized;
}

export function optionalRegionCode(
  value: unknown,
  countryCode: string,
  field = "region"
): string | null {
  return normalizeRegionCode(value, countryCode, field);
}
