import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeckDocument } from "@mtg-tool/shared";
import { neutralSocialPolicy } from "@mtg-tool/shared";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import { productionCompositionExtensionFor } from "./catalog-production-activation.js";
import {
  type CatalogReferenceControlIdentity,
  catalogSchemaSha256,
  hasNoFormatDeckCheck,
  hasOpenDeckFormats,
  validateCatalogReferenceControl,
} from "./catalog-reference-control.js";
import { runCatalogUserWrite } from "./catalog-user-write-context.js";
import { openDatabase } from "./database.js";
import { upgradeDeckFormatSchema } from "./deck-format-upgrade.js";
import { addDeckVersionChecksSql } from "./deck-version-checks-schema.js";
import { createDeck } from "./deck-store.js";
import { createWishlistFixture, wishlistFixtureIds as ids } from "./wishlist-fixture.js";

const at = "2026-11-10T12:00:00.000Z";
const version1 = "20000000-0000-4000-8000-000000000001";
const version2 = "20000000-0000-4000-8000-000000000002";
const entry1 = "30000000-0000-4000-8000-000000000001";
const temporaryDirectories: string[] = [];
/** The format check of each older store; the newer shape also has tokens and saved checks. */
const shapes = {
  "commander-only": "= 'commander-paper-multiplayer'",
  "two-value": "IN ('commander-paper-multiplayer','no-format')",
};
const shapeNames = Object.keys(shapes) as (keyof typeof shapes)[];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/**
 * Authored pre-upgrade selected store: the wishlist fixture's composition state plus the real
 * deck tables, gate triggers and immutability triggers that a deck_versions rebuild touches.
 */
