import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import {
  LOCAL_APP_DATABASE_URL,
  LOCAL_OWNER_DATABASE_URL,
} from "../src/config.js";

export const M6_DEMO_PORT = 3210;
export const M6_DEMO_URL = `http://127.0.0.1:${M6_DEMO_PORT}`;
export const M6_DEMO_CREDENTIALS_PATH = path.resolve(
  process.cwd(),
  ".m6-demo-credentials.json"
);
const STATE_PATH = path.resolve(process.cwd(), ".m6-demo-state.json");
const DATABASE_NAME_PATTERN = /^praxis_test_m6_[a-f0-9]{32}$/;

export interface M6DemoInstanceState {
  version: 1;
  databaseName: string;
  serverPid: number;
  port: typeof M6_DEMO_PORT;
}

export function newM6DemoDatabaseName(): string {
  return `praxis_test_m6_${randomUUID().replace(/-/g, "")}`;
}

function assertSafeDatabaseName(databaseName: string): void {
  if (!DATABASE_NAME_PATTERN.test(databaseName)) {
    throw new Error("Refusing to use a database outside the M6 test namespace");
  }
}

function localDatabaseUrl(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    !["localhost", "127.0.0.1", "::1"].includes(host)
  ) {
    throw new Error("M6 demo databases must use a local PostgreSQL server");
  }
  for (const parameter of [
    "host",
    "hostaddr",
    "port",
    "database",
    "dbname",
    "service",
    "servicefile",
  ]) {
    if (url.searchParams.has(parameter)) {
      throw new Error("M6 demo database URLs cannot override their local target");
    }
  }
  url.pathname = `/${databaseName}`;
  return url.toString();
}

export function m6DemoDatabaseUrls(databaseName: string): {
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
} {
  assertSafeDatabaseName(databaseName);
  return {
    ownerDatabaseUrl: localDatabaseUrl(
      LOCAL_OWNER_DATABASE_URL,
      databaseName
    ),
    appDatabaseUrl: localDatabaseUrl(LOCAL_APP_DATABASE_URL, databaseName),
  };
}

function postgresAdminUrl(): string {
  return localDatabaseUrl(LOCAL_OWNER_DATABASE_URL, "postgres");
}

export async function createM6DemoDatabase(
  databaseName: string
): Promise<void> {
  assertSafeDatabaseName(databaseName);
  const pool = new Pool({
    connectionString: postgresAdminUrl(),
    application_name: "praxis-m6-demo-create",
  });
  try {
    await pool.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await pool.end();
  }
}

export async function dropM6DemoDatabase(
  databaseName: string
): Promise<void> {
  assertSafeDatabaseName(databaseName);
  const pool = new Pool({
    connectionString: postgresAdminUrl(),
    application_name: "praxis-m6-demo-clean",
  });
  try {
    await pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [databaseName]
    );
    await pool.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
  } finally {
    await pool.end();
  }
}

export async function readM6DemoInstanceState(): Promise<M6DemoInstanceState | null> {
  let contents: string;
  try {
    contents = await readFile(STATE_PATH, "utf8");
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error("M6 demo state file is invalid; refusing cleanup");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("M6 demo state file is invalid; refusing cleanup");
  }
  const state = parsed as Partial<M6DemoInstanceState>;
  if (
    state.version !== 1 ||
    typeof state.databaseName !== "string" ||
    !DATABASE_NAME_PATTERN.test(state.databaseName) ||
    !Number.isInteger(state.serverPid) ||
    (state.serverPid ?? 0) <= 0 ||
    state.port !== M6_DEMO_PORT
  ) {
    throw new Error("M6 demo state file is invalid; refusing cleanup");
  }
  return state as M6DemoInstanceState;
}

export async function writeM6DemoInstanceState(
  state: M6DemoInstanceState
): Promise<void> {
  assertSafeDatabaseName(state.databaseName);
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}

export async function removeM6DemoInstanceState(): Promise<void> {
  try {
    await unlink(STATE_PATH);
  } catch (error) {
    if (
      error === null ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
}
