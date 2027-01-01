import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { type DeckPreferenceSnapshot, deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifiedBackup, restoreVerifiedBackup } from "./backup.js";
import { activateStagedCatalog } from "./catalog-activation.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { applyCollectionImport } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { createDeck, getActiveDeck } from "./deck-store.js";
import { migrateDatabase } from "./migrations.js";
import {
  capturePriceHistory,
  openPriceHistory,
  PRICE_HISTORY_FILENAME,
  readPrintingPriceTrend,
} from "./price-history.js";

const gzipAsync = promisify(gzip);
const catalogFixture = new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url);
const PRINTING = "20000000-0000-4000-8000-000000000002";
const ORACLE = "10000000-0000-4000-8000-000000000001";
const unknown = { state: "unknown", reason: "not-provided" } as const;
const preferences: DeckPreferenceSnapshot = {
  schemaVersion: 1,
  budget: unknown,
  collectionMode: { state: "known", value: "owned-only" },
  availability: { state: "known", value: "preserve-assembled" },
  strategy: unknown,
  normalizedStrategyTags: unknown,
  powerIntent: unknown,
  complexity: unknown,
  proxies: { state: "known", value: "disallow" },
  infiniteCombos: unknown,
  tutors: unknown,
  reservedList: unknown,
  protectedCards: [],
  dislikedCards: [],
  printingChoices: {
    gameMedium: "paper",
    preferredLanguages: { state: "known", value: ["en"] },
    allowedFinishes: unknown,
    conditions: unknown,
  },
  socialPolicy: neutralSocialPolicy(),
};

