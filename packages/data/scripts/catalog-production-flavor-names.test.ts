// #1573: production catalogs were frozen at the schema-15 shape, so no refresh could store a flavor name.
// This builds a production-shaped store (legacy schema-15 baseline), refreshes it with a flavor-named card
// and reads the mixed old+new composition the way the app does.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { readProductionActivationSnapshot } from "../src/catalog-production-activation.js";
import { openProductionCompositionReadStore } from "../src/catalog-production-composition-read-store.js";
import { searchCatalog } from "../src/catalog-search.js";
import { previewDeckFileImport } from "../src/deck-file-import.js";
import { type ProductionRefreshConfiguration, refreshProductionComposition } from "./catalog-production-maintenance.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

const skrelvPrintingId = "50000000-0000-4000-8000-000000001926";
const skrelv = {
  object: "card",
  id: skrelvPrintingId,
  oracle_id: "50000000-0000-4000-8000-0000000000a1",
  name: "Skrelv, Defector Mite",
  flavor_name: "Plankton, Tiny Tyrant",
  layout: "normal",
  color_identity: ["W"],
  image_status: "highres_scan",
  image_uris: {
    small: `https://cards.scryfall.io/small/front/5/0/${skrelvPrintingId}.jpg`,
    normal: `https://cards.scryfall.io/normal/front/5/0/${skrelvPrintingId}.jpg`,
  },
  mana_cost: "{W}",
  type_line: "Legendary Artifact Creature — Phyrexian Mite",
  oracle_text: "Toxic 1",
  colors: ["W"],
  power: "1",
  toughness: "1",
  set: "sld",
  set_name: "Secret Lair Drop",
  collector_number: "1926",
  lang: "en",
  released_at: "2026-10-01",
  finishes: ["nonfoil"],
  games: ["paper"],
  prices: { usd: null, usd_foil: null, usd_etched: null, eur: null, eur_foil: null },
};

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production flavor names (#1573)", () => {
  it("adds flavor facts to refreshed candidates while the schema-15 baseline keeps reading", async () => {
    const root = await mkdtemp(join(tmpdir(), "p1573-flavor-"));
    try {
      const { handle } = await createCommanderProfileSetupFixture(root);
      const rows = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8");
      const compressed = gzipSync(`${rows.trimEnd()}\n${JSON.stringify(skrelv)}\n`);
      const archive = join(root, "flavor-candidate.gz");
      await writeFile(archive, compressed, { flag: "wx" });
      const configuration = async (generationId: string): Promise<ProductionRefreshConfiguration> => ({
        candidate: {
          kind: "authored-offline-archive",
          directory: join(dirname(handle.userPath), "components", generationId),
          generationId,
          compressedFilePath: archive,
          compressedSha256: await sha256File(archive),
          minimumRecords: 1,
          retrievedAt: "2026-12-01T00:00:00.000Z",
          bulkItem: {
            id: "40000000-0000-4000-8000-000000000001",
            type: "all_cards",
            name: "Authored flavor names",
            updated_at: "2026-12-01T00:00:00.000Z",
            compressed_size: compressed.length,
            jsonl_download_uri: "https://data.scryfall.io/never-requested-flavor.gz",
          },
        },
      });
      const read = async <T>(use: (connection: Parameters<typeof searchCatalog>[0]) => T): Promise<T> => {
        const store = await openProductionCompositionReadStore(handle);
        try {
          const lease = await store.acquire();
          try {
            return use(lease.connection);
          } finally {
            lease.release();
          }
        } finally {
          store.close();
        }
      };
      const activeSet = () => {
        const user = new Database(handle.userPath, { readonly: true, fileMustExist: true });
        try {
          return readProductionActivationSnapshot(user).head.activeSetId;
        } finally {
          user.close();
        }
      };

      // The baseline is the frozen schema-15 shape: it reads, and has no flavor names.
      const baseline = await read((connection) => ({
        columns: (connection.sqlite.prepare("PRAGMA table_info(printings)").all() as { name: string }[]).map((c) => c.name),
        fixture: searchCatalog(connection, "Fixture Dawn").length,
        plankton: searchCatalog(connection, "Plankton"),
      }));
      expect(baseline.fixture).toBeGreaterThan(0);
      expect(baseline.plankton).toEqual([]);

      // (e) A refresh that fails before the switch leaves the previous catalog active and readable.
      const before = activeSet();
      await expect(
        refreshProductionComposition(handle, await configuration("flavor-failed"), {
          fault(point) {
            if (point === "after-preparation") throw new Error("injected failure");
          },
        }),
      ).rejects.toThrow("injected failure");
      expect(activeSet()).toBe(before);
      expect((await read((connection) => searchCatalog(connection, "Plankton"))).length).toBe(0);
      expect((await read((connection) => searchCatalog(connection, "Fixture Dawn"))).length).toBeGreaterThan(0);

      // (b) A refresh-built candidate carries the flavor facts; the composition mixes it with schema-15 components.
      await refreshProductionComposition(handle, await configuration("flavor-refresh"));
      expect(activeSet()).not.toBe(before);
      const after = await read((connection) => {
        const sqlite = connection.sqlite;
        const flavored = sqlite.prepare("SELECT DISTINCT printing_id, flavor_name FROM retained_printings WHERE flavor_name IS NOT NULL").all();
        const mixedKinds = sqlite.prepare("SELECT DISTINCT alias_kind FROM retained_printing_name_aliases ORDER BY 1").pluck().all();
        // (c) search by the alternate name, by the Oracle name and a plain fixture name
        const plankton = searchCatalog(connection, "Plankton");
        const oracle = searchCatalog(connection, "Skrelv");
        const fixture = searchCatalog(connection, "Fixture Dawn");
        // (d) imports: flavor name with set+number, wrong name still conflicts
        const preview = (line: string, format: "manabox-deck-text-v1" | "deck-csv-v1" = "manabox-deck-text-v1") =>
          previewDeckFileImport(connection, line, format).rows[0];
        return {
          flavored,
          mixedKinds,
          plankton,
          oracle,
          fixture,
          flavorImport: preview("1 Plankton, Tiny Tyrant (SLD) 1926"),
          oracleImport: preview("1 Skrelv, Defector Mite (SLD) 1926"),
          wrongImport: preview("1 Wrong Name (SLD) 1926"),
          nameOnly: preview("1 Plankton, Tiny Tyrant"),
          csvImport: preview(
            "quantity,name,set_code,collector_number\n1,\"Plankton, Tiny Tyrant\",SLD,1926",
            "deck-csv-v1",
          ),
        };
      });
      expect(after.flavored).toEqual([{ printing_id: skrelvPrintingId, flavor_name: "Plankton, Tiny Tyrant" }]);
      expect(after.mixedKinds).toEqual(["flavor", "printed"]);
      expect(after.plankton[0]).toMatchObject({
        canonicalName: "Skrelv, Defector Mite",
        matchedName: "Plankton, Tiny Tyrant",
      });
      expect(after.oracle[0]).toMatchObject({ canonicalName: "Skrelv, Defector Mite" });
      expect(after.fixture.length).toBeGreaterThan(0);
      expect(after.flavorImport).toMatchObject({ state: "matched", resolution: { printingId: skrelvPrintingId } });
      expect(after.oracleImport).toMatchObject({ state: "matched", resolution: { printingId: skrelvPrintingId } });
      expect(after.wrongImport).toMatchObject({ state: "invalid", resolution: { reason: "printing-name-conflict" } });
      expect(after.nameOnly).toMatchObject({ state: "matched", resolution: { printingId: skrelvPrintingId } });
      expect(after.csvImport).toMatchObject({ state: "matched", resolution: { printingId: skrelvPrintingId } });
    } finally {
      await removeCommanderProfileSetupFixture(root);
    }
  }, 240_000);

  it("logs candidate-build-total and closure-capture before activation-prepare", async () => {
    const root = await mkdtemp(join(tmpdir(), "p1573-stage-"));
    try {
      const { handle } = await createCommanderProfileSetupFixture(root);
      const rows = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8");
      const compressed = gzipSync(`${rows.trimEnd()}\n${JSON.stringify(skrelv)}\n`);
      const archive = join(root, "stage-candidate.gz");
      await writeFile(archive, compressed, { flag: "wx" });
      const generationId = "flavor-stage-timings";
      const configuration: ProductionRefreshConfiguration = {
        candidate: {
          kind: "authored-offline-archive",
          directory: join(dirname(handle.userPath), "components", generationId),
          generationId,
          compressedFilePath: archive,
          compressedSha256: await sha256File(archive),
          minimumRecords: 1,
          retrievedAt: "2026-12-01T00:00:00.000Z",
          bulkItem: {
            id: "40000000-0000-4000-8000-000000000001",
            type: "all_cards",
            name: "Authored flavor names",
            updated_at: "2026-12-01T00:00:00.000Z",
            compressed_size: compressed.length,
            jsonl_download_uri: "https://data.scryfall.io/never-requested-flavor.gz",
          },
        },
      };
      const stages: [string, number][] = [];
      await refreshProductionComposition(handle, configuration, {
        onPerformanceStage: (stage, ms) => stages.push([stage, ms]),
      });
      for (const name of ["candidate-build-total", "closure-capture"]) {
        const times = stages.filter(([stage]) => stage === name).map(([, ms]) => ms);
        expect(times.length).toBeGreaterThan(0);
        for (const ms of times) expect(Number.isFinite(ms) && ms >= 0).toBe(true);
      }
      const firstIndex = (name: string) => stages.findIndex(([stage]) => stage === name);
      expect(firstIndex("candidate-build-total")).toBeGreaterThanOrEqual(0);
      expect(firstIndex("activation-prepare")).toBeGreaterThanOrEqual(0);
      expect(firstIndex("candidate-build-total")).toBeLessThan(firstIndex("activation-prepare"));
    } finally {
      await removeCommanderProfileSetupFixture(root);
    }
  }, 240_000);
});
