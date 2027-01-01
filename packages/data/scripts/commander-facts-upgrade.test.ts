import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")("upgrades only a verified destination, rolls back interrupted DDL, preserves originals and independently recovers both formats", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./commander-facts-upgrade-rehearsal.ts", import.meta.url))], { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 200_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toEqual({ privateInputUsed: false, selectable: false, workerRefresh: true, immutableCatalogPreserved: true, independentBackupRestore: true, destinationOnlyUpgrade: true, rollbackAndRefusals: true, originalFilesUnchanged: true, processExitRollback: true });
}, 205_000);
