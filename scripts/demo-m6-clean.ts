import {
  dropM6DemoDatabase,
  readM6DemoInstanceState,
  removeM6DemoInstanceState,
} from "./m6-demo-instance.js";

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ESRCH"
    ) {
      return false;
    }
    throw error;
  }
}

async function stopServer(pid: number): Promise<void> {
  if (!processIsRunning(pid)) {
    return;
  }
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 5_000;
  while (processIsRunning(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (processIsRunning(pid)) {
    throw new Error("M6 demo server did not stop; database was not dropped");
  }
}

async function main(): Promise<void> {
  const state = await readM6DemoInstanceState();
  if (!state) {
    console.log("No recorded M6 fresh demo to clean");
    return;
  }
  await stopServer(state.serverPid);
  await dropM6DemoDatabase(state.databaseName);
  await removeM6DemoInstanceState();
  console.log(`Removed ${state.databaseName}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "M6 demo cleanup failed");
  process.exitCode = 1;
});
