import { defineConfig } from "vitest/config";

// These suites build their fixture with the production catalog converter, which refuses to run off native Windows.
const windowsOnly = [
  "src/collection-default-printings.test.ts",
  "src/commander-profile-routes.test.ts",
  "src/deck-buildability-route.test.ts",
  "src/deck-comparison-responsiveness.test.ts",
  "src/deck-proxy-status-route.test.ts",
  "src/named-collection-retirement.test.ts",
  "src/named-collection-routes.test.ts",
];

export default defineConfig({
  test: {
    exclude: ["dist/**", "node_modules/**", ...(process.platform === "win32" ? [] : windowsOnly)],
    // Real-filesystem fixtures (SQLite + native retirement) exceed the 5 s default under full-suite load.
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
