import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production multi-component mapping", () => {
  it("checks held production proof identity, global conflicts, original pins and guarded projections", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./catalog-production-mapping-rehearsal.ts", import.meta.url))],
      { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 90_000 },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      cases: string[];
      privateInputUsed: boolean;
      activationAuthority: boolean;
    };
    expect(report.cases).toHaveLength(12);
    expect(report.privateInputUsed).toBe(false);
    expect(report.activationAuthority).toBe(false);
  }, 95_000);
});
