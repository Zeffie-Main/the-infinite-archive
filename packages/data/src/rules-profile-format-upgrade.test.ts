import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import { productionCompositionExtensionFor } from "./catalog-production-activation.js";
import {
  catalogSchemaSha256,
  hasRulesProfileFormats,
  validateCatalogReferenceControl,
} from "./catalog-reference-control.js";
import { upgradeRulesProfileFormatSchema } from "./rules-profile-format-upgrade.js";
import { createWishlistFixture } from "./wishlist-fixture.js";

type Cleanup = (cleanup: () => void) => void;
const at = "2026-10-01T12:00:00.000Z";
const tables = ["commander_rules_profiles", "commander_rules_profile_heads"];

/** The authored selected store with the real profile tables of an installed copy: Commander only, two profiles. */
function previousStore(onTestFinished: Cleanup) {
  const { db, previous } = createWishlistFixture();
  onTestFinished(() => db.close());
  const check = (table: string) =>
    `CONSTRAINT "${table}_format_check" CHECK("${table}"."format" IN ('commander','commander-paper-multiplayer'))`;
  db.exec(`
    DROP TABLE commander_rules_profile_heads;
    DROP TABLE commander_rules_profiles;
    CREATE TABLE commander_rules_profiles (
      profile_id text PRIMARY KEY NOT NULL, format text NOT NULL, effective_date text NOT NULL,
      catalog_source_snapshot_id text NOT NULL REFERENCES catalog_sources(source_snapshot_id),
      ${check("commander_rules_profiles")}
    );
    CREATE TABLE commander_rules_profile_heads (
      format text PRIMARY KEY NOT NULL,
      profile_id text NOT NULL REFERENCES commander_rules_profiles(profile_id) ON UPDATE cascade ON DELETE restrict,
      updated_at text NOT NULL,
      ${check("commander_rules_profile_heads")}
    );
    CREATE INDEX commander_rules_profiles_effective_idx ON commander_rules_profiles (format,effective_date);
    CREATE TRIGGER commander_rules_profiles_immutable_update BEFORE UPDATE ON commander_rules_profiles
      BEGIN SELECT RAISE(ABORT, 'installed Commander rules profiles are immutable'); END;
    CREATE TRIGGER commander_rules_profiles_immutable_delete BEFORE DELETE ON commander_rules_profiles
      BEGIN SELECT RAISE(ABORT, 'installed Commander rules profiles are immutable'); END;
    INSERT INTO commander_rules_profiles(rowid,profile_id,format,effective_date,catalog_source_snapshot_id) VALUES
      (3,'before-release','commander','2026-09-01','fixture-source'),
      (7,'current','commander-paper-multiplayer','2026-09-25','fixture-source');
    INSERT INTO commander_rules_profile_heads VALUES
      ('commander','before-release','${at}'), ('commander-paper-multiplayer','current','${at}');
  `);
  for (const table of tables)
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const prefix = `production_reference_v1_${table}_${operation.toLowerCase()}`;
      db.exec(`CREATE TRIGGER "${prefix}_gate" BEFORE ${operation} ON ${table} BEGIN
        SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
          THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
      END;
      CREATE TRIGGER "${prefix}_advance" AFTER ${operation} ON ${table} BEGIN
        UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
      END`);
    }
  const controls = { ...previous, schemaSha256: catalogSchemaSha256(db) };
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  return { db, previous: controls };
}

function state(db: Database.Database) {
  return {
    rows: tables.map((table) => db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all()),
    others: db
      .prepare(
        "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type<>'table' OR name NOT IN (?,?) ORDER BY type,name",
      )
      .all(...tables),
    sequences: catalogSequencesSha256(db),
    control: db.prepare("SELECT * FROM catalog_reference_control").all(),
  };
}
const addStandard = (db: Database.Database) =>
  db.exec(`INSERT INTO commander_rules_profiles VALUES ('standard','standard-paper','2026-09-25','fixture-source');
    INSERT INTO commander_rules_profile_heads VALUES ('standard-paper','standard','${at}')`);

describe("rules-profile format store upgrade", () => {
  it("accepts another format afterwards and keeps every row, rowid, index, trigger and control", ({
    onTestFinished,
  }) => {
    const { db, previous } = previousStore(onTestFinished);
    expect(() => addStandard(db)).toThrow(/commander_rules_profiles_format_check/u);
    const before = state(db);
    const result = upgradeRulesProfileFormatSchema(db, previous);

    expect(hasRulesProfileFormats(db)).toBe(true);
    expect(state(db)).toEqual(before);
    for (const row of result.preservedRows) expect(catalogTableDigest(db, row.table)).toEqual(row);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(result.controls).toEqual({ ...previous, schemaSha256: catalogSchemaSha256(db) });
    validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
    expect(() => validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db))).toThrow(
      /schema changed/u,
    );
    expect(() => db.exec("UPDATE commander_rules_profiles SET effective_date='2026-10-02'")).toThrow(/immutable/u);
    expect(() => db.exec("INSERT INTO commander_rules_profile_heads VALUES ('Standard','current','x')")).toThrow(
      /commander_rules_profile_heads_format_check/u,
    );
    addStandard(db);
    expect(() => upgradeRulesProfileFormatSchema(db, result.controls)).toThrow(/already upgraded/u);
  });

  it("rolls a failed or cancelled upgrade back to the exact old store", ({ onTestFinished }) => {
    const { db, previous } = previousStore(onTestFinished);
    const before = state(db);
    const cancelled = AbortSignal.abort(new Error("cancelled upgrade"));
    const fault = () => {
      expect(hasRulesProfileFormats(db)).toBe(true);
      throw new Error("injected fault");
    };
    expect(() => upgradeRulesProfileFormatSchema(db, previous, { fault })).toThrow(/injected fault/u);
    expect(() => upgradeRulesProfileFormatSchema(db, previous, { signal: cancelled })).toThrow(/cancelled upgrade/u);
    expect(catalogSchemaSha256(db)).toBe(previous.schemaSha256);
    expect(state(db)).toEqual(before);
    upgradeRulesProfileFormatSchema(db, previous);
    expect(state(db)).toEqual(before);
  });

  it("refuses a drifted store, an unhealthy gate and disabled safeguards", ({ onTestFinished }) => {
    const { db, previous } = previousStore(onTestFinished);
    const refused = (message: RegExp) => {
      expect(() => upgradeRulesProfileFormatSchema(db, previous)).toThrow(message);
      expect(hasRulesProfileFormats(db)).toBe(false);
    };
    expect(() => upgradeRulesProfileFormatSchema(db, { ...previous, schemaSha256: "f".repeat(64) })).toThrow(
      /schema changed/u,
    );
    for (const pragma of ["foreign_keys", "recursive_triggers"]) {
      db.pragma(`${pragma}=OFF`);
      refused(new RegExp(`${pragma}=ON`, "u"));
      db.pragma(`${pragma}=ON`);
    }
    db.exec("UPDATE catalog_reference_control SET gate_state='pending-smoke'");
    refused(/healthy/u);
    db.exec("UPDATE catalog_reference_control SET gate_state='healthy'; CREATE INDEX stray_index ON decks(created_at)");
    refused(/schema changed/u);
  });
});
