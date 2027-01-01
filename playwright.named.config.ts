import { defineConfig, devices } from "@playwright/test";

const baseURL = `http://127.0.0.1:${process.env.MTG_NAMED_ACCEPTANCE_PORT ?? "4313"}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: ["named-collections.spec.ts", "deck-buildability.spec.ts"],
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 1,
  // GitHub's 2-core machines need more than the default 5 s for some list loads.
  expect: { timeout: process.env.CI ? 15_000 : 5_000 },
  reporter: [["list"], ["html", { outputFolder: ".local/workers/ia9/report", open: "never" }]],
  outputDir: ".local/workers/ia9/test-results",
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
  projects: [
    { name: "named-chromium-desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "named-chromium-mobile", grep: /@mobile/, use: { ...devices["Pixel 7"] } },
  ],
});
