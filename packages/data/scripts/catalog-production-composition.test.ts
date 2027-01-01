import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production composition controls", () => {
  it("persists complete guarded sets, rejects stale or forged evidence and recovers pending heads", () => {
    // Native Windows ACL restoration is part of completion, not just the assertions.
    // An isolated measured run took 38s for assertions and 31s for teardown;
    // the full suite exhausted the former 100s budget after finishing assertions.
    // The timeout only guards a hang: concurrent gates on one PC stretch the child
    // well past its isolated time, so leave a 3x margin rather than race the load.
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./catalog-production-composition-rehearsal.ts", import.meta.url))],
      { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 1_620_000 },
    );
    expect(result.error, result.error?.message || result.stderr || result.stdout).toBeUndefined();
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      cases: string[];
      privateInputUsed: boolean;
      selectable: boolean;
      cleanupCompleted: boolean;
    };
    expect(report.cases).toHaveLength(115);
    expect(report.privateInputUsed).toBe(false);
    expect(report.selectable).toBe(false);
    expect(report.cleanupCompleted).toBe(true);
  }, 1_800_000);
});
