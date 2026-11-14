import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tier = process.argv[2] ?? "fast";
const extraArgs = process.argv.slice(3);

const env = { ...process.env, TEST_TIER: tier };
if (tier === "fuzz") {
  env.FUZZ_RUNS = env.FUZZ_RUNS ?? "200";
} else if (tier === "fast") {
  env.FUZZ_RUNS = env.FUZZ_RUNS ?? "50";
}

const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const result = spawnSync(process.execPath, [vitest, "run", ...extraArgs], {
  stdio: "inherit",
  env,
});

process.exit(result.status ?? 1);
