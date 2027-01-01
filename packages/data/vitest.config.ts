import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["dist/**", "node_modules/**"],
    // The refusal probe opens a sidecar-free store with immutable=1.
    env: { SQLITE_USE_URI: "1" },
    // Native backup/restore suites create independent SQLite stores and child
    // processes. CPU-count fan-out overwhelms local disk/memory on Windows;
    // 4 measured 389 s vs 714 s at 2 with no timeouts (#425).
    maxWorkers: 4,
    // Real-filesystem fixtures (SQLite + native backup/retirement) exceed the
    // 5 s default under a loaded full-suite run; a hang still fails well inside
    // the outer gate timeout.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
