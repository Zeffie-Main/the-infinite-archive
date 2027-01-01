import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")("refreshes independent facts in the actual production worker and recovers them with the full catalog", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./commander-facts-production-rehearsal.ts", import.meta.url))], { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 60_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toEqual({ privateInputUsed: false, selectable: false, workerRefresh: true, immutableCatalogPreserved: true, independentBackupRestore: true });
}, 65_000);
