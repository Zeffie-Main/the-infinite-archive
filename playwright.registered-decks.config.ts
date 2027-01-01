import { defineConfig, devices } from "@playwright/test";

const port = process.env.MTG_REGISTERED_DECK_E2E_PORT ?? "4314";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: [
    "registered-deck-disassemble.spec.ts",
    "registered-deck-build.spec.ts",
    "binder-dialog.spec.ts",
    "binder-delete.spec.ts",
    "saved-version-comparison.spec.ts",
  ],
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 1,
  timeout: 90_000,
  reporter: [["list"]],
  outputDir: ".local/qa/registered-deck-e2e",
  use: {
    // The full browser: Windows blue-screened (0x4E) five times while chrome-headless-shell was closing.
    channel: "chromium",
    baseURL,
    storageState: {
      cookies: [],
      origins: [
        {
          origin: baseURL,
          localStorage: [{ name: "mtg-tool.build-tutorial.v1", value: "done" }],
        },
      ],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  // The authored store lives under .local; it is never the selected app store.
  webServer: {
    command: "node --import tsx apps/api/scripts/registered-deck-e2e-server.ts",
    url: `http://127.0.0.1:${port}/api/health`,
    // The managed harness starts the same authored server with its owner token so
    // it can quarantine the exact fixture after the run; direct runs start one.
    reuseExistingServer: Boolean(process.env.MTG_REGISTERED_DECK_E2E_OWNER),
    timeout: 120_000,
    env: { MTG_REGISTERED_DECK_E2E_PORT: port },
  },
  projects: [
    {
      name: "registered-deck-chromium",
      testIgnore: ["binder-dialog.spec.ts", "binder-delete.spec.ts", "saved-version-comparison.spec.ts"],
      use: { ...devices["Desktop Chrome"] },
    },
    { name: "comparison-desktop", testMatch: "saved-version-comparison.spec.ts", use: { ...devices["Desktop Chrome"] } },
    { name: "comparison-mobile", testMatch: "saved-version-comparison.spec.ts", grep: /@mobile/, use: { ...devices["Pixel 7"] } },
    {
      name: "binder-1280",
      testMatch: ["binder-dialog.spec.ts", "binder-delete.spec.ts"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
    {
      name: "binder-390",
      testMatch: ["binder-dialog.spec.ts", "binder-delete.spec.ts"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } },
    },
  ],
});
