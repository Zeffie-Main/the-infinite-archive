// packages/data/scripts/named-collections-populated-facts-rehearsal.test.ts
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "preserves populated independent Commander facts through a destination-only named-collections upgrade and independently recovers the upgraded coherent backup when the original trees are unavailable",
  () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("./named-collections-populated-facts-rehearsal.ts", import.meta.url)),
      ],
      {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      privateInputUsed: false,
      selectable: false,
      workerRefresh: true,
      populatedFactsPreserved: true,
      distinctRefreshSnapshots: true,
      secondRefreshReused: true,
      namedUpgradeOnPopulatedFacts: true,
      allOldTablesAccounted: true,
      factsDigestsNonzero: true,
      profilePinsPreserved: true,
      physicalLotsAndDeckHistoryPreserved: true,
      namedIdentitiesPreserved: true,
      activeAndHistoricalFactsProjectionPreserved: true,
      independentUpgradedRecovery: true,
      rollbackAndRefusals: true,
      originalFilesUnchanged: true,
    });
  },
  125_000,
);
