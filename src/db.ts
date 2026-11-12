import { Pool } from "pg";

export function createPool(connectionString: string, applicationName: string): Pool {
  return new Pool({
    connectionString,
    application_name: applicationName,
    max: 20,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });
}