const directories: string[] = [];
const substLetters: string[] = [];
afterEach(async () => {
  for (const letter of substLetters.splice(0)) {
    try {
      execFileSync("subst", [`${letter}:`, "/D"]);
    } catch {
      /* already gone */
    }
  }
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-tool-743-"));
  directories.push(path);
  return path;
}

/** A different drive letter for the restore root where Windows lets the test make one; otherwise a second temp directory. */
async function otherRoot(): Promise<string> {
  const directory = await tempDirectory();
  if (process.platform === "win32") {
    for (const letter of "RSTUVWXYZ") {
      try {
        execFileSync("subst", [`${letter}:`, directory], { stdio: "ignore" });
        substLetters.push(letter);
        return `${letter}:\\`;
      } catch {
        /* letter in use; try the next */
      }
    }
  }
  return directory;
}

/** Builds fixture store A (holdings, a deck with preferences, price history) at its own root and returns its backup. */
async function buildStoreAndBackup(rootX: string) {
  const compressed = await gzipAsync(await readFile(catalogFixture));
  const compressedPath = join(rootX, "all-cards.jsonl.gz");
  const stagingPath = join(rootX, "staging.sqlite");
  await writeFile(compressedPath, compressed);
  await stageScryfallCatalog({
    compressedFilePath: compressedPath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: stagingPath,
    bulkItem: {
      id: "40000000-0000-4000-8000-000000000008",
      type: "all_cards",
      name: "Synthetic All Cards",
      updated_at: "2026-09-12T12:00:00.000Z",
      jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
      compressed_size: compressed.length,
    },
  });
  const connection = openDatabase(join(rootX, "main.sqlite"));
  try {
    migrateDatabase(connection);
    activateStagedCatalog(connection, stagingPath);
    applyCollectionImport(
      connection,
      [
        "quantity,name,scryfall_id,finish,condition,language",
        `3,Fixture Dawn // Fixture Dusk,${PRINTING},normal,near_mint,en`,
        "",
      ].join("\n"),
      { sourceNamespace: "recoverable", expectedActiveSnapshotId: null, appliedAt: "2026-09-12T14:10:00.000Z" },
    );
    createDeck(
      connection,
      deckDocumentSchema.parse({
        schemaVersion: 1,
        deckId: "30000000-0000-4000-8000-000000000001",
        createdAt: "2026-09-15T12:10:00.000Z",
        version: {
          versionId: "30000000-0000-4000-8000-000000000002",
          revision: 1,
          previousVersionId: null,
          createdAt: "2026-09-15T12:10:00.000Z",
          title: "Portable deck",
          format: "commander-paper-multiplayer",
          notes: "",
          preferences,
          entries: [
            {
              entryId: "30000000-0000-4000-8000-000000000003",
              board: "commander",
              quantity: 1,
              name: "Fixture Dawn // Fixture Dusk",
              identity: { state: "known", oracleId: ORACLE },
              printing: { state: "printing", printingId: PRINTING, finish: { state: "exact", value: "nonfoil" } },
            },
          ],
        },
      }),
    );
    const history = openPriceHistory(join(rootX, PRICE_HISTORY_FILENAME));
    capturePriceHistory(history, {
      day: "2026-10-01",
      capturedAt: "2026-10-01T06:00:00Z",
      sourceSnapshotId: null,
      observations: [{ printingId: PRINTING, finish: "nonfoil", currency: "USD", amount: "2.50" }],
    });
    history.close();
    const backup = await createVerifiedBackup(
      connection,
      join(rootX, "backups", "set.sqlite"),
      () => new Date("2026-09-16T10:00:00.000Z"),
    );
    return { backup, snapshot: snapshotOf(connection) };
  } finally {
    connection.close();
  }
}

/** Row count and an order-independent content hash per table, plus every text cell for path scanning. */
function snapshotOf(connection: DatabaseConnection) {
  const tables = connection.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  const perTable: Record<string, { rows: number; sha256: string }> = {};
  const text: string[] = [];
  for (const table of tables) {
    const rows = (connection.sqlite.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[])
      .map((row) => JSON.stringify(row))
      .sort();
    perTable[table] = { rows: rows.length, sha256: createHash("sha256").update(rows.join("\n")).digest("hex") };
    text.push(...rows);
  }
  return { perTable, text: text.join("\n") };
}

describe("a verified backup restores into a different data root", () => {
  it("brings back the same holdings, decks and settings, with no path from the old root stored", async () => {
    const rootX = await tempDirectory();
    const { backup, snapshot: before } = await buildStoreAndBackup(rootX);
    const rootY = await otherRoot();

    const destination = join(rootY, "app-data", "main.sqlite");
    await restoreVerifiedBackup(backup.backupPath, destination);
    // The old root's files are gone from the picture: only the backup set was carried over.
    await rm(join(rootX, "main.sqlite"), { force: true });
    await rm(join(rootX, PRICE_HISTORY_FILENAME), { force: true });

    const restored = openDatabase(destination, { readonly: true, fileMustExist: true });
    try {
      const after = snapshotOf(restored);
      expect(after.perTable).toEqual(before.perTable);
      expect(after.perTable.inventory_lots!.rows).toBe(1);
      expect(after.perTable.deck_versions!.rows).toBe(1);
      expect(getActiveDeck(restored, "30000000-0000-4000-8000-000000000001")?.version.preferences).toEqual(preferences);
      expect(after.text).not.toContain(rootX);
      expect(after.text).not.toContain(rootX.replaceAll("\\", "\\\\"));
    } finally {
      restored.close();
    }
    const history = openPriceHistory(join(rootY, "app-data", PRICE_HISTORY_FILENAME), { readonly: true });
    expect(
      readPrintingPriceTrend(history, { printingId: PRINTING, finish: "nonfoil", currency: "USD" }).points,
    ).toEqual([{ day: "2026-10-01", amount: "2.50" }]);
    history.close();
  });

  it("refuses a root that already holds a store and leaves it untouched", async () => {
    const rootX = await tempDirectory();
    const { backup } = await buildStoreAndBackup(rootX);
    const rootY = await tempDirectory();
    const destination = join(rootY, "main.sqlite");
    await mkdir(rootY, { recursive: true });
    await writeFile(destination, "existing store");

    await expect(restoreVerifiedBackup(backup.backupPath, destination)).rejects.toThrow(
      /Refusing to overwrite existing path/,
    );
    expect(await readFile(destination, "utf8")).toBe("existing store");

    // A root holding only the price history is just as non-empty.
    const rootZ = await tempDirectory();
    await writeFile(join(rootZ, PRICE_HISTORY_FILENAME), "existing history");
    await expect(restoreVerifiedBackup(backup.backupPath, join(rootZ, "main.sqlite"))).rejects.toThrow(
      /Refusing to overwrite existing path/,
    );
    expect(await readFile(join(rootZ, PRICE_HISTORY_FILENAME), "utf8")).toBe("existing history");
  });

  it("refuses a corrupted backup with a plain message and writes nothing", async () => {
    const rootX = await tempDirectory();
    const { backup } = await buildStoreAndBackup(rootX);
    const bytes = await readFile(backup.backupPath);
    bytes[bytes.length - 1] ^= 0xff;
    await writeFile(backup.backupPath, bytes);
    const rootY = await tempDirectory();
    const destination = join(rootY, "main.sqlite");

    await expect(restoreVerifiedBackup(backup.backupPath, destination)).rejects.toThrow(
      "Backup database hash does not match its manifest.",
    );
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
