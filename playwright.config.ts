import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.MTG_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.MTG_ACCEPTANCE_PORT ?? "4312"}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testIgnore: [
    // Runs in the registered-deck lane against its current authored store.
    "**/binder-dialog.spec.ts",
    "**/binder-delete.spec.ts",
    "**/saved-version-comparison.spec.ts",
    "**/named-collections.spec.ts",
    "**/deck-buildability.spec.ts",
    "**/registered-deck-disassemble.spec.ts",
    "**/registered-deck-build.spec.ts",
  ],
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 1,
  reporter: [["list"], ["html", { open: "never" }]],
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
    { name: "chromium-desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "chromium-mobile", grep: /@mobile/, use: { ...devices["Pixel 7"] } },
  ],
});
