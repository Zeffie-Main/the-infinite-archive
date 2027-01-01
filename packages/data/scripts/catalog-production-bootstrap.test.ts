import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production mutable initialization", () => {
  it("preserves production histories through guarded requests, interruption recovery and independent online backup/restore", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./catalog-production-bootstrap-rehearsal.ts", import.meta.url))],
      {env: {...process.env, SQLITE_USE_URI: "1"}, windowsHide: true, encoding: "utf8", timeout: 300_000});
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {cases: string[]; selectable: boolean; requirements: number};
    expect(report.cases).toHaveLength(40); expect(report.selectable).toBe(false); expect(report.requirements).toBeGreaterThan(0);
  }, 305_000);
});
