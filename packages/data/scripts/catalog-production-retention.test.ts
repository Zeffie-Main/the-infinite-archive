import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import {
  blockProductionActivation,
  completeProductionCompositionSmoke,
  completeProductionPreviousRecovery,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  readProductionComposition,
  readRetiredComponentIds,
  receiptProvesSource,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import {
  ensureCatalogIdentities,
  openProductionCompositionReadStore,
} from "../src/catalog-production-composition-read-store.js";
import {
  createProductionMappingResolver,
  type ProductionReferencePin,
  productionSourceColumns,
} from "../src/catalog-production-mapping.js";
import { registerProductionReferenceOrigin } from "../src/catalog-production-reference-origins.js";
import {
  type CatalogReferenceControlIdentity,
  catalogSchemaSha256,
  hasRulesProfileFormats,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "../src/catalog-reference-control.js";
import { prepareRulesProfileUserWrite } from "../src/catalog-user-writes.js";
import {
  type CommanderRulesProfileArtifact,
  getActiveCommanderRulesProfile,
} from "../src/commander-rules-profile-store.js";
import { upgradeDeckVersionTokensSchema } from "../src/deck-version-tokens-upgrade.js";
import { narrowRulesProfileFormats, standardPaperArtifact } from "../src/rules-profile-format-fixture.js";
import { upgradeRulesProfileFormatSchema } from "../src/rules-profile-format-upgrade.js";
import { bundleProof } from "./catalog-managed-backup.js";
import { openProductionApplicationStores } from "./catalog-production-application.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { buildProductionCandidate } from "./catalog-production-candidate.js";
import {
  acquireRegisteredProductionClosure,
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupAsEmptyUser,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import {
  type ProductionRefreshConfiguration,
  recoverProductionComposition,
  refreshProductionComposition,
} from "./catalog-production-maintenance.js";
import { planProductionRetention } from "./catalog-production-retention.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

type Card = Record<string, unknown> & { id: string };
type Handle = Awaited<ReturnType<typeof createCommanderProfileSetupFixture>>["handle"];
const legacy = "legacy-baseline";
const card = (last: number) => `20000000-0000-4000-8000-00000000000${last}`;
const oracle = (last: number) => `10000000-0000-4000-8000-00000000000${last}`;

/** One isolated authored store plus the operations the cases below share. */
async function openStore() {
  const root = await mkdtemp(join(tmpdir(), "p1837-"));
  const created = await createCommanderProfileSetupFixture(root);
  const cards = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Card);
  let handle: Handle = created.handle;
  /** `day` orders the versions; `change` edits this version's card list. */
  const configuration = async (id: string, day: number, change: (rows: Card[]) => Card[] = (rows) => rows) => {
    const updatedAt = `2026-10-${String(day).padStart(2, "0")}T09:00:00.000Z`;
    const bytes = gzipSync(
      change(structuredClone(cards))
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    const archive = join(root, `${id}-${dirname(handle.userPath).length}-${Date.now()}.gz`);
    await writeFile(archive, bytes, { flag: "wx" });
    return {
      candidate: {
        kind: "authored-offline-archive",
        directory: join(dirname(handle.userPath), "components", id),
        generationId: id,
        compressedFilePath: archive,
        compressedSha256: await sha256File(archive),
        minimumRecords: 1,
        retrievedAt: updatedAt,
        bulkItem: {
          id: "40000000-0000-4000-8000-000000000001",
          type: "all_cards",
          name: "Authored retention",
          updated_at: updatedAt,
          compressed_size: bytes.length,
          jsonl_download_uri: "https://data.scryfall.io/never-requested-retention.gz",
        },
      },
    } satisfies ProductionRefreshConfiguration;
  };
  const withUser = async <T>(work: (db: Database.Database) => T | Promise<T>): Promise<T> => {
    const db = new Database(handle.userPath, { fileMustExist: true });
    try {
      validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db));
      return await work(db);
    } finally {
      db.close();
    }
  };
  return {
    root,
    artifact: created.artifact,
    get handle() {
      return handle;
    },
    use(next: { userPath: string; controls: CatalogReferenceControlIdentity; receipt?: object }) {
      handle = {
        ...handle,
        userPath: next.userPath,
        controls: next.controls,
        ...(next.receipt ? { legacy: next.receipt as Handle["legacy"] } : {}),
      };
    },
    withUser,
    configuration,
    async update(
      id: string,
      day: number,
      change?: (rows: Card[]) => Card[],
      options?: Parameters<typeof refreshProductionComposition>[2],
    ) {
      return refreshProductionComposition(handle, await configuration(id, day, change), options);
    },
    /** The update as it was before versions could leave: every registered version stays. */
    async untrimmedUpdate(id: string, day: number) {
      const { candidate } = await configuration(id, day);
      const built = await buildProductionCandidate(candidate, { retainProof: true });
      await withUser(async (db) => {
        const closure = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
        try {
          const active = readProductionComposition(db, readProductionActivationSnapshot(db).head.activeSetId!);
          const input = {
            components: [
              { kind: "candidate" as const, generationId: id, manifest: built.manifest, lease: built.proof! },
              ...closure.components,
            ],
            currentGenerationId: id,
            historicalFallbackOrder: [active.currentGenerationId, ...active.historicalFallbackOrder],
            referencePins: active.referencePins,
          };
          const prepared = prepareProductionCompositionActivation(db, input);
          completeProductionCompositionSmoke(db, switchProductionActivation(db, prepared), input);
        } finally {
          closure.close();
          built.proof!.release();
        }
      });
    },
    /** Prepares and switches exactly like an update, then stops as if the app had died. */
    async switched(id: string, day: number, after: (db: Database.Database) => Promise<void> = async () => {}) {
      const built = await buildProductionCandidate((await configuration(id, day)).candidate, { retainProof: true });
      await withUser(async (db) => {
        const closure = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
        try {
          const input = {
            ...planProductionRetention({
              db,
              userPath: handle.userPath,
              composition: readProductionComposition(db, readProductionActivationSnapshot(db).head.activeSetId!),
              components: closure.components,
              next: { kind: "candidate", generationId: id, manifest: built.manifest, lease: built.proof! },
            }),
            currentGenerationId: id,
          };
          expect(input.retirement?.components.length).toBeGreaterThan(0);
          const retired = readRetiredComponentIds(db);
          switchProductionActivation(db, prepareProductionCompositionActivation(db, input));
          // The switch alone retires nothing; only a passed smoke check does.
          expect(readRetiredComponentIds(db)).toEqual(retired);
        } finally {
          closure.close();
          built.proof!.release();
        }
        await after(db);
      });
    },
    /** A failed smoke check, then the recovery that goes back to the previous set. */
    async failed(db: Database.Database) {
      const closure = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
      try {
        const blocked = blockProductionActivation(db, readProductionActivationSnapshot(db), "injected smoke failure");
        completeProductionPreviousRecovery(db, blocked, closure.components, "launched the previous card list");
      } finally {
        closure.close();
      }
    },
    /** Opens the store the way the app does and names what it serves. */
    async serving() {
      const reader = await openProductionCompositionReadStore(handle);
      try {
        const lease = await reader.acquire();
        try {
          const profile = getActiveCommanderRulesProfile(lease.connection);
          return {
            version: lease.generationId,
            // Deck legality needs this row; without it every deck reads "profile-catalog-unavailable".
            profileSource: lease.connection.sqlite
              .prepare("SELECT count(*) FROM source_snapshots WHERE id=?")
              .pluck()
              .get(profile?.catalogSourceSnapshotId ?? null),
          };
        } finally {
          lease.release();
        }
      } finally {
        reader.close();
      }
    },
    /** Makes a rules profile active through the app's own writer, which saves and pins the current version's source. */
    async profile(id: string, artifact: CommanderRulesProfileArtifact = created.artifact): Promise<string> {
      const stores = await openProductionApplicationStores(handle);
      try {
        const lease = await stores.reader.acquire();
        try {
          const plan = prepareRulesProfileUserWrite(lease.connection, {
            artifact: { ...artifact, profileId: `profile-${id}` },
            format: artifact.format,
            catalogSourceSnapshotId: lease.sourceSnapshotId,
            factsSourceSnapshotId: created.factsSourceSnapshotId,
          });
          await stores.writer.apply(lease, plan);
          return lease.sourceSnapshotId;
        } finally {
          lease.release();
        }
      } finally {
        stores.close();
      }
    },
    /** Saves references the way the app's writer does: registry rows, then the immutable origins. */
    save(rows: {
      printings?: [printingId: string, oracleId: string][];
      finishes?: { printing_id: string; finish: string }[];
      pins?: ProductionReferencePin[];
      sources?: Record<string, unknown>[];
    }) {
      return withUser((db) =>
        withCatalogReferenceToken(db, readProductionActivationSnapshot(db).reference, () => {
          const printings = (rows.printings ?? []).map(([printing_id, oracle_id]) => ({
            printing_id,
            oracle_id,
            oracle_id_state: "known",
            oracle_id_reason: null,
          }));
          const images = (rows.pins ?? []).filter((pin) => pin.family === "image");
          ensureCatalogIdentities(db, "catalog_oracle_identities", printings.map(({ oracle_id }) => ({ oracle_id })), [
            "oracle_id",
          ]);
          ensureCatalogIdentities(db, "catalog_printing_identities", printings, ["printing_id"]);
          ensureCatalogIdentities(db, "catalog_finish_identities", rows.finishes ?? [], ["printing_id", "finish"]);
          ensureCatalogIdentities(
            db,
            "catalog_image_identities",
            images.map((pin) => ({ printing_id: pin.key[0], face_index: pin.key[1] })),
            ["printing_id", "face_index"],
          );
          ensureCatalogIdentities(db, "catalog_sources", rows.sources ?? [], ["source_snapshot_id"]);
          for (const pin of rows.pins ?? []) registerProductionReferenceOrigin(db, pin);
          // Each art is the cover of its own saved deck, which is what makes the app read it.
          const deck = db.prepare("SELECT * FROM decks LIMIT 1").get() as Record<string, unknown>;
          for (const { key } of images) {
            const id = `cover-${key[0]}`;
            db.prepare(
              `INSERT INTO decks(${Object.keys(deck).join(",")}) VALUES(${Object.keys(deck).map(() => "?").join(",")})`,
            ).run(...Object.values({ ...deck, id }));
            db.prepare(
              "INSERT INTO deck_presentations(deck_id,artwork_printing_id,artwork_face_index) VALUES(?,?,?)",
            ).run(id, ...key);
          }
        }),
      );
    },
    active: () =>
      withUser((db) => {
        const { head } = readProductionActivationSnapshot(db);
        const composition = readProductionComposition(db, head.activeSetId!);
        return {
          state: head.state,
          composition,
          members: composition.members.map((member) => member.generationId).sort(),
          retired: [...readRetiredComponentIds(db)].sort(),
          epoch: head.switchedReferenceEpoch,
        };
      }),
    folders: async () =>
      (await readdir(join(dirname(handle.userPath), "components"))).filter((name) => !name.endsWith(".json")).sort(),
    priceDays() {
      const db = new Database(join(dirname(handle.userPath), "price-history.sqlite"), { readonly: true });
      try {
        return db
          .prepare("SELECT date(day*86400,'unixepoch') FROM ph_capture ORDER BY day")
          .pluck()
          .all() as string[];
      } finally {
        db.close();
      }
    },
    close: () => removeCommanderProfileSetupFixture(root),
  };
}
const sorted = (...ids: string[]) => [...ids, legacy].sort();
const files = (...ids: string[]) => [...ids, "legacy-catalog.sqlite"].sort();
function priceDays(userPath: string): string[] {
  const db = new Database(join(dirname(userPath), "price-history.sqlite"), { readonly: true });
  try {
    return db.prepare("SELECT date(day*86400,'unixepoch') FROM ph_capture ORDER BY day").pluck().all() as string[];
  } finally {
    db.close();
  }
}
function registeredSourceHash(userPath: string, generationId: string): string {
  const db = new Database(userPath, { readonly: true });
  try {
    const receipt = db
      .prepare("SELECT receipt_json FROM catalog_store_components WHERE generation_id=?")
      .pluck()
      .get(generationId) as string;
    return (JSON.parse(receipt) as { manifest: { source: { contentSha256: string } } }).manifest.source.contentSha256;
  } finally {
    db.close();
  }
}
async function addCachedDownload(userPath: string, updatedAt: string, hash: string, directory: string) {
  const working = join(dirname(userPath), "catalog-refresh");
  await mkdir(working, { recursive: true });
  const lockPath = join(working, "lock.sqlite");
  try {
    await stat(lockPath);
  } catch {
    new Database(lockPath).close();
  }
  await mkdir(join(working, directory), { recursive: true });
  await writeFile(join(working, directory, "all-cards.jsonl.gz"), "authored download");
  const bulkItem = {
    id: "40000000-0000-4000-8000-000000000001",
    type: "all_cards",
    name: "Authored retention",
    updated_at: updatedAt,
    compressed_size: 1,
    jsonl_download_uri: "https://data.scryfall.io/never-requested-retention.gz",
  };
  await writeFile(
    join(working, `latest-${catalogEvidenceSha256(bulkItem)}.json`),
    JSON.stringify({ bulkItem, archiveDirectory: directory, compressedSha256: hash, retrievedAt: updatedAt }),
  );
}

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("card database version retention", () => {
  it("keeps the new, the previous and the legacy version, and deletes files one update later", async () => {
    const store = await openStore();
    try {
      await store.update("v1", 1);
      await store.update("v2", 2);
      expect(await store.active()).toMatchObject({ members: sorted("v1", "v2"), retired: [] });
      expect(store.priceDays()).toEqual(["2026-10-01", "2026-10-02"]);

      // Each version carries one price that the next one changes.
      await store.update("v3", 3, (rows) => rows.map((row) => (row.id === card(2) ? { ...row, prices: { usd: "9.99" } } : row)));
      const third = await store.active();
      expect(third).toMatchObject({ state: "healthy", members: sorted("v2", "v3"), retired: ["v1"] });
      expect(third.composition.historicalFallbackOrder).toEqual(["v2", legacy]);
      expect(third.composition.retirement?.components).toEqual([
        { generationId: "v1", reason: "superseded", receiptSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
      ]);
      // The fallback set still names v1, so its files wait one more update.
      expect(await store.folders()).toEqual(files("v1", "v2", "v3"));
      expect(store.priceDays()).toEqual(["2026-10-01", "2026-10-02", "2026-10-03"]);

      // A folder with a link in it is left whole, and nothing behind the link is touched.
      const outside = join(store.root, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "mine.txt"), "mine");
      const v1 = join(dirname(store.handle.userPath), "components", "v1");
      await symlink(outside, join(v1, "linked"), "junction");
      await store.update("v4", 4);
      expect(await store.folders()).toEqual(files("v1", "v2", "v3", "v4"));
      expect(await readdir(v1)).toContain("catalog.sqlite");
      expect(await readdir(outside)).toEqual(["mine.txt"]);
      await rm(join(v1, "linked"));

      // A reader still holds v2: the update succeeds, the file stays, and the next update removes it.
      const held = join(dirname(store.handle.userPath), "components", "v2", "catalog.sqlite");
      const reader = openCatalogFileGuard(held);
      try {
        await store.update("v5", 5);
        expect(await store.active()).toMatchObject({ members: sorted("v4", "v5"), retired: ["v1", "v2", "v3"] });
        expect(await store.folders()).toEqual(files("v2", "v3", "v4", "v5"));
        expect(await readdir(dirname(held))).toContain("catalog.sqlite");
        reader.assertHeld();
      } finally {
        reader.close();
      }
      await store.update("v6", 6);
      expect(await store.folders()).toEqual(files("v4", "v5", "v6"));
      const prices = new Database(join(dirname(store.handle.userPath), "price-history.sqlite"), { readonly: true });
      try {
        expect(prices.prepare("SELECT cents FROM ph_price WHERE cents IN (325,999) ORDER BY day").pluck().all()).toEqual([
          325, 999, 325,
        ]);
      } finally {
        prices.close();
      }

      // A retired version can't come back under its old identity, and it is refused before any build.
      await expect(store.update("v1", 1)).rejects.toThrow("Candidate is already historical");
      expect(await store.folders()).toEqual(files("v4", "v5", "v6"));

      const backupDirectory = join(store.root, "backup");
      await createProductionCompositionBackup({ ...store.handle, destinationDirectory: backupDirectory });
      expect((await readdir(join(backupDirectory, "components"))).sort()).toEqual(files("v5", "v6"));
      await verifyProductionCompositionBackup(backupDirectory, store.handle);
      const restored = await restoreProductionCompositionBackup({
        ...store.handle,
        backupDirectory,
        destinationDirectory: join(store.root, "restored"),
      });
      const before = await store.active();
      store.use(restored);
      expect(await store.active()).toEqual(before);
      await store.update("v7", 7);
      expect(await store.active()).toMatchObject({ members: sorted("v6", "v7") });
      expect(await store.folders()).toEqual(files("v5", "v6", "v7"));

      // Tampering: a missing, forged or doubled retirement record refuses the store.
      await store.withUser((db) => {
        const setId = readProductionActivationSnapshot(db).head.activeSetId!;
        const tampered = (change: (composition: ReturnType<typeof readProductionComposition>) => void) => {
          const bytes = db.serialize();
          bytes[18] = bytes[19] = 1; // An in-memory copy can't open in WAL mode.
          const copy = new Database(bytes);
          try {
            copy.exec("DROP TRIGGER IF EXISTS production_composition_update");
            for (const name of copy
              .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='catalog_set_compositions'")
              .pluck()
              .all() as string[])
              copy.exec(`DROP TRIGGER "${name}"`);
            const composition = structuredClone(readProductionComposition(copy, setId));
            change(composition);
            copy
              .prepare("UPDATE catalog_set_compositions SET composition_json=?,composition_sha256=? WHERE set_id=?")
              .run(JSON.stringify(composition), catalogEvidenceSha256(composition), setId);
            productionCompositionExtensionFor(copy).validate(copy);
          } finally {
            copy.close();
          }
        };
        expect(() => tampered(() => {})).not.toThrow();
        expect(() => tampered((value) => delete value.retirement)).toThrow("missing without a retirement record");
        expect(() => tampered((value) => (value.retirement!.components[0]!.receiptSha256 = "0".repeat(64)))).toThrow(
          "Retired component receipt changed",
        );
        expect(() => tampered((value) => (value.retirement!.components[0]!.generationId = "v4"))).toThrow();
        expect(() => tampered((value) => value.retirement!.components.push(value.retirement!.components[0]!))).toThrow(
          "Duplicate component retirement record",
        );
      });
    } finally {
      await store.close();
    }
  }, 600_000);

  it("carries captured price history through composition backup, restore and empty-user restore", async () => {
    const store = await openStore();
    try {
      await store.update("v1", 1);
      await store.update("v2", 2);
      expect(store.priceDays()).toEqual(["2026-10-01", "2026-10-02"]);
      const backupDirectory = join(store.root, "history-backup");
      const manifest = await createProductionCompositionBackup({
        ...store.handle,
        destinationDirectory: backupDirectory,
      });
      expect(manifest.priceHistory).toMatchObject({ captureDays: 2 });
      expect(manifest.priceHistory?.sizeBytes).toBeGreaterThan(0);
      expect(await readdir(backupDirectory)).toContain("price-history.sqlite");
      expect(await verifyProductionCompositionBackup(backupDirectory, store.handle)).toEqual(manifest);
      await bundleProof(backupDirectory);

      const restored = await restoreProductionCompositionBackup({
        ...store.handle,
        backupDirectory,
        destinationDirectory: join(store.root, "restored-history"),
      });
      expect(priceDays(restored.userPath)).toEqual(["2026-10-01", "2026-10-02"]);

      const empty = await restoreProductionCompositionBackupAsEmptyUser({
        backupDirectory,
        backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")),
        destinationDirectory: join(store.root, "empty-history"),
      });
      expect(priceDays(empty.userPath)).toEqual(["2026-10-01", "2026-10-02"]);

      const tampered = join(store.root, "tampered-history");
      await cp(backupDirectory, tampered, { recursive: true });
      const tamperedFile = join(tampered, "price-history.sqlite");
      unsealOwnedWindowsFile(tamperedFile);
      await writeFile(tamperedFile, Buffer.concat([await readFile(tamperedFile), Buffer.from("x")]));
      await expect(verifyProductionCompositionBackup(tampered, store.handle)).rejects.toThrow(/price history/i);
      const refusedRestore = join(store.root, "refused-tampered");
      await expect(
        restoreProductionCompositionBackup({
          ...store.handle,
          backupDirectory: tampered,
          destinationDirectory: refusedRestore,
        }),
      ).rejects.toThrow();
      await expect(stat(refusedRestore)).rejects.toThrow();

      const missing = join(store.root, "missing-history");
      await cp(backupDirectory, missing, { recursive: true });
      const missingFile = join(missing, "price-history.sqlite");
      unsealOwnedWindowsFile(missingFile);
      await unlink(missingFile);
      await expect(verifyProductionCompositionBackup(missing, store.handle)).rejects.toThrow(
        /Unclassified backup files/u,
      );
      const refusedMissingRestore = join(store.root, "refused-missing");
      await expect(
        restoreProductionCompositionBackup({
          ...store.handle,
          backupDirectory: missing,
          destinationDirectory: refusedMissingRestore,
        }),
      ).rejects.toThrow();
      await expect(stat(refusedMissingRestore)).rejects.toThrow();

      await unlink(join(dirname(store.handle.userPath), "price-history.sqlite"));
      const noHistory = join(store.root, "no-history-backup");
      const without = await createProductionCompositionBackup({
        ...store.handle,
        destinationDirectory: noHistory,
      });
      expect(without.priceHistory).toBeUndefined();
      expect(await readdir(noHistory)).not.toContain("price-history.sqlite");
      expect(await verifyProductionCompositionBackup(noHistory, store.handle)).toEqual(without);
      await bundleProof(noHistory);
      const restoredWithout = await restoreProductionCompositionBackup({
        ...store.handle,
        backupDirectory: noHistory,
        destinationDirectory: join(store.root, "restored-no-history"),
      });
      expect(await readdir(dirname(restoredWithout.userPath))).not.toContain("price-history.sqlite");
    } finally {
      await store.close();
    }
  }, 600_000);

  it("keeps a version while a printing, finish, token or art is saved only there, but not for its source", async () => {
    const store = await openStore();
    try {
      // Tokens live in a column this older authored store doesn't have yet.
      store.use({
        userPath: store.handle.userPath,
        controls: await store.withUser((db) => {
          db.pragma("recursive_triggers=ON");
          return upgradeDeckVersionTokensSchema(db, store.handle.controls).controls;
        }),
      });
      const extra = (rows: Card[], last: number, change: Record<string, unknown> = {}): Card[] => [
        ...rows,
        { ...rows[2]!, id: card(last), oracle_id: oracle(last), name: `Fixture ${last}`, collector_number: `X${last}`, layout: "normal", ...change },
      ];
      const noArt = { image_uris: undefined, image_status: "missing" };

      await store.update("printing", 1, (rows) => extra(rows, 4));
      await store.save({ printings: [[card(4), oracle(4)]] });
      await store.update("finish", 2, (rows) =>
        rows.map((row) => (row.id === card(2) ? { ...row, finishes: ["nonfoil", "foil"] } : row)),
      );
      await store.save({
        printings: [[card(2), oracle(1)]],
        finishes: [{ printing_id: card(2), finish: "foil" }],
      });
      await store.update("token", 3, (rows) => extra(rows, 5, { layout: "token" }));
      await store.withUser((db) => {
        // Saved deck versions never change in the app, so the authored store lifts its triggers for this one write.
        const triggers = db
          .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='deck_versions'")
          .all() as { name: string; sql: string }[];
        const tokens = [
          { relatedScryfallId: card(5), name: "Fixture 5" },
          { relatedScryfallId: "99999999-0000-4000-8000-000000000009", name: "In no version" },
        ];
        db.transaction(() => {
          for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
          const written = db.prepare("UPDATE deck_versions SET tokens_json=?").run(JSON.stringify(tokens));
          expect(written.changes).toBeGreaterThan(0);
          for (const { sql } of triggers) db.exec(sql);
        })();
      });
      await store.update("art", 4, (rows) => extra(rows, 6));
      await store.save({
        printings: [[card(6), oracle(6)]],
        pins: [{ family: "image", key: [card(6), -1], generationId: "art" }],
      });
      await store.update("source", 5, (rows) => extra(rows, 6, noArt));
      const source = await store.withUser(() => {
        const db = new Database(join(dirname(store.handle.userPath), "components", "source", "catalog.sqlite"), {
          readonly: true,
        });
        try {
          return db
            .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
              provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots`)
            .all() as Record<string, unknown>[];
        } finally {
          db.close();
        }
      });
      expect(source).toHaveLength(1);
      const sourcePin: ProductionReferencePin = {
        family: "source",
        key: [String(source[0]!.source_snapshot_id)],
        generationId: "source",
      };
      await store.save({ sources: source, pins: [sourcePin] });
      // This version's art also exists in every later version.
      await store.update("plain", 6, (rows) => extra(rows, 6, noArt));
      const art: ProductionReferencePin = { family: "image", key: [card(2), 0], generationId: "plain" };
      await store.save({ printings: [[card(2), oracle(1)]], pins: [art] });
      await store.update("next", 7, (rows) => extra(rows, 6, noArt));
      await store.update("last", 8, (rows) => extra(rows, 6, noArt));

      const holders = ["printing", "finish", "token", "art"];
      const checkArt = async (current: string, serving: string) => {
        const { composition, members, retired } = await store.active();
        expect(members).toEqual(sorted(...holders, current, serving));
        expect(composition.referencePins).toContainEqual({ ...art, generationId: serving });
        expect(composition.referencePins).toContainEqual({ family: "image", key: [card(6), -1], generationId: "art" });
        // The source goes on naming its own version, which has left.
        expect(composition.referencePins).toContainEqual(sourcePin);
        // The original fact stays readable.
        expect(
          await store.withUser((db) =>
            db.prepare("SELECT generation_id FROM catalog_reference_origins WHERE key_json=?").pluck().get(JSON.stringify(art.key)),
          ),
        ).toBe("plain");
        const reader = await openProductionCompositionReadStore(store.handle);
        try {
          const read = await reader.acquire();
          try {
            expect(
              read.connection.sqlite
                .prepare(
                  "SELECT printing_id,face_index,normal_uri FROM original_art_images WHERE printing_id IN (?,?) ORDER BY 1",
                )
                .all(card(2), card(6)),
            ).toEqual([
              { printing_id: card(2), face_index: 0, normal_uri: expect.stringContaining(card(2)) },
              { printing_id: card(6), face_index: -1, normal_uri: expect.stringContaining(card(3)) },
            ]);
          } finally {
            read.release();
          }
        } finally {
          reader.close();
        }
        return retired;
      };
      expect(await checkArt("last", "next")).toEqual(["plain", "source"]);

      // The moved pin survives a backup, and moves again when its new version leaves.
      const backupDirectory = join(store.root, "backup");
      await createProductionCompositionBackup({ ...store.handle, destinationDirectory: backupDirectory });
      store.use(
        await restoreProductionCompositionBackup({
          ...store.handle,
          backupDirectory,
          destinationDirectory: join(store.root, "restored"),
        }),
      );
      expect(await checkArt("last", "next")).toEqual(["plain", "source"]);
      await store.update("final", 9, (rows) => extra(rows, 6, noArt));
      expect(await checkArt("final", "last")).toEqual(["next", "plain", "source"]);
    } finally {
      await store.close();
    }
  }, 600_000);

  it("updates a full store, keeps an unsaved price day, and survives failed and interrupted switches", async () => {
    const store = await openStore();
    try {
      const old = Array.from({ length: 9 }, (_, index) => `old-${index + 1}`);
      for (const [index, id] of old.entries()) await store.untrimmedUpdate(id, index + 1);
      const full = await store.active();
      expect(full.members).toEqual(sorted(...old));
      const backupDirectory = join(store.root, "full-backup");
      await createProductionCompositionBackup({ ...store.handle, destinationDirectory: backupDirectory });

      // An update cancelled after preparation retires nothing.
      await expect(
        store.update("cancelled", 10, undefined, {
          fault(point) {
            if (point === "after-preparation") throw new Error("injected cancel");
          },
        }),
      ).rejects.toThrow("injected cancel");
      expect(await store.active()).toEqual(full);
      expect(await store.folders()).toEqual(files(...old, "cancelled"));

      // A failed smoke check goes back to the full previous set: every old version is still there.
      await store.switched("failed", 11, store.failed);
      const recovered = await store.active();
      expect(recovered).toMatchObject({ state: "healthy", members: full.members, retired: ["cancelled", "failed"] });
      expect(recovered.composition.currentGenerationId).toBe("old-9");
      expect(await store.folders()).toEqual(files(...old, "cancelled", "failed"));

      // A crash between switch and clean-up: the next start finishes the switch, the next update deletes.
      await store.switched("crashed", 12);
      await recoverProductionComposition(store.handle);
      const crashed = await store.active();
      expect(crashed).toMatchObject({ state: "healthy", members: sorted("old-9", "crashed") });
      expect(crashed.retired).toEqual([...old.slice(0, 8), "cancelled", "failed"].sort());
      expect(await store.folders()).toEqual(files(...old, "cancelled", "failed", "crashed"));
      await store.update("after", 13);
      expect(await store.folders()).toEqual(files("old-9", "crashed", "after"));
      expect(store.priceDays()).toEqual(
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((day) => `2026-10-${String(day).padStart(2, "0")}`),
      );

      // A backup from before versions could leave restores in full, and its next update trims it.
      store.use(
        await restoreProductionCompositionBackup({
          ...store.handle,
          backupDirectory,
          destinationDirectory: join(store.root, "restored-full"),
        }),
      );
      expect(await store.active()).toEqual(full);
      // Without a usable price history nothing may leave, and a full store refuses before the build.
      const history = join(dirname(store.handle.userPath), "price-history.sqlite");
      await mkdir(history);
      await expect(store.update("refused", 14)).rejects.toThrow("still needs too many older card database versions");
      expect(await store.folders()).toEqual(files(...old));
      expect(await store.active()).toEqual(full);
      await rm(history, { recursive: true });
      await store.update("trimmed", 14);
      expect(await store.active()).toMatchObject({
        members: sorted("old-9", "trimmed"),
        retired: old.slice(0, 8),
      });
      await store.update("cleaned", 15);
      expect(await store.folders()).toEqual(files("old-9", "trimmed", "cleaned"));
    } finally {
      await store.close();
    }
  }, 900_000);

  it("lets go of versions that only older rules profiles name, and proves their sources from the receipts", async () => {
    const store = await openStore();
    try {
      const old = Array.from({ length: 9 }, (_, index) => `old-${index + 1}`);
      const sources: string[] = [];
      for (const [index, id] of old.entries()) {
        await store.untrimmedUpdate(id, index + 1);
        sources.push(await store.profile(id));
      }
      const full = await store.active();
      expect(full.members).toEqual(sorted(...old));
      const sourcePins = (pins: readonly ProductionReferencePin[]) => pins.filter((pin) => pin.family === "source");
      const pins = old.map((generationId, index) => ({ family: "source", key: [sources[index]!], generationId }));
      const byVersion = (left: { generationId: string }, right: { generationId: string }) =>
        left.generationId < right.generationId ? -1 : 1;
      const checkPins = async (extra: typeof pins = []) =>
        expect(sourcePins((await store.active()).composition.referencePins).sort(byVersion)).toEqual(
          [...pins, ...extra].sort(byVersion),
        );

      /** A copy in memory whose saved source of `old-1` differs in one column. */
      const changedSource = <T>(db: Database.Database, column: string, work: (copy: Database.Database) => T): T => {
        const bytes = db.serialize();
        bytes[18] = bytes[19] = 1; // An in-memory copy can't open in WAL mode.
        const copy = new Database(bytes);
        try {
          changeSource(copy, column);
          return work(copy);
        } finally {
          copy.close();
        }
      };
      const changeSource = (db: Database.Database, column: string) => {
        const triggers = db
          .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='catalog_sources'")
          .all() as { name: string; sql: string }[];
        for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
        db.pragma("ignore_check_constraints=ON");
        const value = { provider_updated_state: "unknown", provider_updated_reason: "changed" }[column] ?? "0".repeat(64);
        const changed = db
          .prepare(`UPDATE catalog_sources SET ${column}=? WHERE source_snapshot_id=?`)
          .run(value, sources[0]);
        expect(changed.changes).toBe(1);
        for (const { sql } of triggers) db.exec(sql);
      };
      const [first] = pins as [ProductionReferencePin];
      await store.withUser(async (db) => {
        // Each column counts, and only the version's own registered source proves a pin.
        expect(receiptProvesSource(db, first)).toBe(true);
        expect(receiptProvesSource(db, { ...first, generationId: "old-2" })).toBe(false);
        expect(receiptProvesSource(db, { ...first, generationId: legacy })).toBe(false);
        for (const column of productionSourceColumns)
          expect([column, changedSource(db, column, (copy) => receiptProvesSource(copy, first))]).toEqual([column, false]);
        // A source its receipt doesn't prove holds its version, as before.
        const closure = await acquireRegisteredProductionClosure(db, store.handle.userPath, store.handle);
        try {
          const plan = (copy: Database.Database) =>
            planProductionRetention({
              db: copy,
              userPath: store.handle.userPath,
              composition: full.composition,
              components: closure.components,
            })
              .components.map((component) => component.generationId)
              .sort();
          expect(plan(db)).toEqual(sorted("old-9"));
          expect(changedSource(db, "content_sha256", plan)).toEqual(sorted("old-1", "old-9"));
        } finally {
          closure.close();
        }
      });

      // A failed switch: the previous version is still served, with every version it had.
      await store.switched("failed", 10, store.failed);
      expect(await store.active()).toMatchObject({ state: "healthy", members: full.members, retired: ["failed"] });
      expect(await store.serving()).toEqual({ version: "old-9", profileSource: 1 });
      await checkPins();

      // The next update trims the full store down to the new, the previous and the legacy version.
      await store.update("new", 11);
      const retired = [...old.slice(0, 8), "failed"].sort();
      expect(await store.active()).toMatchObject({ state: "healthy", members: sorted("old-9", "new"), retired });
      expect(await store.serving()).toEqual({ version: "new", profileSource: 1 });
      await checkPins();

      // The active rules profile still names old-9, so old-9 stays although it is no longer the previous version.
      await store.update("second", 12);
      expect(await store.folders()).toEqual(files("old-9", "new", "second"));
      expect(await store.active()).toMatchObject({ members: sorted("old-9", "new", "second"), retired });
      expect(await store.serving()).toEqual({ version: "second", profileSource: 1 });
      const restoreEmpty = async (name: string) => {
        const backupDirectory = join(store.root, name);
        await createProductionCompositionBackup({ ...store.handle, destinationDirectory: backupDirectory });
        await verifyProductionCompositionBackup(backupDirectory, store.handle);
        const kept = store.handle;
        const { members } = await store.active();
        store.use(
          await restoreProductionCompositionBackupAsEmptyUser({
            backupDirectory,
            backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")),
            destinationDirectory: join(store.root, `${name}-empty`),
          }),
        );
        const { composition, ...active } = await store.active();
        expect(active).toMatchObject({ state: "healthy", members, retired: [] });
        const result = { ...(await store.serving()), pins: sourcePins(composition.referencePins) };
        store.use({ ...kept, receipt: kept.legacy });
        return { backupDirectory, result };
      };
      expect((await restoreEmpty("held")).result).toEqual({ version: "second", profileSource: 1, pins: [pins[8]] });

      // Once the profile names the current version, old-9 leaves with the next update.
      const second = { family: "source", key: [await store.profile("second")], generationId: "second" };
      await store.update("third", 13);
      const trimmed = await store.active();
      expect(trimmed).toMatchObject({ members: sorted("second", "third"), retired: [...retired, "new", "old-9"].sort() });
      expect(await store.serving()).toEqual({ version: "third", profileSource: 1 });
      await checkPins([second]);
      const { backupDirectory, result } = await restoreEmpty("trimmed");
      expect(result).toEqual({ version: "third", profileSource: 1, pins: [second] });
      const original = store.handle;
      store.use(
        await restoreProductionCompositionBackup({
          ...store.handle,
          backupDirectory,
          destinationDirectory: join(store.root, "restored"),
        }),
      );
      expect(await store.active()).toEqual(trimmed);
      expect(await store.serving()).toEqual({ version: "third", profileSource: 1 });
      store.use({ ...original, receipt: original.legacy });

      await store.withUser(async (db) => {
        const closure = await acquireRegisteredProductionClosure(db, store.handle.userPath, store.handle);
        try {
          const resolve = (pin: ProductionReferencePin, proven: [string, string][]) => {
            const resolver = createProductionMappingResolver({
              components: closure.components,
              currentGenerationId: "third",
              historicalFallbackOrder: ["second", legacy],
              referencePins: [pin],
              retiredSources: new Map(proven),
            });
            try {
              return resolver.resolve([{ family: pin.family, key: pin.key }]);
            } finally {
              resolver.close();
            }
          };
          expect(resolve(first, [[sources[0]!, "old-1"]])).toEqual([
            { ...first, sourceSnapshotId: sources[0], reason: "original-source" },
          ]);
          // Any other pin on a version that is gone is refused.
          for (const [pin, proven] of [
            [first, []],
            [first, [[sources[0]!, "old-2"]]],
            [first, [[sources[1]!, "old-1"]]],
            [{ family: "image", key: [sources[0]!, 0], generationId: "old-1" }, [[sources[0]!, "old-1"]]],
          ] as [ProductionReferencePin, [string, string][]][])
            expect(() => resolve(pin, proven)).toThrow("Invalid production reference pin");
        } finally {
          closure.close();
        }
      });

      // A changed source of a version that is gone is refused, in a backup and at startup.
      const user = join(backupDirectory, "user.sqlite");
      const manifestPath = join(backupDirectory, "backup.json");
      unsealOwnedWindowsDirectory(backupDirectory);
      for (const path of [user, manifestPath]) unsealOwnedWindowsFile(path);
      const saved = new Database(user, { fileMustExist: true });
      changeSource(saved, "content_sha256");
      saved.close();
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
      await writeFile(
        manifestPath,
        JSON.stringify({ ...manifest, userSha256: await sha256File(user), userSizeBytes: (await stat(user)).size }),
      );
      await expect(verifyProductionCompositionBackup(backupDirectory, store.handle)).rejects.toThrow(
        "Backup original source provenance changed",
      );
      await store.withUser((db) => changeSource(db, "content_sha256"));
      await expect(store.serving()).rejects.toThrow("User catalog source provenance differs from verified catalog");
    } finally {
      await store.close();
    }
  }, 900_000);

  it("keeps the version every format's active rules profile names, also through an empty restore", async () => {
    const store = await openStore();
    try {
      const restoreEmpty = async (name: string) => {
        const backupDirectory = join(store.root, name);
        await createProductionCompositionBackup({ ...store.handle, destinationDirectory: backupDirectory });
        const kept = store.handle;
        store.use(
          await restoreProductionCompositionBackupAsEmptyUser({
            backupDirectory,
            backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")),
            destinationDirectory: join(store.root, `${name}-empty`),
          }),
        );
        const result = { serving: await store.serving(), heads: await heads() };
        expect(await store.withUser(hasRulesProfileFormats)).toBe(true);
        store.use({ ...kept, receipt: kept.legacy });
        return result;
      };
      const heads = () =>
        store.withUser((db) =>
          db.prepare("SELECT format,profile_id FROM commander_rules_profile_heads ORDER BY format").raw().all(),
        );
      const commander = (id: string) => ["commander-paper-multiplayer", `profile-${id}`];
      const standard = ["standard-paper", "profile-standard"];

      // A backup whose rules tables take Commander only restores without cards into the current shape.
      await store.update("v1", 1);
      await store.profile("v1");
      await store.withUser(narrowRulesProfileFormats);
      const before = new Database(store.handle.userPath, { readonly: true });
      const schemaSha256 = catalogSchemaSha256(before);
      before.close();
      store.use({ userPath: store.handle.userPath, controls: { ...store.handle.controls, schemaSha256 } });
      expect(await restoreEmpty("narrow")).toEqual({
        serving: { version: "v1", profileSource: 1 },
        heads: [commander("v1")],
      });
      const { controls } = await store.withUser((db) => {
        db.pragma("foreign_keys=ON");
        db.pragma("recursive_triggers=ON");
        return upgradeRulesProfileFormatSchema(db, store.handle.controls);
      });
      store.use({ userPath: store.handle.userPath, controls });

      // Standard keeps naming v1 while Commander moves on to v2 and the card list to v4.
      await store.profile("standard", standardPaperArtifact(store.artifact.bannedEnglishNames));
      expect(await heads()).toEqual([commander("v1"), standard]);
      await store.update("v2", 2);
      await store.profile("v2");
      await store.update("v3", 3);
      await store.update("v4", 4);
      expect(await store.active()).toMatchObject({ members: sorted("v1", "v2", "v3", "v4"), retired: [] });
      await store.update("v5", 5);
      expect(await store.active()).toMatchObject({ members: sorted("v1", "v2", "v4", "v5"), retired: ["v3"] });
      expect(await heads()).toEqual([commander("v2"), standard]);
      expect(await restoreEmpty("both")).toEqual({
        serving: { version: "v5", profileSource: 1 },
        heads: [commander("v2"), standard],
      });
    } finally {
      await store.close();
    }
  }, 600_000);

  it("removes the cached downloads of retired versions, also when their component folder is gone", async () => {
    const store = await openStore();
    try {
      const price = (usd: string) => (rows: Card[]) =>
        rows.map((row) => (row.id === card(2) ? { ...row, prices: { ...(row.prices as Record<string, unknown>), usd } } : row));
      await store.update("v1", 1, price("1.01"));
      await store.update("v2", 2, price("1.02"));
      await store.update("v3", 3, price("1.03"));
      const [v1, v2, v3] = ["v1", "v2", "v3"].map((id) => registeredSourceHash(store.handle.userPath, id));
      expect(new Set([v1, v2, v3]).size).toBe(3);
      const downloads = join(dirname(store.handle.userPath), "catalog-refresh");
      await addCachedDownload(store.handle.userPath, "2026-10-01T09:00:00.000Z", v1!, "download-v1");
      await addCachedDownload(store.handle.userPath, "2026-10-02T09:00:00.000Z", v2!, "download-v2");
      // v1 is retired but still named by the previous set, so its download waits one more update.
      await store.update("v4", 4, price("1.04"));
      expect(await readdir(downloads)).not.toContain("download-v1");
      expect(await readdir(downloads)).toContain("download-v2");
      const v4 = registeredSourceHash(store.handle.userPath, "v4");
      await addCachedDownload(store.handle.userPath, "2026-10-04T09:00:00.000Z", v4, "download-v4");
      await store.update("v5", 5, price("1.05"));
      expect(await readdir(downloads)).not.toContain("download-v2");
      expect(await readdir(downloads)).toContain("download-v4");
      // The old install state: a retired version's download stays after its component folder is already gone.
      expect(await store.folders()).not.toContain("v1");
      await addCachedDownload(store.handle.userPath, "2026-10-01T09:00:00.000Z", v1!, "download-v1old");
      await store.update("v6", 6, price("1.06"));
      expect(await readdir(downloads)).not.toContain("download-v1old");
      expect(await readdir(downloads)).toContain("download-v4");
    } finally {
      await store.close();
    }
  }, 600_000);
});
