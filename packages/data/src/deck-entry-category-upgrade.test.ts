import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../scripts/catalog-production-application.js";
import { initializeProductionCatalogStore } from "../scripts/catalog-production-bootstrap.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "../scripts/catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "../scripts/named-collection-api-fixture.js";
import { sha256File } from "./backup.js";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import { catalogSchemaSha256 } from "./catalog-reference-control.js";
import { prepareDeckUserWrite } from "./catalog-user-writes.js";
import { addDeckEntryCategorySql } from "./deck-entry-category-upgrade.js";
import { getActiveDeck } from "./deck-store.js";

function inspect(path: string, entryColumns?: string[]) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];
    const columns = db.prepare("SELECT name FROM pragma_table_xinfo('deck_entries', 'main')").pluck().all() as string[];
    return {
      schema: catalogSchemaSha256(db),
      rows: tables.map((table) => catalogTableDigest(db, table, table === "deck_entries" ? entryColumns : undefined)),
      sequences: catalogSequencesSha256(db),
      columns,
    };
  } finally {
    db.close();
  }
}

it("adds a nullable category and enforces the migration's trimmed length bounds", ({ onTestFinished }) => {
  const db = new Database(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE deck_entries (id INTEGER PRIMARY KEY); INSERT INTO deck_entries DEFAULT VALUES");
  db.exec(addDeckEntryCategorySql);
  expect(db.prepare("SELECT category FROM deck_entries").pluck().get()).toBeNull();
  const insert = db.prepare("INSERT INTO deck_entries (category) VALUES (?)");
  insert.run(" x ");
  insert.run("x".repeat(60));
  expect(() => insert.run(" ")).toThrow(/deck_entries_category_check/u);
  expect(() => insert.run("x".repeat(61))).toThrow(/deck_entries_category_check/u);
});

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "publishes a categorized split store, preserving rows and rolling back an interrupted copy",
  async ({ onTestFinished }) => {
    const fixture = await createNamedCollectionFixture();
    onTestFinished(() => fixture.dispose());
    const source = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    const before = inspect(source.userPath);
    expect(before.columns).not.toContain("category");
    expect(before.rows.find(({ table }) => table === "deck_entries")?.rows).toBeGreaterThan(0);

    const backupDirectory = join(fixture.root, "category-backup");
    const backup = await createProductionCompositionBackup({ ...source, destinationDirectory: backupDirectory });
    const backupManifestSha256 = await sha256File(join(backupDirectory, "backup.json"));
    const options = { ...source, backupDirectory, deckEntryCategoryUpgrade: { backupManifestSha256 } };
    const interruptedPath = join(fixture.root, "category-interrupted");
    await expect(
      restoreProductionCompositionBackup({
        ...options,
        destinationDirectory: interruptedPath,
        fault(point) {
          if (point === "after-deck-entry-category-ddl") throw new Error("injected category upgrade failure");
        },
      }),
    ).rejects.toThrow("injected category upgrade failure");
    await expect(lstat(join(interruptedPath, "restoration.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(inspect(join(interruptedPath, "user.sqlite"))).toEqual(before);
    expect(inspect(source.userPath)).toEqual(before);
    expect(await sha256File(join(backupDirectory, "user.sqlite"))).toBe(backup.userSha256);

    const upgradedPath = join(fixture.root, "category-upgraded");
    const upgraded = await restoreProductionCompositionBackup({ ...options, destinationDirectory: upgradedPath });
    expect(upgraded.upgrade).toMatchObject({ format: "mtg-tool-deck-entry-category-upgrade-v1", backupManifestSha256 });
    const after = inspect(upgraded.userPath, before.columns);
    expect(after.columns).toEqual([...before.columns, "category"]);
    expect(after.schema).toBe(upgraded.controls.schemaSha256);
    expect(after.schema).not.toBe(before.schema);
    expect(after.rows).toEqual(before.rows);
    expect(after.sequences).toBe(before.sequences);

    const checkpoint = join(upgradedPath, "restoration.json");
    const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    const stores = await openProductionApplicationStores(handle);
    onTestFinished(() => stores.close());
    const lease = await stores.reader.acquire();
    const createdAt = "2026-12-03T00:00:00.000-05:00";
    const unknown = { state: "unknown", reason: "not-provided" };
    const document = deckDocumentSchema.parse({
      schemaVersion: 1,
      deckId: randomUUID(),
      createdAt,
      version: {
        versionId: randomUUID(),
        revision: 1,
        previousVersionId: null,
        createdAt,
        title: "Category fixture",
        format: "commander-paper-multiplayer",
        notes: "",
        preferences: {
          schemaVersion: 1,
          budget: unknown,
          collectionMode: unknown,
          availability: unknown,
          strategy: unknown,
          normalizedStrategyTags: unknown,
          powerIntent: unknown,
          complexity: unknown,
          proxies: unknown,
          infiniteCombos: unknown,
          tutors: unknown,
          reservedList: unknown,
          protectedCards: [],
          dislikedCards: [],
          printingChoices: {
            gameMedium: "paper",
            preferredLanguages: unknown,
            allowedFinishes: unknown,
            conditions: unknown,
          },
          socialPolicy: neutralSocialPolicy(),
        },
        entries: [
          {
            entryId: randomUUID(),
            board: "mainboard",
            quantity: 1,
            name: "Unresolved fixture",
            identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
            printing: { state: "unlocked" },
          },
        ],
      },
    });
    try {
      await stores.writer.apply(lease, prepareDeckUserWrite(lease.connection, document));
    } finally {
      lease.release();
    }
    const saved = await stores.reader.acquire();
    try {
      expect(getActiveDeck(saved.connection, document.deckId)?.version.entries).toStrictEqual(document.version.entries);
    } finally {
      saved.release();
    }

    const secondBackup = join(fixture.root, "category-second-backup");
    await createProductionCompositionBackup({ ...handle, destinationDirectory: secondBackup });
    const secondPath = join(fixture.root, "category-second");
    await expect(
      restoreProductionCompositionBackup({
        ...handle,
        backupDirectory: secondBackup,
        destinationDirectory: secondPath,
        deckEntryCategoryUpgrade: { backupManifestSha256: await sha256File(join(secondBackup, "backup.json")) },
      }),
    ).rejects.toThrow("Deck entry category column already installed");
    await expect(lstat(secondPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(inspect(source.userPath)).toEqual(before);

    const freshPath = join(fixture.root, "category-fresh");
    await initializeProductionCatalogStore({
      conversionDirectory: fixture.paths.converted,
      destinationDirectory: freshPath,
      composition: true,
      commanderFacts: true,
      empty: true,
    });
    expect(inspect(join(freshPath, "user.sqlite")).columns).toContain("category");
  },
);
