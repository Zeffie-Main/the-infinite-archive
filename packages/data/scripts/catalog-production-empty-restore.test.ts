import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("empty-user composition restore", () => {
  it(
    "creates a healthy registered-deck facts store from a verified backup without personal rows or retired tables",
    () => {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("./catalog-production-empty-restore-rehearsal.ts", import.meta.url))],
        {
          env: { ...process.env, SQLITE_USE_URI: "1" },
          windowsHide: true,
          encoding: "utf8",
          timeout: 540_000,
        },
      );
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({
        controlFormat: "composition-facts-named-collections-registered-decks-v1",
        wishlistFacet: true,
        distinctFacts: true,
        changedClosedUserRefused: true,
        composition: { current: "current", fallback: ["legacy-baseline"], members: ["current", "legacy-baseline"] },
        independentBundleRestore: true,
        verificationSettledAcrossReads: true,
        failuresWithoutCheckpoint: true,
      });
    },
    560_000,
  );
});
