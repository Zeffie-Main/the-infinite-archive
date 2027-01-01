import assert from "node:assert/strict";
import { existsSync, utimesSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "../scripts/catalog-conversion-safety.js";
import { createMigrationFixture } from "../scripts/catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "../scripts/catalog-production-conversion.js";
import { createVerifiedBackup, sha256File } from "./backup.js";
import {
  type CatalogStartupValidation,
  catalogRegistryTables,
  catalogSchemaSha256,
  catalogStartupValidationProofForWorker,
  catalogUserTables,
  changeCatalogWriterGate,
  consumeCatalogStartupValidation,
  createCatalogStartupValidation,
  hasNoFormatDeckCheck,
  installCatalogReferenceControl,
  maximumCatalogCounter,
  readCatalogReferenceToken,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "./catalog-reference-control.js";
import { openDatabase } from "./database.js";

const parent = fileURLToPath(new URL("../../../.local/production-control-tests/", import.meta.url));
let root: string, converted: string, originUserSha256: string, originSchemaSha256: string;
const connections: Database.Database[] = [];
describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production reference controls", () => {
  beforeAll(async () => {
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(join(parent, "fixture-"));
    const fixture = await createMigrationFixture(root),
      source = openDatabase(fixture);
    const backup = join(root, "verified.sqlite");
    try {
      await createVerifiedBackup(source, backup);
    } finally {
      source.close();
    }
    converted = join(root, "converted");
    const manifest = await convertVerifiedCatalogBackup({
      verifiedBackupPath: backup,
      destinationDirectory: converted,
    });
    originUserSha256 = manifest.user.sha256;
    originSchemaSha256 = manifest.user.schemaSha256;
  }, 30_000);
  afterEach(() => {
    for (const db of connections.splice(0)) if (db.open) db.close();
  });
  afterAll(async () => {
    if (!root) return;
    const child = relative(resolve(parent), resolve(root));
    assert(child.startsWith("fixture-") && !child.includes(sep));
    unsealOwnedWindowsDirectory(converted);
    for (const file of ["user.sqlite", "legacy-catalog.sqlite"]) unsealOwnedWindowsFile(join(converted, file));
    await rm(root, { recursive: true, force: true });
  });
  async function fixture(configure?: (db: Database.Database) => void) {
    const directory = await mkdtemp(join(root, "mutable-")),
      path = join(directory, "user.sqlite");
    await copyFile(join(converted, "user.sqlite"), path);
    unsealOwnedWindowsFile(path);
    expect(await sha256File(path)).toBe(originUserSha256);
    const db = new Database(path);
    connections.push(db);
    configure?.(db);
    const identity = installCatalogReferenceControl(db, {
      storeId: "authored-store",
      originUserSha256: configure ? await sha256File(path) : originUserSha256,
      originSchemaSha256: configure ? catalogSchemaSha256(db) : originSchemaSha256,
    });
    return { db, identity, path };
  }
  function historicalProfiles(db: Database.Database, headFormat = "commander") {
    const tables = ["commander_rules_profiles", "commander_rules_profile_heads"];
    const objects = db
      .prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name")
      .all() as { type: string; name: string; tbl_name: string; sql: string }[];
    for (const table of tables)
      db.exec(`CREATE TEMP TABLE fixture_${table} AS SELECT rowid AS fixture_rowid,* FROM ${table}`);
    db.exec("DROP TABLE commander_rules_profile_heads; DROP TABLE commander_rules_profiles");
    for (const table of tables) {
      const format = table.endsWith("heads") ? headFormat : "commander";
      db.exec(
        objects
          .find((object) => object.type === "table" && object.name === table)!
          .sql.replace("'commander-paper-multiplayer'", `'${format}'`),
      );
      const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
      db.exec(
        `INSERT INTO ${table} (rowid,${columns.join(",")}) SELECT fixture_rowid,${columns.map((column) => (column === "format" ? `'${format}'` : column)).join(",")} FROM fixture_${table} ORDER BY fixture_rowid`,
      );
      db.exec(`DROP TABLE fixture_${table}`);
    }
    for (const object of objects.filter((object) => tables.includes(object.tbl_name) && object.type !== "table"))
      db.exec(object.sql);
  }
  it("preserves historical profiles and rowids while permitting guarded current-format installs without rebinding", async () => {
    let original: unknown[], heads: unknown[];
    const { db, identity } = await fixture((copy) => {
      historicalProfiles(copy);
      original = copy.prepare("SELECT rowid,* FROM commander_rules_profiles ORDER BY rowid").all();
      heads = copy.prepare("SELECT rowid,* FROM commander_rules_profile_heads ORDER BY rowid").all();
    });
    expect(db.prepare("SELECT rowid,* FROM commander_rules_profiles ORDER BY rowid").all()).toEqual(original!);
    expect(db.prepare("SELECT rowid,* FROM commander_rules_profile_heads ORDER BY rowid").all()).toEqual(heads!);
    expect(hasNoFormatDeckCheck(db)).toBe(true);
    expect(readCatalogReferenceToken(db).referenceEpoch).toBe("0");
    withCatalogReferenceToken(db, readCatalogReferenceToken(db), () => {
      db.exec(`INSERT INTO commander_rules_profiles SELECT 'current-profile',schema_version,'commander-paper-multiplayer',
        effective_date,artifact_sha256,catalog_source_snapshot_id,source_artifact_json,installed_artifact_json,installed_at
        FROM commander_rules_profiles LIMIT 1;
        INSERT INTO commander_rules_profile_heads VALUES('commander-paper-multiplayer','current-profile','2026-10-02')`);
    });
    expect(readCatalogReferenceToken(db).referenceEpoch).toBe("2");
    expect(db.prepare("SELECT rowid,* FROM commander_rules_profiles WHERE format='commander'").all()).toEqual(
      original!,
    );
    expect(db.prepare("SELECT rowid,* FROM commander_rules_profile_heads WHERE format='commander'").all()).toEqual(
      heads!,
    );
    expect(() =>
      db.exec("UPDATE commander_rules_profiles SET format='commander-paper-multiplayer' WHERE format='commander'"),
    ).toThrow(/immutable/u);
    expect(() =>
      db.exec("INSERT INTO commander_rules_profile_heads VALUES('Other','current-profile','2026-10-02')"),
    ).toThrow(/CHECK/u);
    validateCatalogReferenceControl(db, identity);
    expect(await sha256File(join(converted, "user.sqlite"))).toBe(originUserSha256);
  });
  it("rolls back historical compatibility changes and controls when initialization fails", async () => {
    await fixture((db) => {
      historicalProfiles(db);
      const schema = catalogSchemaSha256(db),
        rows = db.prepare("SELECT rowid,* FROM commander_rules_profiles").all();
      expect(() =>
        installCatalogReferenceControl(
          db,
          { storeId: "failed-store", originUserSha256, originSchemaSha256: schema },
          {
            tables: [],
            install() {
              throw new Error("authored initialization failure");
            },
            validate() {},
          },
        ),
      ).toThrow(/authored initialization failure/u);
      expect(catalogSchemaSha256(db)).toBe(schema);
      expect(db.prepare("SELECT rowid,* FROM commander_rules_profiles").all()).toEqual(rows);
      expect(db.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'compat_%'").all()).toEqual([]);
    });
  });
  it("refuses mixed historical/current constraints before installing any controls", async () => {
    await expect(fixture((db) => historicalProfiles(db, "commander-paper-multiplayer"))).rejects.toThrow(/Mixed/u);
  });
  it("preserves conversion and user rows, sequences, immutable history and every writer owner", async () => {
    const { db, identity } = await fixture();
    expect(readCatalogReferenceToken(db)).toMatchObject({
      referenceEpoch: "0",
      gateRevision: "0",
      gateState: "healthy",
    });
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as { name: string }[];
    for (const table of [...catalogUserTables, ...catalogRegistryTables])
      for (const operation of ["insert", "update", "delete"])
        for (const kind of ["gate", "advance"])
          expect(triggers).toContainEqual({ name: `production_reference_v1_${table}_${operation}_${kind}` });
    expect(db.prepare("SELECT count(*) n FROM inventory_lots").get()).toEqual({ n: 2 });
    validateCatalogReferenceControl(db, identity);
    expect(() => db.exec("UPDATE deck_versions SET title='changed'")).toThrow(/immutable/u);
  });
  it("runs one startup scan per start and never carries the proof to a later start", async () => {
    const { db, identity, path } = await fixture();
    const original = Database.prototype.pragma;
    let integrity = 0,
      foreignKeys = 0;
    Database.prototype.pragma = function (sql: string, ...args: unknown[]) {
      if (resolve(this.name) === resolve(path)) {
        if (sql === "integrity_check") integrity++;
        if (sql === "foreign_key_check") foreignKeys++;
      }
      return Reflect.apply(original, this, [sql, ...args]);
    };
    try {
      const startup = createCatalogStartupValidation(path);
      validateCatalogReferenceControl(db, identity, undefined, startup);
      const sibling = new Database(path);
      connections.push(sibling);
      validateCatalogReferenceControl(sibling, identity, undefined, startup);
      expect([integrity, foreignKeys]).toEqual([1, 1]);
      const nextStart = new Database(path);
      connections.push(nextStart);
      validateCatalogReferenceControl(nextStart, identity, undefined, createCatalogStartupValidation(path));
      expect([integrity, foreignKeys]).toEqual([2, 2]);
    } finally {
      Database.prototype.pragma = original;
    }
  });
  it("rescans when the store or sidecar changes and rejects non-issued or consumed proofs", async () => {
    const original = Database.prototype.pragma;
    let integrity = 0;
    Database.prototype.pragma = function (sql: string, ...args: unknown[]) {
      if (sql === "integrity_check") integrity++;
      return Reflect.apply(original, this, [sql, ...args]);
    };
    try {
      // A change after the admission scan cannot inherit its proof.
      {
        const { db, identity, path } = await fixture();
        const startup = createCatalogStartupValidation(path);
        validateCatalogReferenceControl(db, identity, undefined, startup);
        const before = integrity;
        const changed = new Date(Date.now() + 10_000);
        utimesSync(path, changed, changed);
        const owner = new Database(path);
        connections.push(owner);
        validateCatalogReferenceControl(owner, identity, undefined, startup);
        const second = new Database(path);
        connections.push(second);
        validateCatalogReferenceControl(second, identity, undefined, startup);
        // The first owner's rescan must not re-issue the admission proof.
        expect(integrity - before).toBe(2);
      }
      // The user store is WAL, so a committed sidecar frame is part of the identity.
      {
        const { db, identity, path } = await fixture();
        db.pragma("journal_mode = WAL");
        withCatalogReferenceToken(db, readCatalogReferenceToken(db), () =>
          db.exec("INSERT INTO catalog_oracle_identities VALUES('wal-change')"),
        );
        const startup = createCatalogStartupValidation(path);
        validateCatalogReferenceControl(db, identity, undefined, startup);
        const walPath = `${path}-wal`;
        expect(existsSync(walPath)).toBe(true);
        const before = integrity;
        const changed = new Date(Date.now() + 10_000);
        utimesSync(walPath, changed, changed);
        const owner = new Database(path);
        connections.push(owner);
        validateCatalogReferenceControl(owner, identity, undefined, startup);
        expect(integrity - before).toBe(1);
      }
      // A hand-built value is not a module-issued session, and a plain caller always scans.
      {
        const { db, identity, path } = await fixture();
        const owner = new Database(path);
        connections.push(owner);
        const before = integrity;
        const forged = {
          userPath: path,
          proof: { userPath: path, identity, token: readCatalogReferenceToken(db), file: {} },
        } as unknown as CatalogStartupValidation;
        validateCatalogReferenceControl(owner, identity, undefined, forged);
        expect(integrity - before).toBe(1);
        validateCatalogReferenceControl(owner, identity);
        expect(integrity - before).toBe(2);
      }
      // Consumption ends the session: the maintenance worker receives no proof.
      {
        const { db, identity, path } = await fixture();
        const startup = createCatalogStartupValidation(path);
        validateCatalogReferenceControl(db, identity, undefined, startup);
        expect(catalogStartupValidationProofForWorker(startup)).toBeDefined();
        consumeCatalogStartupValidation(startup);
        expect(catalogStartupValidationProofForWorker(startup)).toBeUndefined();
        const before = integrity;
        const owner = new Database(path);
        connections.push(owner);
        validateCatalogReferenceControl(owner, identity, undefined, startup);
        expect(integrity - before).toBe(1);
      }
      // A session may not scan or mint for another store path.
      {
        const { db, identity, path } = await fixture();
        const { db: other } = await fixture();
        expect(() =>
          validateCatalogReferenceControl(other, identity, undefined, createCatalogStartupValidation(path)),
        ).toThrow(/path changed/u);
        validateCatalogReferenceControl(db, identity, undefined, createCatalogStartupValidation(path));
      }
    } finally {
      Database.prototype.pragma = original;
    }
  });
  it("refuses a store that changes during its admission scan and rescans on the next owner", async () => {
    const { identity, path } = await fixture();
    const original = Database.prototype.pragma;
    let integrity = 0,
      changed = false;
    Database.prototype.pragma = function (sql: string, ...args: unknown[]) {
      if (sql === "integrity_check" && resolve(this.name) === resolve(path)) {
        integrity++;
        // Change the file between the pre-scan stat and the post-scan recheck.
        if (!changed) {
          changed = true;
          const later = new Date(Date.now() + 10_000);
          utimesSync(path, later, later);
        }
      }
      return Reflect.apply(original, this, [sql, ...args]);
    };
    try {
      const startup = createCatalogStartupValidation(path);
      const admission = new Database(path);
      connections.push(admission);
      expect(() => validateCatalogReferenceControl(admission, identity, undefined, startup)).toThrow(
        /changed during validation/u,
      );
      // No proof was issued, so the next owner scans the store in full.
      const owner = new Database(path);
      connections.push(owner);
      validateCatalogReferenceControl(owner, identity, undefined, startup);
      expect(integrity).toBe(2);
    } finally {
      Database.prototype.pragma = original;
    }
  });
  it("commits registry changes with epochs and rejects stale, async and rolled-back writes", async () => {
    const { db } = await fixture(),
      initial = readCatalogReferenceToken(db);
    withCatalogReferenceToken(db, initial, () => db.exec("INSERT INTO catalog_oracle_identities VALUES('new-oracle')"));
    expect(readCatalogReferenceToken(db).referenceEpoch).toBe("1");
    expect(() => withCatalogReferenceToken(db, initial, () => undefined)).toThrow(/Stale/u);
    const expected = readCatalogReferenceToken(db);
    expect(() =>
      withCatalogReferenceToken(db, expected, () => {
        db.exec("INSERT INTO catalog_oracle_identities VALUES('rolled-back')");
        throw new Error("authored rollback");
      }),
    ).toThrow(/rollback/u);
    expect(() =>
      withCatalogReferenceToken(db, expected, () => {
        db.exec("INSERT INTO catalog_oracle_identities VALUES('async-rejected')");
        return Promise.resolve();
      }),
    ).toThrow(/synchronous/u);
    expect(readCatalogReferenceToken(db)).toEqual(expected);
    expect(
      db
        .prepare("SELECT oracle_id FROM catalog_oracle_identities WHERE oracle_id IN ('rolled-back','async-rejected')")
        .all(),
    ).toEqual([]);
  });
  it("gates direct writers and invalidates reviews across pending, blocked and healthy transitions", async () => {
    const { db } = await fixture(),
      initial = readCatalogReferenceToken(db);
    expect(() => changeCatalogWriterGate(db, initial, "pending-smoke")).toThrow(/transaction/u);
    db.transaction(() => changeCatalogWriterGate(db, initial, "pending-smoke")).immediate();
    expect(() => db.exec("INSERT INTO catalog_oracle_identities VALUES('gated')")).toThrow(/gated/u);
    const pending = readCatalogReferenceToken(db);
    expect(() => withCatalogReferenceToken(db, pending, () => undefined)).toThrow(/gated/u);
    expect(() =>
      db.exec("UPDATE catalog_reference_control SET gate_state='healthy',gate_revision=gate_revision+1"),
    ).toThrow(/mutation/u);
    db.transaction(() => changeCatalogWriterGate(db, pending, "blocked")).immediate();
    db.transaction(() => changeCatalogWriterGate(db, readCatalogReferenceToken(db), "healthy")).immediate();
    expect(readCatalogReferenceToken(db)).toMatchObject({
      referenceEpoch: "0",
      gateRevision: "3",
      gateState: "healthy",
    });
    expect(() => withCatalogReferenceToken(db, initial, () => undefined)).toThrow(/Stale/u);
  });
  it("refuses disabled pragmas, changed metadata, missing/newer schema and replaced control rows", async () => {
    const { db, identity } = await fixture();
    for (const table of [
      "catalog_store_metadata",
      "conversion_metadata",
      "conversion_copy_progress",
      "conversion_schema",
    ])
      expect(() => db.exec(`DELETE FROM ${table}`)).toThrow(/immutable/u);
    expect(() => db.exec("DELETE FROM catalog_reference_control")).toThrow(/replaced/u);
    db.pragma("foreign_keys=OFF");
    expect(() => db.exec("INSERT INTO catalog_oracle_identities VALUES('bad')")).toThrow(/pragmas/u);
    db.pragma("foreign_keys=ON");
    db.pragma("recursive_triggers=OFF");
    expect(() => db.exec("INSERT INTO catalog_oracle_identities VALUES('bad')")).toThrow(/pragmas/u);
    db.pragma("recursive_triggers=ON");
    expect(() =>
      validateCatalogReferenceControl(db, {
        ...identity,
        format: "mtg-tool-synthetic-reference-epochs-v1" as typeof identity.format,
      }),
    ).toThrow(/format/u);
    db.exec("CREATE TABLE unclassified(value TEXT)");
    expect(() => validateCatalogReferenceControl(db, identity)).toThrow(/Unclassified/u);
    db.exec("DROP TABLE unclassified; DROP TRIGGER production_reference_v1_control_update");
    expect(() => validateCatalogReferenceControl(db, identity)).toThrow(/schema changed/u);
  });
  it("fails closed on counter exhaustion and compares exact 64-bit epochs", async () => {
    const { db, identity } = await fixture();
    const trigger = db
      .prepare("SELECT sql FROM sqlite_master WHERE name='production_reference_v1_control_update'")
      .pluck()
      .get() as string;
    // Authored boundary instrumentation: restore exact DDL before validating the connection.
    db.exec("DROP TRIGGER production_reference_v1_control_update");
    db.prepare("UPDATE catalog_reference_control SET reference_epoch=?").run(maximumCatalogCounter - 1n);
    db.exec(trigger);
    expect(catalogSchemaSha256(db)).toBe(identity.schemaSha256);
    validateCatalogReferenceControl(db, identity);
    withCatalogReferenceToken(db, readCatalogReferenceToken(db), () =>
      db.exec("INSERT INTO catalog_oracle_identities VALUES('last')"),
    );
    expect(readCatalogReferenceToken(db).referenceEpoch).toBe(String(maximumCatalogCounter));
    expect(() => db.exec("INSERT INTO catalog_oracle_identities VALUES('overflow')")).toThrow(/exhausted/u);
    expect(db.prepare("SELECT * FROM catalog_oracle_identities WHERE oracle_id='overflow'").all()).toEqual([]);
  });
});
