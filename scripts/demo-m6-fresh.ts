import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runM6DemoSeed } from "./seed-m6-demo.js";
import {
  createM6DemoDatabase,
  dropM6DemoDatabase,
  M6_DEMO_CREDENTIALS_PATH,
  M6_DEMO_PORT,
  M6_DEMO_URL,
  m6DemoDatabaseUrls,
  newM6DemoDatabaseName,
  readM6DemoInstanceState,
  removeM6DemoInstanceState,
  writeM6DemoInstanceState,
} from "./m6-demo-instance.js";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

async function assertPortAvailable(): Promise<void> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(M6_DEMO_PORT, "127.0.0.1", () => {
      probe.close((error) => (error ? reject(error) : resolve()));
    });
  });
}

async function waitForServer(server: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error("M6 demo server exited before becoming ready");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1_000);
    try {
      const response = await fetch(`${M6_DEMO_URL}/login`, {
        signal: controller.signal,
      });
      if (response.ok && (await response.text()).includes("PRAXIS")) {
        return;
      }
    } catch {
      // The server may not have bound its port yet.
    } finally {
      clearTimeout(timeout);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("M6 demo server did not become ready on port 3210");
}

function launchServer(
  ownerDatabaseUrl: string,
  appDatabaseUrl: string
): ChildProcess {
  const serverPath = path.join(PROJECT_ROOT, "src", "server.ts");
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: ownerDatabaseUrl,
    APP_DATABASE_URL: appDatabaseUrl,
    HOST: "127.0.0.1",
    PORT: String(M6_DEMO_PORT),
    AUTH_BROWSER_ORIGIN: M6_DEMO_URL,
    AUTH_DEV_SESSION_ISSUER: "0",
  };
  for (const key of Object.keys(environment)) {
    if (
      key.startsWith("M6_DEMO_PASSWORD_") ||
      key === "M6_DEMO_SEED_ALLOW_LOCAL"
    ) {
      delete environment[key];
    }
  }
  const server = spawn(
    process.execPath,
    ["--import", "tsx", serverPath],
    {
      cwd: PROJECT_ROOT,
      detached: true,
      env: environment,
      stdio: "ignore",
      windowsHide: true,
    }
  );
  server.unref();
  return server;
}

async function stopFailedServer(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) {
    return;
  }
  server.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      server.off("exit", onExit);
      resolve();
    }, 5_000);
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    server.once("exit", onExit);
  });
  if (server.exitCode === null && server.signalCode === null) {
    throw new Error("M6 demo server did not stop; test database was preserved");
  }
}

async function main(): Promise<void> {
  if (await readM6DemoInstanceState()) {
    throw new Error(
      "An M6 fresh demo is already recorded; clean it before starting another"
    );
  }
  await assertPortAvailable();

  const databaseName = newM6DemoDatabaseName();
  const databaseUrls = m6DemoDatabaseUrls(databaseName);
  let databaseCreated = false;
  let stateWritten = false;
  let server: ChildProcess | undefined;
  try {
    await createM6DemoDatabase(databaseName);
    databaseCreated = true;
    const seed = await runM6DemoSeed(
      {
        nodeEnv: "test",
        allowLocalSeed: true,
        ...databaseUrls,
      },
      M6_DEMO_CREDENTIALS_PATH
    );

    server = launchServer(
      databaseUrls.ownerDatabaseUrl,
      databaseUrls.appDatabaseUrl
    );
    if (!server.pid) {
      throw new Error("M6 demo server did not start");
    }
    await writeM6DemoInstanceState({
      version: 1,
      databaseName,
      serverPid: server.pid,
      port: M6_DEMO_PORT,
    });
    stateWritten = true;
    await waitForServer(server);

    console.log(M6_DEMO_URL);
    for (const account of Object.values(seed.accounts)) {
      console.log(account.handle);
    }
  } catch (error) {
    if (server?.pid) {
      await stopFailedServer(server);
    }
    if (databaseCreated) {
      try {
        await dropM6DemoDatabase(databaseName);
      } catch {
        console.error("Failed to remove the newly created M6 test database");
        throw error;
      }
      if (stateWritten) {
        try {
          await removeM6DemoInstanceState();
        } catch {
          console.error("Failed to remove the M6 demo state file");
        }
      }
    }
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "M6 fresh demo failed"
  );
  process.exitCode = 1;
});
