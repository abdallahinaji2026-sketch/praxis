import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer as createTcpServer } from "node:net";
import { Pool } from "pg";
import {
  LOCAL_APP_DATABASE_URL,
  LOCAL_OWNER_DATABASE_URL,
} from "../src/config.js";
import { createPool } from "../src/db.js";
import { startTickLoop } from "../src/lifecycle.js";
import { buildServer } from "../src/server.js";
import { runM6DemoSeed } from "./seed-m6-demo.js";

const STATE_FILE = path.resolve(process.cwd(), ".m6-demo-state.json");
const DATABASE_PREFIX = "praxis_test_m6demo_";
const DATABASE_NAME_PATTERN = /^praxis_test_m6demo_[a-f0-9]{32}$/;
const DEFAULT_PORT = 3210;

interface DatabaseUrls {
  owner: string;
  app: string;
}

interface DemoState {
  version: 1;
  databaseName: string;
  port: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL connection URL`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`${label} must use PostgreSQL`);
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
      throw new Error(
        `${label} must put its connection target in the URL authority and path`
      );
    }
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
    throw new Error(`${label} must point to a loopback host; remote databases are refused`);
  }
  if (!decodeURIComponent(url.pathname.replace(/^\/+/, ""))) {
    throw new Error(`${label} must name a database`);
  }
  return url;
}

function configuredDatabaseUrls(): DatabaseUrls {
  const ownerBase = databaseUrl(
    process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    "DATABASE_URL"
  );
  const appBase = databaseUrl(
    process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL,
    "APP_DATABASE_URL"
  );
  if (
    ownerBase.hostname.toLowerCase() !== appBase.hostname.toLowerCase() ||
    (ownerBase.port || "5432") !== (appBase.port || "5432")
  ) {
    throw new Error("Owner and app database URLs must use the same local Postgres server");
  }
  return {
    owner: ownerBase.toString(),
    app: appBase.toString(),
  };
}

function urlForDatabase(baseUrl: string, name: string): string {
  const url = databaseUrl(baseUrl, "Database URL");
  url.pathname = `/${name}`;
  return url.toString();
}

function databaseName(): string {
  return `${DATABASE_PREFIX}${randomUUID().replace(/-/g, "")}`;
}

function validateDatabaseName(value: unknown): string {
  if (typeof value !== "string" || !DATABASE_NAME_PATTERN.test(value)) {
    throw new Error("M6 demo state contains an invalid test database name");
  }
  return value;
}

async function readDemoState(): Promise<DemoState> {
  let contents: string;
  try {
    contents = await readFile(STATE_FILE, "utf8");
  } catch (error) {
    if (
      isRecord(error) &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      throw new Error("No M6 demo state exists; there is no demo database to clean");
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("M6 demo state file is not valid JSON");
  }
  const port = isRecord(value) ? value.port : undefined;
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("M6 demo state file has an unsupported format");
  }
  return {
    version: 1,
    databaseName: validateDatabaseName(value.databaseName),
    port,
  };
}

async function ensurePortAvailable(port: number): Promise<void> {
  const server = createTcpServer();
  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolveListen);
    });
  } catch (error) {
    if (isRecord(error) && error.code === "EADDRINUSE") {
      throw new Error(`Port ${port} is already in use; set M6_DEMO_PORT to another free port`);
    }
    throw error;
  } finally {
    if (server.listening) {
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      });
    }
  }
}

async function createDatabase(ownerUrl: string, name: string): Promise<void> {
  const pool = new Pool({
    connectionString: urlForDatabase(ownerUrl, "postgres"),
    application_name: "praxis-m6-demo-create",
    max: 1,
  });
  try {
    await pool.query(`CREATE DATABASE "${name}"`);
  } finally {
    await pool.end();
  }
}

async function dropDatabase(ownerUrl: string, value: string): Promise<void> {
  const name = validateDatabaseName(value);
  const pool = new Pool({
    connectionString: urlForDatabase(ownerUrl, "postgres"),
    application_name: "praxis-m6-demo-clean",
    max: 1,
  });
  try {
    const exists = await pool.query<{ database_exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS database_exists",
      [name]
    );
    if (!exists.rows[0]?.database_exists) {
      throw new Error(
        `M6 demo database ${name} was not found; state was retained and no other database was touched`
      );
    }
    await pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [name]
    );
    await pool.query(`DROP DATABASE "${name}"`);
  } finally {
    await pool.end();
  }
}

function configuredPort(): number {
  const port = Number(process.env.M6_DEMO_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("M6_DEMO_PORT must be an integer between 1 and 65535");
  }
  return port;
}

async function cleanDemo(): Promise<void> {
  if (process.env.NODE_ENV?.trim().toLowerCase() === "production") {
    throw new Error("M6 demo cleanup refuses to run when NODE_ENV=production");
  }
  const urls = configuredDatabaseUrls();
  const state = await readDemoState();
  await dropDatabase(urls.owner, state.databaseName);
  await unlink(STATE_FILE);
  console.log(`Dropped ${state.databaseName}`);
}

async function startFreshDemo(): Promise<void> {
  if (process.env.NODE_ENV?.trim().toLowerCase() === "production") {
    throw new Error("M6 demo refuses to run when NODE_ENV=production");
  }
  const urls = configuredDatabaseUrls();
  const port = configuredPort();
  await ensurePortAvailable(port);
  const name = databaseName();
  const state: DemoState = { version: 1, databaseName: name, port };
  await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });

  let created = false;
  let appPool: Pool | undefined;
  let app: ReturnType<typeof buildServer> | undefined;
  let stopTickLoop: (() => void) | undefined;
  let listening = false;
  try {
    await createDatabase(urls.owner, name);
    created = true;
    const ownerDatabaseUrl = urlForDatabase(urls.owner, name);
    const appDatabaseUrl = urlForDatabase(urls.app, name);
    const seeded = await runM6DemoSeed(
      {
        nodeEnv: "test",
        allowLocalSeed: true,
        ownerDatabaseUrl,
        appDatabaseUrl,
      }
    );
    appPool = createPool(appDatabaseUrl, "praxis-m6-demo-server");
    const origin = `http://localhost:${port}`;
    app = buildServer({
      pool: appPool,
      logger: false,
      auth: { browserOrigin: origin },
    });
    stopTickLoop = startTickLoop(appPool, {
      onError: (error) => console.error("M6 demo scheduler failed:", error),
    });
    await app.listen({ host: "127.0.0.1", port });
    listening = true;

    console.log(origin);
    console.log(Object.values(seeded.accounts).map((account) => account.handle).join(", "));

    let stopping = false;
    const shutdown = async () => {
      if (stopping) {
        return;
      }
      stopping = true;
      stopTickLoop?.();
      try {
        if (listening) {
          await app?.close();
        }
      } catch (error) {
        console.error("M6 demo server shutdown failed:", error);
        process.exitCode = 1;
      } finally {
        await appPool?.end();
      }
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  } catch (error) {
    stopTickLoop?.();
    if (listening) {
      await app?.close();
    }
    await appPool?.end();
    if (created) {
      await dropDatabase(urls.owner, name);
    }
    await unlink(STATE_FILE);
    throw error;
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === "fresh") {
    await startFreshDemo();
  } else if (mode === "clean") {
    await cleanDemo();
  } else {
    throw new Error("Use demo:m6:fresh or demo:m6:clean");
  }
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : undefined;
if (invokedPath === import.meta.url) {
  main().catch((error: unknown) => {
    console.error("M6 demo command failed:", error);
    process.exitCode = 1;
  });
}
