import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: {
    timeout: 10_000,
  },
  reporter: "list",
  outputDir: "test-results/playwright",
  use: {
    browserName: "chromium",
    headless: true,
    viewport: { width: 390, height: 844 },
    acceptDownloads: true,
    screenshot: "off",
    trace: "off",
  },
});
