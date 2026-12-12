import { configDefaults, defineConfig } from "vitest/config";

const tier = process.env.TEST_TIER ?? "fast";

export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 300_000,
    include:
      tier === "scale" ? ["tests/m2-scale.test.ts"] : ["tests/**/*.test.ts"],
    exclude:
      tier === "scale"
        ? [...configDefaults.exclude]
        : [...configDefaults.exclude, "tests/m2-scale.test.ts"],
  },
});
