import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "upgrades composition (with and without facts) to named collections, refuses malformed/wrong backup pins and repeat upgrades, rolls back interrupted DDL/backfill, and preserves all old holdings under old and new authority",
  () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./named-collections-upgrade-rehearsal.ts", import.meta.url))],
      { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 240_000 },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      privateInputUsed: false,
      selectable: false,
      namedUpgradeBase: true,
      namedUpgradeFacts: true,
      recoveryOldAuthority: true,
      readerWriterOpen: true,
      createNamedThroughWriter: true,
      malformedMetadataRefused: true,
      separateDestinationHoldings: true,
      destinationAddIsolated: true,
      gatedWriteRefused: true,
      independentUpgradedRecovery: true,
      allControlFormatsPreserved: true,
      epochAccounted: true,
      noPhysicalLotMutation: true,
      rollbackAndRefusals: true,
      originalFilesUnchanged: true,
      processExitRollback: true,
    });
  },
  245_000,
);
