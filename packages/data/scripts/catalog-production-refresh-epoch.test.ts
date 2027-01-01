import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import {
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  readProductionComposition,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import { validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { acquireRegisteredProductionClosure } from "./catalog-production-composition-backup.js";
import { type ProductionRefreshConfiguration, refreshProductionComposition } from "./catalog-production-maintenance.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production refresh epoch", () => {
  it("revalidates reference drift once and refuses a competing catalog switch", async () => {
    const root = await mkdtemp(join(tmpdir(), "p1567-refresh-"));
    try {
      const { handle } = await createCommanderProfileSetupFixture(root);
      const rows = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
      const compressed = gzipSync(rows);
      const archive = join(root, "candidate.gz");
      await writeFile(archive, compressed, { flag: "wx" });
      const sha256 = await sha256File(archive);
      const configuration = (generationId: string): ProductionRefreshConfiguration => ({
        candidate: {
          kind: "authored-offline-archive",
          directory: join(dirname(handle.userPath), "components", generationId),
          generationId,
          compressedFilePath: archive,
          compressedSha256: sha256,
          minimumRecords: 1,
          retrievedAt: "2026-10-01T00:00:00.000Z",
          bulkItem: {
            id: "40000000-0000-4000-8000-000000000001",
            type: "all_cards",
            name: "Authored refresh epoch",
            updated_at: "2026-10-01T00:00:00.000Z",
            compressed_size: compressed.length,
            jsonl_download_uri: "https://data.scryfall.io/never-requested-epoch.gz",
          },
        },
      });

      const user = new Database(handle.userPath, { fileMustExist: true });
      try {
        validateCatalogReferenceControl(user, handle.controls, productionCompositionExtensionFor(user));
        const advanceReference = () => {
          const result = user.prepare("UPDATE deck_heads SET active_version_id=active_version_id").run();
          expect(result.changes).toBeGreaterThan(0);
        };
        const snapshot = () => readProductionActivationSnapshot(user);
        const before = snapshot();
        let closureAttempts = 0;
        await refreshProductionComposition(handle, configuration("closure-drift"), {
          fault(point) {
            if (point === "after-closure" && ++closureAttempts === 1) advanceReference();
          },
        });
        const afterClosure = snapshot();
        expect(closureAttempts).toBe(2);
        expect(afterClosure.head.previousSetId).toBe(before.head.activeSetId);
        expect(afterClosure.head.switchedReferenceEpoch).toBe(afterClosure.reference.referenceEpoch);

        const cached = configuration("switch-drift");
        let preparations = 0;
        await expect(
          refreshProductionComposition(handle, cached, {
            cachedOnly: true,
            fault(point) {
              if (point === "after-preparation") {
                preparations++;
                advanceReference();
              }
            },
          }),
        ).rejects.toThrow("Stale production activation switch");
        expect(preparations).toBe(2);
        expect(snapshot().head).toEqual(afterClosure.head);
        await refreshProductionComposition(handle, cached, {
          cachedOnly: true,
          fault(point) {
            if (point === "after-preparation" && ++preparations === 3) advanceReference();
          },
        });
        const afterSwitch = snapshot();
        expect(preparations).toBe(4);
        expect(afterSwitch.head.previousSetId).toBe(afterClosure.head.activeSetId);
        expect(afterSwitch.head.switchedReferenceEpoch).toBe(afterSwitch.reference.referenceEpoch);

        const conflictClosure = await acquireRegisteredProductionClosure(user, handle.userPath, handle);
        try {
          const composition = readProductionComposition(user, afterSwitch.head.activeSetId!);
          const competingInput = {
            ...composition,
            components: conflictClosure.components,
            currentGenerationId: "closure-drift",
            historicalFallbackOrder: [composition.currentGenerationId, "legacy-baseline"],
          };
          let competitor = afterSwitch;
          let conflictAttempts = 0;
          await expect(
            refreshProductionComposition(handle, configuration("conflict"), {
              fault(point) {
                if (point !== "after-closure" || ++conflictAttempts !== 1) return;
                advanceReference();
                const prepared = prepareProductionCompositionActivation(user, competingInput);
                const pending = switchProductionActivation(user, prepared);
                competitor = completeProductionCompositionSmoke(user, pending, competingInput);
              },
            }),
          ).rejects.toThrow("Stale production preparation");
          expect(conflictAttempts).toBe(1);
          expect(competitor.head.activeSetId).not.toBe(afterSwitch.head.activeSetId);
          expect(snapshot()).toEqual(competitor);
          expect(readProductionComposition(user, competitor.head.activeSetId!).currentGenerationId).toBe(
            "closure-drift",
          );
        } finally {
          conflictClosure.close();
        }
      } finally {
        user.close();
      }
    } finally {
      await removeCommanderProfileSetupFixture(root);
    }
  }, 120_000);
});