function createDeckFormatFixture(shape: keyof typeof shapes = "commander-only"): {
  db: Database.Database;
  previous: CatalogReferenceControlIdentity;
} {
  const { db, previous: fixturePrevious } = createWishlistFixture();
  db.pragma("foreign_keys=OFF");
  db.exec(`
    DROP TABLE deck_entries;
    DROP TABLE deck_heads;
    DROP TABLE deck_presentations;
    DROP TABLE deck_versions;
    CREATE TABLE deck_presentations (
      deck_id text PRIMARY KEY NOT NULL,
      artwork_printing_id text,
      artwork_face_index integer,
      CHECK ((artwork_printing_id is null) = (artwork_face_index is null))
    );
    CREATE TABLE deck_versions (
      id text PRIMARY KEY NOT NULL,
      deck_id text NOT NULL,
      revision integer NOT NULL,
      previous_version_id text,
      created_at text NOT NULL,
      title text NOT NULL,
      format text NOT NULL,
      notes text NOT NULL,
      preferences_json text NOT NULL,
      FOREIGN KEY (deck_id) REFERENCES decks(id) ON UPDATE cascade ON DELETE restrict,
      FOREIGN KEY (deck_id,previous_version_id) REFERENCES deck_versions(deck_id,id) ON UPDATE cascade ON DELETE restrict,
      CONSTRAINT "deck_versions_revision_check" CHECK("deck_versions"."revision" > 0),
      CONSTRAINT "deck_versions_predecessor_check" CHECK(("deck_versions"."revision" = 1 and "deck_versions"."previous_version_id" is null)
        or ("deck_versions"."revision" > 1 and "deck_versions"."previous_version_id" is not null)),
      CONSTRAINT "deck_versions_format_check" CHECK("deck_versions"."format" ${shapes[shape]}),
      CONSTRAINT "deck_versions_title_check" CHECK(length(trim("deck_versions"."title")) > 0)
    );
    CREATE TABLE deck_heads (
      deck_id text PRIMARY KEY NOT NULL,
      active_version_id text NOT NULL,
      FOREIGN KEY (deck_id) REFERENCES decks(id) ON UPDATE cascade ON DELETE cascade,
      FOREIGN KEY (deck_id,active_version_id) REFERENCES deck_versions(deck_id,id) ON UPDATE cascade ON DELETE restrict
    );
    CREATE INDEX deck_heads_active_version_idx ON deck_heads (active_version_id);
    CREATE TABLE deck_entries (
      version_id text NOT NULL,
      entry_id text NOT NULL,
      board text NOT NULL,
      quantity integer NOT NULL,
      name text NOT NULL,
      identity_state text NOT NULL,
      oracle_id text,
      unresolved_id text,
      unknown_reason text,
      unknown_detail text,
      printing_state text NOT NULL,
      printing_id text,
      finish_state text,
      finish text,
      PRIMARY KEY(version_id,entry_id),
      FOREIGN KEY (version_id) REFERENCES deck_versions(id) ON UPDATE cascade ON DELETE restrict
    );
    CREATE INDEX deck_entries_version_board_idx ON deck_entries (version_id,board);
    CREATE UNIQUE INDEX deck_versions_deck_revision_unique ON deck_versions (deck_id,revision);
    CREATE UNIQUE INDEX deck_versions_deck_id_unique ON deck_versions (deck_id,id);
    CREATE TRIGGER deck_versions_immutable_update BEFORE UPDATE ON deck_versions
      BEGIN SELECT RAISE(ABORT, 'deck versions are immutable'); END;
    CREATE TRIGGER deck_versions_immutable_delete BEFORE DELETE ON deck_versions
      WHEN NOT EXISTS (SELECT 1 FROM decks d WHERE d.id = OLD.deck_id AND d.deleting = 1)
      BEGIN SELECT RAISE(ABORT, 'deck versions are immutable'); END;
    CREATE TRIGGER deck_entries_immutable_delete BEFORE DELETE ON deck_entries
      WHEN NOT EXISTS (
        SELECT 1 FROM deck_versions v JOIN decks d ON d.id = v.deck_id
        WHERE v.id = OLD.version_id AND d.deleting = 1
      )
      BEGIN SELECT RAISE(ABORT, 'deck entries are immutable'); END;
  `);
  db.pragma("foreign_keys=ON");
  db.prepare(
    `INSERT INTO deck_versions (id,deck_id,revision,previous_version_id,created_at,title,format,notes,preferences_json)
     VALUES (?,?,1,NULL,?,'Commander deck','commander-paper-multiplayer','','{}')`,
  ).run(version1, ids.deck, at);
  db.prepare(
    `INSERT INTO deck_versions (id,deck_id,revision,previous_version_id,created_at,title,format,notes,preferences_json)
     VALUES (?,?,2,?,?,'Commander deck','commander-paper-multiplayer','','{}')`,
  ).run(version2, ids.deck, version1, at);
  db.prepare("INSERT INTO deck_heads VALUES (?,?)").run(ids.deck, version2);
  db.prepare(
    `INSERT INTO deck_entries (version_id,entry_id,board,quantity,name,identity_state,unresolved_id,unknown_reason,printing_state)
     VALUES (?,?,'mainboard',1,'Untracked card','unknown',?,'not-in-catalog','unlocked')`,
  ).run(version2, entry1, ids.oracleA);
  if (shape === "two-value") {
    db.exec(`ALTER TABLE deck_versions ADD tokens_json text DEFAULT '[]' NOT NULL; ${addDeckVersionChecksSql}`);
    db.prepare("INSERT INTO deck_version_checks (deck_id,version_id,validation_json) VALUES (?,?,'{}')").run(
      ids.deck,
      version2,
    );
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const prefix = `production_reference_v1_deck_versions_${operation.toLowerCase()}`;
    db.exec(`CREATE TRIGGER "${prefix}_gate" BEFORE ${operation} ON deck_versions BEGIN
      SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
      SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
        THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
      SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
        THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
    END;
    CREATE TRIGGER "${prefix}_advance" AFTER ${operation} ON deck_versions BEGIN
      UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
    END`);
  }
  const previous: CatalogReferenceControlIdentity = {
    format: "mtg-tool-catalog-store-v1",
    storeId: fixturePrevious.storeId,
    originUserSha256: fixturePrevious.originUserSha256,
    schemaSha256: catalogSchemaSha256(db),
  };
  validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db));
  return { db, previous };
}

function objects(db: Database.Database) {
  return db
    .prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name")
    .all() as { type: string; name: string; tbl_name: string; sql: string }[];
}

