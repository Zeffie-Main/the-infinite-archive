import Database from "better-sqlite3";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertCurrentUserStoreFile } from "./database.js";
import {
  CURRENT_STORE_REQUIRED,
  hasRegisteredDeckFacet,
  installRegisteredDeckSchema,
  validateRegisteredDeckRows,
} from "./registered-decks-schema.js";

function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.exec(`CREATE TABLE decks(id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE deck_versions(id TEXT PRIMARY KEY NOT NULL,deck_id TEXT NOT NULL REFERENCES decks(id));
    CREATE UNIQUE INDEX deck_versions_deck_id_unique ON deck_versions(deck_id,id);
    CREATE TABLE named_collections(id TEXT PRIMARY KEY NOT NULL);
    INSERT INTO decks VALUES ('deck'); INSERT INTO deck_versions VALUES ('version','deck');
    INSERT INTO named_collections VALUES ('collection');`);
  db.transaction(() => installRegisteredDeckSchema(db)).immediate();
  return db;
}

describe("registered deck schema facet", () => {
  it("installs one link row per deck and validates its deck, version and collection", () => {
    const db = fixture();
    try {
      expect(hasRegisteredDeckFacet(db)).toBe(true);
      db.prepare("INSERT INTO registered_decks VALUES(?,?,?,?)").run(
        "deck",
        "collection",
        "2026-10-30T00:00:00.000Z",
        "version",
      );
      expect(() => validateRegisteredDeckRows(db)).not.toThrow();
      expect(() =>
        db
          .prepare("INSERT INTO registered_decks VALUES(?,?,?,?)")
          .run("deck", "collection", "2026-10-30T00:00:00.000Z", "version"),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it("refuses a version that belongs to another deck", () => {
    const db = fixture();
    try {
      db.exec("INSERT INTO decks VALUES ('other'); INSERT INTO deck_versions VALUES ('other-version','other');");
      db.pragma("foreign_keys=OFF");
      db.prepare("INSERT INTO registered_decks VALUES(?,?,?,?)").run(
        "deck",
        "collection",
        "2026-10-30T00:00:00.000Z",
        "other-version",
      );
      db.pragma("foreign_keys=ON");
      expect(() => validateRegisteredDeckRows(db)).toThrow(/does not belong/u);
    } finally {
      db.close();
    }
  });

  it("refuses a second deck linked to the same collection", () => {
    const db = fixture();
    try {
      db.exec("INSERT INTO decks VALUES ('other'); INSERT INTO deck_versions VALUES ('other-version','other');");
      db.prepare("INSERT INTO registered_decks VALUES(?,?,?,?)").run(
        "deck",
        "collection",
        "2026-10-30T00:00:00.000Z",
        "version",
      );
      expect(() =>
        db
          .prepare("INSERT INTO registered_decks VALUES(?,?,?,?)")
          .run("other", "collection", "2026-10-30T00:00:00.000Z", "other-version"),
      ).toThrow(/UNIQUE/u);
    } finally {
      db.close();
    }
  });

  it("reports a missing deck or collection row", () => {
    const missingDeck = fixture();
    try {
      missingDeck.pragma("foreign_keys=OFF");
      missingDeck
        .prepare("INSERT INTO registered_decks VALUES(?,?,?,?)")
        .run("missing", "collection", "2026-10-30T00:00:00.000Z", "version");
      missingDeck.pragma("foreign_keys=ON");
      expect(() => validateRegisteredDeckRows(missingDeck)).toThrow(/missing its deck document/u);
    } finally {
      missingDeck.close();
    }
    const missingCollection = fixture();
    try {
      missingCollection.pragma("foreign_keys=OFF");
      missingCollection
        .prepare("INSERT INTO registered_decks VALUES(?,?,?,?)")
        .run("deck", "missing", "2026-10-30T00:00:00.000Z", "version");
      missingCollection.pragma("foreign_keys=ON");
      expect(() => validateRegisteredDeckRows(missingCollection)).toThrow(/missing its collection/u);
    } finally {
      missingCollection.close();
    }
  });

  it("refuses an old allocation store read-only and leaves its WAL-mode bytes and sidecars unchanged", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-old-store-"));
    const path = join(directory, "user.sqlite");
    try {
      const old = new Database(path);
      old.pragma("journal_mode = WAL");
      old.exec("CREATE TABLE physical_allocation_schema(id INTEGER); INSERT INTO physical_allocation_schema VALUES(1)");
      old.close();
      const before = await readFile(path);
      const beforeStat = await stat(path);
      const beforeEntries = (await readdir(directory)).sort();
      expect(beforeEntries).toEqual(["user.sqlite"]);
      expect(() => assertCurrentUserStoreFile(path)).toThrow(CURRENT_STORE_REQUIRED);
      expect(await readFile(path)).toEqual(before);
      expect((await stat(path)).mtimeMs).toBe(beforeStat.mtimeMs);
      expect((await readdir(directory)).sort()).toEqual(beforeEntries);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses a pre-registered-deck store with the same plain message", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-old-store-"));
    const path = join(directory, "user.sqlite");
    try {
      const old = new Database(path);
      old.exec("CREATE TABLE named_collections(id TEXT PRIMARY KEY)");
      old.close();
      expect(() => assertCurrentUserStoreFile(path)).toThrow(CURRENT_STORE_REQUIRED);
      expect((await readdir(directory)).sort()).toEqual(["user.sqlite"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
