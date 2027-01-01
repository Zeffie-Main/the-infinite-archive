import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64").each([false, true])(
  "retains one owned startup recovery and independent native/HTTP/recovery checks (facts %s)", factsFacet => {
    const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./production-startup-owner-rehearsal.ts", import.meta.url)), ...(factsFacet ? ["--facts"] : [])],
      { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ passed: true, factsFacet,
      startup: [{ mode: "runtime", recoveries: 1 }, { mode: "raw", recoveries: 2 }, { mode: "runtime-again", recoveries: 1 }],
      singleSharedScan: true, closedViewRefused: true, malformedAdmissionRefused: true,
      admissionFailureDrained: true, retryAndManualRecoveryFresh: true, schemaDriftRefused: true,
      ownersRefuseCorruptStore: true, allTablesAndIndependentRecoveryExact: true,
      originalApplicationAbsent: true, privateInputUsed: false, normalSelectionChanged: false });
  }, 125000);
