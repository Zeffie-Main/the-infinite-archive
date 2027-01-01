import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { compareDeckVersions, deckDocumentSchema, deckIdSchema, neutralSocialPolicy } from "@mtg-tool/shared";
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
import { addDeckVersionTokensSql } from "./deck-version-tokens-schema.js";
import { getActiveDeck, getDeckVersion } from "./deck-store.js";

function inspect(path: string, versionColumns?: string[]) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];
    const columns = db
      .prepare("SELECT name FROM pragma_table_xinfo('deck_versions', 'main')")
      .pluck()
      .all() as string[];
    return {
      schema: catalogSchemaSha256(db),
      rows: tables.map((table) =>
        catalogTableDigest(db, table, table === "deck_versions" ? versionColumns : undefined),
      ),
      sequences: catalogSequencesSha256(db),
      columns,
    };
  } finally {
    db.close();
  }
}

it("defaults deck versions to an empty token list and refuses NULL tokens", ({ onTestFinished }) => {
  const db = new Database(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE deck_versions (id INTEGER PRIMARY KEY); INSERT INTO deck_versions DEFAULT VALUES");
  db.exec(addDeckVersionTokensSql);
  expect(db.prepare("SELECT tokens_json FROM deck_versions").pluck().get()).toBe("[]");
  expect(() => db.prepare("INSERT INTO deck_versions (tokens_json) VALUES (NULL)").run()).toThrow(/NOT NULL/u);
});

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "publishes a split store with deck version tokens, preserving rows and rolling back an interrupted copy",
  async ({ onTestFinished }) => {
    const deckId = deckIdSchema.parse(randomUUID());
    const versionId = randomUUID();
    const createdAt = "2026-12-12T00:00:00.000-05:00";
    const unknown = { state: "unknown", reason: "not-provided" };
    const preferences = {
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
    };
    const fixture = await createNamedCollectionFixture({
      seedOriginal(db) {
        db.prepare("INSERT INTO decks (id, created_at) VALUES (?, ?)").run(deckId, createdAt);
        db.prepare(
          "INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json) VALUES (?, ?, 1, ?, 'Token fixture', 'commander-paper-multiplayer', '', ?)",
        ).run(versionId, deckId, createdAt, JSON.stringify(preferences));
        db.prepare("INSERT INTO deck_heads (deck_id, active_version_id) VALUES (?, ?)").run(deckId, versionId);
      },
    });
    onTestFinished(() => fixture.dispose());
    const source = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    const before = inspect(source.userPath);
    expect(before.columns).not.toContain("tokens_json");
    expect(before.rows.find(({ table }) => table === "deck_versions")?.rows).toBeGreaterThan(0);

    const backupDirectory = join(fixture.root, "tokens-backup");
    const backup = await createProductionCompositionBackup({ ...source, destinationDirectory: backupDirectory });
    const backupManifestSha256 = await sha256File(join(backupDirectory, "backup.json"));
    const options = { ...source, backupDirectory, deckVersionTokensUpgrade: { backupManifestSha256 } };
    const interruptedPath = join(fixture.root, "tokens-interrupted");
    await expect(
      restoreProductionCompositionBackup({
        ...options,
        destinationDirectory: interruptedPath,
        fault(point) {
          if (point === "after-deck-version-tokens-ddl") throw new Error("injected tokens upgrade failure");
        },
      }),
    ).rejects.toThrow("injected tokens upgrade failure");
    await expect(lstat(join(interruptedPath, "restoration.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(inspect(join(interruptedPath, "user.sqlite"))).toEqual(before);
    expect(inspect(source.userPath)).toEqual(before);
    expect(await sha256File(join(backupDirectory, "user.sqlite"))).toBe(backup.userSha256);

    const restored = await restoreProductionCompositionBackup({
      ...source,
      backupDirectory,
      destinationDirectory: join(fixture.root, "tokens-rollback"),
    });
    expect(inspect(restored.userPath)).toEqual(before);

    const upgradedPath = join(fixture.root, "tokens-upgraded");
    const upgraded = await restoreProductionCompositionBackup({ ...options, destinationDirectory: upgradedPath });
    expect(upgraded.upgrade).toMatchObject({ format: "mtg-tool-deck-version-tokens-upgrade-v1", backupManifestSha256 });
    const after = inspect(upgraded.userPath, before.columns);
    expect(after.columns).toEqual([...before.columns, "tokens_json"]);
    expect(after.schema).toBe(upgraded.controls.schemaSha256);
    expect(after.schema).not.toBe(before.schema);
    expect(after.rows).toEqual(before.rows);
    expect(after.sequences).toBe(before.sequences);

    const checkpoint = join(upgradedPath, "restoration.json");
    const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    const stores = await openProductionApplicationStores(handle);
    onTestFinished(() => stores.close());
    const lease = await stores.reader.acquire();
    const tokens = [{ relatedScryfallId: randomUUID(), name: "Zombie", typeLine: "Token Creature — Zombie" }];
    try {
      const existing = getActiveDeck(lease.connection, deckId);
      if (!existing) throw new Error("Expected an existing fixture deck");
      expect(existing.version.tokens).toEqual([]);
      const document = deckDocumentSchema.parse({
        ...existing,
        version: {
          ...existing.version,
          previousVersionId: existing.version.versionId,
          versionId: randomUUID(),
          revision: existing.version.revision + 1,
          tokens,
        },
      });
      await stores.writer.apply(lease, prepareDeckUserWrite(lease.connection, document, existing.version.versionId));
    } finally {
      lease.release();
    }
    const saved = await stores.reader.acquire();
    try {
      const latest = getActiveDeck(saved.connection, deckId);
      if (!latest?.version.previousVersionId) throw new Error("Expected an active fixture revision with history");
      const previous = getDeckVersion(saved.connection, deckId, latest.version.previousVersionId);
      if (!previous) throw new Error("Expected the original fixture revision");
      expect(previous.version.tokens).toEqual([]);
      expect(latest.version.tokens).toEqual(tokens);
      expect(compareDeckVersions(previous, latest).tokensChanged).toBe(true);
    } finally {
      saved.release();
    }

    const secondBackup = join(fixture.root, "tokens-second-backup");
    await createProductionCompositionBackup({ ...handle, destinationDirectory: secondBackup });
    const secondPath = join(fixture.root, "tokens-second");
    await expect(
      restoreProductionCompositionBackup({
        ...handle,
        backupDirectory: secondBackup,
        destinationDirectory: secondPath,
        deckVersionTokensUpgrade: { backupManifestSha256: await sha256File(join(secondBackup, "backup.json")) },
      }),
    ).rejects.toThrow("Deck version tokens column already installed");
    await expect(lstat(secondPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(inspect(source.userPath)).toEqual(before);

    const freshPath = join(fixture.root, "tokens-fresh");
    await initializeProductionCatalogStore({
      conversionDirectory: fixture.paths.converted,
      destinationDirectory: freshPath,
      composition: true,
      commanderFacts: true,
      empty: true,
    });
    expect(inspect(join(freshPath, "user.sqlite")).columns).toContain("tokens_json");
  },
);
