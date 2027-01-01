// #2006: a card update's file had no column for a printing's kind, so every kind read as unknown.
// This walks one production-shaped store through update files of each version, the way the app builds and reads them.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { sha256File } from "../src/backup.js";
import {
  blockProductionActivation,
  completeProductionPreviousRecovery,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  readProductionComposition,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import type { ProductionCandidateSchemaVersion } from "../src/catalog-production-candidate-schema.js";
import { openProductionCompositionReadStore } from "../src/catalog-production-composition-read-store.js";
import { validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { searchCatalog } from "../src/catalog-search.js";
import { buildProductionCandidate } from "./catalog-production-candidate.js";
import {
  acquireRegisteredProductionClosure,
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { type ProductionRefreshConfiguration, refreshProductionComposition } from "./catalog-production-maintenance.js";
import { planProductionRetention } from "./catalog-production-retention.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

// Lets the real builder write the file an earlier app version wrote; undefined is today's version.
const built = vi.hoisted(() => ({ version: undefined as 1 | 2 | undefined }));
vi.mock("../src/catalog-production-candidate-schema.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/catalog-production-candidate-schema.js")>();
  const current = () => built.version ?? actual.productionCandidateSchemaVersion;
  return {
    ...actual,
    get productionCandidateSchemaVersion() {
      return current();
    },
    installProductionCandidateSchema: (
      connection: Parameters<typeof actual.installProductionCandidateSchema>[0],
      journal: boolean,
      version: ProductionCandidateSchemaVersion = current(),
    ) => actual.installProductionCandidateSchema(connection, journal, version),
  };
});

const printingId = (last: number) => `50000000-0000-4000-8000-00000000200${last}`;
const card = (last: number, fields: Record<string, unknown>) => ({
  object: "card",
  id: printingId(last),
  oracle_id: "50000000-0000-4000-8000-0000000000b1",
  name: "Kind Fixture",
  layout: "normal",
  color_identity: ["W"],
  image_status: "highres_scan",
  image_uris: {
    small: `https://cards.scryfall.io/small/front/5/0/${printingId(last)}.jpg`,
    normal: `https://cards.scryfall.io/normal/front/5/0/${printingId(last)}.jpg`,
  },
  mana_cost: "{W}",
  type_line: "Instant",
  oracle_text: "Synthetic fixture text.",
  colors: ["W"],
  set: "tst",
  set_name: "Kind Fixture Set",
  collector_number: `20${last}`,
  lang: "en",
  released_at: "2026-10-01",
  finishes: ["nonfoil"],
  games: ["paper"],
  prices: {},
  ...fields,
});
const cards = [
  card(1, {
    promo: true,
    promo_types: ["universesbeyond"],
    full_art: true,
    border_color: "borderless",
    frame: "2015",
    frame_effects: ["showcase"],
    set_type: "promo",
    variation: true,
  }),
  card(2, { promo: false, full_art: false, border_color: "black", frame: "2015", set_type: "expansion", variation: false }),
  // The source says nothing about this one.
  card(3, {}),
];
const kindColumns = "promo, promo_types_json, full_art, border_color, frame_effects_json, set_type, variation";
const noKind = {
  promo: null,
  promo_types_json: null,
  full_art: null,
  border_color: null,
  frame_effects_json: null,
  set_type: null,
  variation: null,
};
const storedKinds = [
  {
    printing_id: printingId(1),
    promo: 1,
    promo_types_json: '["universesbeyond"]',
    full_art: 1,
    border_color: "borderless",
    frame_effects_json: '["showcase"]',
    set_type: "promo",
    variation: 1,
  },
  {
    printing_id: printingId(2),
    promo: 0,
    promo_types_json: "[]",
    full_art: 0,
    border_color: "black",
    frame_effects_json: "[]",
    set_type: "expansion",
    variation: 0,
  },
  { printing_id: printingId(3), ...noKind },
];

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("printing kinds in card updates (#2006)", () => {
  it("fills them on the next update of an older store, and keeps them through a failed update, a step back and a backup", async () => {
    const root = await mkdtemp(join(tmpdir(), "p2006-"));
    try {
      const { handle } = await createCommanderProfileSetupFixture(root);
      const rows = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8");
      const compressed = gzipSync(`${rows.trimEnd()}\n${cards.map((row) => JSON.stringify(row)).join("\n")}\n`);
      const archive = join(root, "kinds.gz");
      await writeFile(archive, compressed, { flag: "wx" });
      /** Every update reads the same card rows, so only the file version can change what is stored. */
      const configuration = async (generationId: string, day: number) =>
        ({
          candidate: {
            kind: "authored-offline-archive",
            directory: join(dirname(handle.userPath), "components", generationId),
            generationId,
            compressedFilePath: archive,
            compressedSha256: await sha256File(archive),
            minimumRecords: 1,
            retrievedAt: `2026-12-0${day}T00:00:00.000Z`,
            bulkItem: {
              id: "40000000-0000-4000-8000-000000000001",
              type: "all_cards",
              name: "Authored printing kinds",
              updated_at: `2026-12-0${day}T00:00:00.000Z`,
              compressed_size: compressed.length,
              jsonl_download_uri: "https://data.scryfall.io/never-requested-kinds.gz",
            },
          },
        }) satisfies ProductionRefreshConfiguration;
      const serving = async (from: Parameters<typeof openProductionCompositionReadStore>[0] = handle) => {
        const store = await openProductionCompositionReadStore(from);
        try {
          const lease = await store.acquire();
          try {
            const { sqlite } = lease.connection;
            const hasKinds = sqlite.prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name='set_type'").get();
            return {
              version: lease.generationId,
              found: searchCatalog(lease.connection, "Kind Fixture").length > 0,
              kinds: hasKinds
                ? sqlite
                    .prepare(`SELECT printing_id, ${kindColumns} FROM printings WHERE name='Kind Fixture' ORDER BY printing_id`)
                    .all()
                : "no columns",
            };
          } finally {
            lease.release();
          }
        } finally {
          store.close();
        }
      };

      // The files earlier app versions wrote still build on each other, open and search.
      for (const version of [1, 2] as const) {
        built.version = version;
        await refreshProductionComposition(handle, await configuration(`kinds-v${version}`, version));
        expect(await serving()).toEqual({ version: `kinds-v${version}`, found: true, kinds: "no columns" });
      }
      built.version = undefined;
      const older = await serving();

      // An update that fails before the switch leaves the older list in use.
      await expect(
        refreshProductionComposition(handle, await configuration("kinds-failed", 3), {
          fault(point) {
            if (point === "after-preparation") throw new Error("injected failure");
          },
        }),
      ).rejects.toThrow("injected failure");
      expect(await serving()).toEqual(older);

      // A new list that fails its smoke check goes back to the older file; the mixed store reads its kinds as unknown.
      const failing = await buildProductionCandidate((await configuration("kinds-back", 4)).candidate, { retainProof: true });
      const db = new Database(handle.userPath, { fileMustExist: true });
      try {
        validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db));
        const closure = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
        const input = {
          ...planProductionRetention({
            db,
            userPath: handle.userPath,
            composition: readProductionComposition(db, readProductionActivationSnapshot(db).head.activeSetId!),
            components: closure.components,
            next: { kind: "candidate", generationId: "kinds-back", manifest: failing.manifest, lease: failing.proof! },
          }),
          currentGenerationId: "kinds-back",
        };
        try {
          switchProductionActivation(db, prepareProductionCompositionActivation(db, input));
        } finally {
          closure.close();
          failing.proof!.release();
        }
        const after = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
        try {
          const blocked = blockProductionActivation(db, readProductionActivationSnapshot(db), "injected smoke failure");
          completeProductionPreviousRecovery(db, blocked, after.components, "launched the previous card list");
        } finally {
          after.close();
        }
      } finally {
        db.close();
      }
      expect(await serving()).toEqual({
        ...older,
        kinds: storedKinds.map(({ printing_id }) => ({ printing_id, ...noKind })),
      });

      // Unchanged card rows still gain their kinds; a fact the source leaves out stays unknown.
      await refreshProductionComposition(handle, await configuration("kinds-now", 5));
      const updated = { version: "kinds-now", found: true, kinds: storedKinds };
      expect(await serving()).toEqual(updated);

      const backupDirectory = join(root, "backup");
      await createProductionCompositionBackup({ ...handle, destinationDirectory: backupDirectory });
      await verifyProductionCompositionBackup(backupDirectory, handle);
      const restored = await restoreProductionCompositionBackup({
        ...handle,
        backupDirectory,
        destinationDirectory: join(root, "restored"),
      });
      expect(await serving({ ...handle, userPath: restored.userPath, controls: restored.controls, legacy: restored.receipt })).toEqual(updated);
    } finally {
      built.version = undefined;
      await removeCommanderProfileSetupFixture(root);
    }
  }, 600_000);
});
