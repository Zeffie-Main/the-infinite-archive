import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("empty registered-deck store", () => {
  it(
    "opens healthy, upgrades the wishlist facet, and persists no-format decks in fresh and restored stores",
    () => {
      // Four CLI children each cap at 120s; 600s covers them plus the authored
      // fixture/API setup and lets the rehearsal's finally retire its stores.
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("./catalog-production-empty-store-rehearsal.ts", import.meta.url))],
        {
          env: { ...process.env, SQLITE_USE_URI: "1" },
          windowsHide: true,
          encoding: "utf8",
          timeout: 600_000,
        },
      );
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({
        controlFormat: "composition-compact-evidence-v2",
        backupFormat: "composition-compact-evidence-v2",
        decks: 0,
        collections: 0,
        wishlistUpgradeFormat: "mtg-tool-wishlist-upgrade-v1",
        binderPresentationFacetInstalled: true,
        wishlistFacetInstalled: true,
        wishlistPreservedTables: 38,
        wishlistHttpAddRemove: true,
        wishlistRefusalsWroteNothing: true,
        wishlistSourceUntouched: true,
        freshAndRestoredNoFormat: true,
      });
    },
    610_000,
  );
});
