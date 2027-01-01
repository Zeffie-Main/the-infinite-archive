// packages/data/scripts/named-collection-import.test.ts
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "rehearses named collection import review/apply and rolls back an authored TEMP-trigger fault without mutating user tables, tokens, or triggering files",
  () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./named-collection-import-rehearsal.ts", import.meta.url))],
      { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 120_000 },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      privateInputUsed: false,
      selectable: false,
      reviewNoWrite: true,
      sameCsvImportsToBothBinders: true,
      existingNoOp: true,
      replaceAndHistoricalReuse: true,
      fingerprintMismatchRefused: true,
      caseDistinctHistoricalHeadRefused: true,
      strictOptionsRefused: true,
      collisionsRefused: true,
      absentDestinationRefused: true,
      invalidPreviewRefused: true,
      frozenReviewAndPlan: true,
      faultRolledBack: true,
      manualDestinationRefused: true,
      noOpWarningsValidated: true,
      bPreservedAcrossAReplace: true,
      epochAccounted: true,
      originalFilesUnchanged: true,
    });
  },
  125_000,
);