function noFormatDocument(): DeckDocument {
  const unknown = { state: "unknown", reason: "not-provided" } as const;
  return {
    schemaVersion: 1,
    deckId: randomUUID(),
    createdAt: at,
    version: {
      versionId: randomUUID(),
      revision: 1,
      previousVersionId: null,
      createdAt: at,
      title: "No format yet",
      format: "no-format",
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
      entries: [],
    },
  };
}

describe("deck-format store upgrade", () => {
  it.each(shapeNames)("opens the %s CHECK and keeps every row, rowid, sequence, index and trigger", (shape) => {
    const { db, previous } = createDeckFormatFixture(shape);
    try {
      const beforeObjects = objects(db);
      const beforeRowids = db.prepare("SELECT rowid,* FROM deck_versions ORDER BY rowid").all();
      const beforeSequences = catalogSequencesSha256(db);
      const result = upgradeDeckFormatSchema(db, previous);
      expect(hasOpenDeckFormats(db)).toBe(true);
      expect(hasNoFormatDeckCheck(db)).toBe(true);
      expect(objects(db).filter((object) => object.type !== "table")).toEqual(
        beforeObjects.filter((object) => object.type !== "table"),
      );
      expect(objects(db).find((object) => object.type === "table" && object.name === "deck_versions")).toMatchObject({
        sql: expect.stringContaining("not glob '*[^a-z0-9-]*'"),
      });
      expect(db.prepare("SELECT rowid,* FROM deck_versions ORDER BY rowid").all()).toEqual(beforeRowids);
      expect(catalogSequencesSha256(db)).toEqual(beforeSequences);
      for (const row of result.preservedRows) expect(catalogTableDigest(db, row.table)).toEqual(row);
      expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(result.controls.schemaSha256).not.toBe(previous.schemaSha256);
      validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
      expect(() => validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db))).toThrow(
        /schema changed/u,
      );
      if (shape === "two-value") {
        // The upgrade must not have deleted these through their ON DELETE CASCADE key.
        expect(db.prepare("SELECT version_id FROM deck_version_checks").pluck().all()).toEqual([version2]);
        expect(result.preservedRows).toContainEqual(expect.objectContaining({ table: "deck_version_checks" }));
      }
      const save = db.prepare(
        `INSERT INTO deck_versions (id,deck_id,revision,previous_version_id,created_at,title,format,notes,preferences_json)
         VALUES ('third',?,3,?,?,'Another format',?,'','{}')`,
      );
      for (const format of ["", "Modern", "modern paper", "x".repeat(101)])
        expect(() => save.run(ids.deck, version2, at, format), format).toThrow(/deck_versions_format_check/u);
      save.run(ids.deck, version2, at, "modern-paper");
    } finally {
      db.close();
    }
  });

  it.each(shapeNames)("rolls a faulted or cancelled %s upgrade back to the exact old store", (shape) => {
    const fixture = createDeckFormatFixture(shape);
    try {
      const schemaSha256 = catalogSchemaSha256(fixture.db);
      const beforeObjects = objects(fixture.db);
      const rows = () =>
        beforeObjects
          .filter((object) => object.type === "table")
          .map((object) => catalogTableDigest(fixture.db, object.name));
      const beforeRows = rows();
      expect(() =>
        upgradeDeckFormatSchema(fixture.db, fixture.previous, {
          fault: () => {
            throw new Error("injected deck-format fault");
          },
        }),
      ).toThrow(/injected deck-format fault/u);
      expect(catalogSchemaSha256(fixture.db)).toBe(schemaSha256);
      expect(hasOpenDeckFormats(fixture.db)).toBe(false);
      expect(objects(fixture.db)).toEqual(beforeObjects);
      expect(rows()).toEqual(beforeRows);
      validateCatalogReferenceControl(fixture.db, fixture.previous, productionCompositionExtensionFor(fixture.db));

      const controller = new AbortController();
      controller.abort();
      expect(() => upgradeDeckFormatSchema(fixture.db, fixture.previous, { signal: controller.signal })).toThrow();
      expect(catalogSchemaSha256(fixture.db)).toBe(schemaSha256);

      expect(upgradeDeckFormatSchema(fixture.db, fixture.previous).controls.schemaSha256).not.toBe(
        fixture.previous.schemaSha256,
      );
    } finally {
      fixture.db.close();
    }
  });

  it("refuses a repeat, a drifted pin, an unhealthy gate and disabled foreign keys", () => {
    const upgraded = createDeckFormatFixture();
    try {
      const result = upgradeDeckFormatSchema(upgraded.db, upgraded.previous);
      expect(() => upgradeDeckFormatSchema(upgraded.db, result.controls)).toThrow(/already upgraded/u);
    } finally {
      upgraded.db.close();
    }
    const drifted = createDeckFormatFixture();
    try {
      expect(() => upgradeDeckFormatSchema(drifted.db, { ...drifted.previous, schemaSha256: "f".repeat(64) })).toThrow(
        /schema changed/u,
      );
      drifted.db.exec("CREATE INDEX stray_index ON decks(created_at)");
      expect(() => upgradeDeckFormatSchema(drifted.db, drifted.previous)).toThrow(/schema changed/u);
      expect(hasNoFormatDeckCheck(drifted.db)).toBe(false);
    } finally {
      drifted.db.close();
    }
    const gated = createDeckFormatFixture();
    try {
      gated.db.exec("UPDATE catalog_reference_control SET gate_state='pending-smoke'");
      expect(() => upgradeDeckFormatSchema(gated.db, gated.previous)).toThrow(/healthy/u);
    } finally {
      gated.db.close();
    }
    const pragma = createDeckFormatFixture();
    try {
      pragma.db.pragma("foreign_keys=OFF");
      expect(() => upgradeDeckFormatSchema(pragma.db, pragma.previous)).toThrow(/foreign_keys=ON/u);
    } finally {
      pragma.db.close();
    }
  });

  it("round-trips an upgraded backup and saves and reopens a no-format deck", async () => {
    const { db, previous } = createDeckFormatFixture();
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-format-"));
    temporaryDirectories.push(directory);
    const userPath = join(directory, "user.sqlite");
    const catalogPath = join(directory, "catalog.sqlite");
    try {
      upgradeDeckFormatSchema(db, previous);
      await db.backup(userPath);
    } finally {
      db.close();
    }
    const user = openDatabase(userPath);
    const catalog = openDatabase(catalogPath);
    catalog.sqlite.exec(`
      CREATE TABLE oracle_cards(oracle_id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE printings(printing_id TEXT PRIMARY KEY NOT NULL,oracle_id TEXT NOT NULL);
      CREATE TABLE printing_finishes(printing_id TEXT NOT NULL,finish TEXT NOT NULL,PRIMARY KEY(printing_id,finish));
      CREATE TABLE printing_images(printing_id TEXT NOT NULL,face_index INTEGER NOT NULL,
        normal_uri TEXT,normal_uri_state TEXT NOT NULL,PRIMARY KEY(printing_id,face_index));
    `);
    catalog.close();
    const readonlyCatalog = openDatabase(catalogPath, { readonly: true, fileMustExist: true });
    try {
      user.sqlite.pragma("recursive_triggers=ON");
      const document = noFormatDocument();
      user.sqlite
        .transaction(() => runCatalogUserWrite(user, readonlyCatalog, () => createDeck(user, document)))
        .immediate();
      expect(
        user.sqlite
          .prepare("SELECT format FROM deck_versions WHERE deck_id=? AND id=?")
          .pluck()
          .get(document.deckId, document.version.versionId),
      ).toBe("no-format");
    } finally {
      readonlyCatalog.close();
      user.close();
    }
    const reopened = openDatabase(userPath, { readonly: true, fileMustExist: true });
    try {
      expect(reopened.sqlite.prepare("SELECT format FROM deck_versions WHERE deck_id=?").pluck().get(ids.deck)).toBe(
        "commander-paper-multiplayer",
      );
      expect(reopened.sqlite.prepare("SELECT count(*) FROM deck_versions").pluck().get()).toBe(3);
    } finally {
      reopened.close();
    }
  });
});
