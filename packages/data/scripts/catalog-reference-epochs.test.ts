import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";
import {
  createSyntheticEpochStore, epochStoreFormat, maximumReferenceEpoch, openSyntheticEpochStore,
  readReferenceToken, referenceWriterTables, transitionSyntheticWriterGate, withExpectedReferenceToken,
  type SyntheticEpochStore,
} from "./catalog-reference-epochs.js";

let root: string;
let bundleDirectory: string;
let sequence = 0;
const connections: Database.Database[] = [];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-slice5-epochs-test-"));
  const source = await createMigrationFixture(root);
  await convertSyntheticSchema15Fixture({ path: source, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  bundleDirectory = join(root, "bundle");
  await createSyntheticSplitBundle(join(root, "split"), bundleDirectory);
});
afterEach(() => { for (const db of connections.splice(0)) if (db.open) db.close(); });
afterAll(async () => {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-epochs-test-"));
  await rm(root, { recursive: true, force: true });
});
function connect(handle: SyntheticEpochStore) {
  const db = openSyntheticEpochStore(handle);
  connections.push(db);
  return db;
}
async function setup() {
  const destination = join(root, `epochs-${sequence++}`);
  const handle = await createSyntheticEpochStore(bundleDirectory, destination);
  return { handle, destination, db: connect(handle) };
}
function insert(db: Database.Database, table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  return db.prepare(`INSERT INTO ${quote(table)} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .run(...columns.map(column => row[column]));
}

// Authored probes keep actual FKs/checks/history guards in place. Only disposable fixture counters
// below use DDL; writer probes use ordinary SQL on the controlled connections.
function probe(db: Database.Database, table: typeof referenceWriterTables[number]) {
  const row = db.prepare(`SELECT * FROM ${quote(table)} LIMIT 1`).get() as Record<string, unknown>;
  const overrides: Record<string, Record<string, unknown>> = {
    import_batches: { id: "probe", source_namespace: "probe" }, import_rows: { row_ordinal: 99 },
    inventory_lots: { id: "probe" }, collection_sources: { namespace: "probe" },
    collection_snapshots: { id: "probe" }, collection_snapshot_lots: { snapshot_id: "old-collection", inventory_lot_id: "new-lot" },
    decks: { id: "probe" }, deck_versions: { id: "probe", revision: 3, previous_version_id: "v2" },
    deck_entries: { entry_id: "probe" }, commander_rules_profiles: { profile_id: "probe" },
    catalog_sources: { source_snapshot_id: "probe" }, catalog_oracle_identities: { oracle_id: "probe" },
    catalog_printing_identities: { printing_id: "probe" },
    catalog_finish_identities: { printing_id: "probe" }, catalog_image_identities: { printing_id: "probe" },
  };
  if (table === "catalog_finish_identities" || table === "catalog_image_identities") {
    const parent = db.prepare("SELECT * FROM catalog_printing_identities LIMIT 1").get() as Record<string, unknown>;
    insert(db, "catalog_printing_identities", { ...parent, printing_id: "probe" });
  }
  // Head/presentation probes reuse a valid existing FK pair after removing its leaf row.
  if (["collection_source_heads", "deck_heads", "deck_presentations", "commander_rules_profile_heads"].includes(table)) {
    db.prepare(`DELETE FROM ${quote(table)}`).run();
  }
  Object.assign(row, overrides[table]);
  const columns = db.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string; pk: number }[];
  const keys = columns.filter(column => column.pk > 0).map(column => column.name);
  const where = keys.map(key => `${quote(key)}=?`).join(" AND ");
  const args = keys.map(key => row[key]);
  return {
    add: () => insert(db, table, row),
    update: () => db.prepare(`UPDATE ${quote(table)} SET ${quote(columns[0]!.name)}=${quote(columns[0]!.name)} WHERE ${where}`).run(...args),
    remove: () => db.prepare(`DELETE FROM ${quote(table)} WHERE ${where}`).run(...args),
  };
}

it.each(referenceWriterTables)("enforces epochs, stale tokens and pending gates for %s", async table => {
  const { handle, db: observer } = await setup();
  const writer = connect(handle);
  const work = probe(writer, table);
  const advance = (operation: () => unknown) => {
    const before = readReferenceToken(observer);
    operation();
    expect(BigInt(readReferenceToken(observer).referenceEpoch)).toBe(BigInt(before.referenceEpoch) + 1n);
    expect(() => withExpectedReferenceToken(observer, before, () => {})).toThrow("Stale reference or gate token");
  };
  advance(work.add);
  if (["deck_versions", "deck_entries", "commander_rules_profiles", "catalog_sources"].includes(table)) {
    const before = readReferenceToken(observer);
    expect(work.update).toThrow(/immutable/u);
    expect(readReferenceToken(observer)).toEqual(before);
  } else advance(work.update);
  if (["commander_rules_profiles", "catalog_sources"].includes(table)) {
    const before = readReferenceToken(observer);
    expect(work.remove).toThrow(/immutable/u);
    expect(readReferenceToken(observer)).toEqual(before);
  } else {
    if (table === "deck_versions" || table === "deck_entries") writer.exec("UPDATE decks SET deleting=1 WHERE id='deck'");
    advance(work.remove);
    advance(work.add);
  }
  const pending = transitionSyntheticWriterGate(observer, readReferenceToken(observer), "pending-smoke");
  for (const operation of [work.add, work.update, work.remove]) expect(operation).toThrow(/gated|immutable/u);
  expect(readReferenceToken(writer)).toEqual(pending);
  expect(() => withExpectedReferenceToken(writer, pending, () => {})).toThrow("gated");
});

it("preserves the source bundle and rows, publishes a separate origin marker and refuses overwrite", async () => {
  const bundle = await validateSyntheticSplitBundle(bundleDirectory);
  const before = await sha256File(join(bundleDirectory, ...bundle.user.path.split("/")));
  const { destination, handle, db } = await setup();
  expect(readReferenceToken(db)).toEqual({ storeId: handle.storeId, referenceEpoch: "0", gateRevision: "0", gateState: "healthy" });
  expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger'").get()).toEqual({ n: 131 });
  const original = new Database(join(bundleDirectory, ...bundle.user.path.split("/")), { readonly: true });
  try {
    for (const table of referenceWriterTables) expect(db.prepare(`SELECT * FROM ${quote(table)}`).all())
      .toEqual(original.prepare(`SELECT * FROM ${quote(table)}`).all());
  } finally { original.close(); }
  expect(JSON.parse(await readFile(join(destination, "epoch-store.json"), "utf8"))).toMatchObject({
    format: epochStoreFormat, storeId: handle.storeId, originUserSha256: before, activationSequence: { state: "unavailable" },
  });
  await expect(createSyntheticEpochStore(bundleDirectory, destination)).rejects.toMatchObject({ code: "EEXIST" });
  expect(await sha256File(join(bundleDirectory, ...bundle.user.path.split("/")))).toBe(before);
  expect(await validateSyntheticSplitBundle(bundleDirectory)).toEqual(bundle);
});

it("rolls back all row and epoch changes together, including failed multi-row statements and savepoints", async () => {
  const { db } = await setup();
  const before = readReferenceToken(db);
  expect(() => withExpectedReferenceToken(db, before, () => {
    db.exec("UPDATE inventory_lots SET quantity=quantity+1; INSERT INTO decks VALUES ('rollback','today',0)");
    throw new Error("injected failure");
  })).toThrow("injected failure");
  expect(readReferenceToken(db)).toEqual(before);
  expect(db.prepare("SELECT id FROM decks WHERE id='rollback'").get()).toBeUndefined();
  expect(() => db.exec("INSERT INTO decks VALUES ('valid','today',0),('deck','today',0)")).toThrow(/UNIQUE/u);
  expect(readReferenceToken(db)).toEqual(before);
  db.exec("BEGIN; SAVEPOINT probe; UPDATE inventory_lots SET quantity=9; ROLLBACK TO probe; RELEASE probe; COMMIT");
  expect(readReferenceToken(db)).toEqual(before);
  expect(db.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 3 }, { quantity: 2 }]);
});

it("tracks matched no-op updates, upserts, replacement deletes and FK cascades conservatively", async () => {
  const { db } = await setup();
  db.exec("UPDATE inventory_lots SET quantity=quantity WHERE id='missing'");
  expect(readReferenceToken(db).referenceEpoch).toBe("0");
  db.exec("UPDATE inventory_lots SET quantity=quantity");
  expect(readReferenceToken(db).referenceEpoch).toBe("2");
  db.exec("INSERT INTO decks VALUES ('deck','today',0) ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at");
  expect(readReferenceToken(db).referenceEpoch).toBe("3");
  db.exec("INSERT OR REPLACE INTO deck_presentations SELECT * FROM deck_presentations");
  expect(readReferenceToken(db).referenceEpoch).toBe("5");
  const before = BigInt(readReferenceToken(db).referenceEpoch);
  db.exec("UPDATE import_batches SET id='renamed' WHERE id='batch'");
  // Parent, both raw import rows, referencing lot and both historical snapshots.
  expect(BigInt(readReferenceToken(db).referenceEpoch) - before).toBe(6n);
});

it("rejects raw control and metadata mutations, preserves history/provenance guards and rejects invalid FK writes", async () => {
  const { db } = await setup();
  const before = readReferenceToken(db);
  for (const sql of [
    "UPDATE catalog_reference_control SET reference_epoch=-1", "UPDATE catalog_reference_control SET reference_epoch=2",
    "UPDATE catalog_reference_control SET gate_state='pending-smoke',gate_revision=gate_revision+1",
    "DELETE FROM catalog_reference_control", "INSERT OR REPLACE INTO catalog_reference_control SELECT * FROM catalog_reference_control",
    "UPDATE catalog_epoch_metadata SET value='altered'", "DELETE FROM experimental_conversion_metadata",
    "INSERT OR REPLACE INTO commander_rules_profiles SELECT * FROM commander_rules_profiles",
    "INSERT OR REPLACE INTO deck_versions SELECT * FROM deck_versions",
    "INSERT OR REPLACE INTO deck_entries SELECT * FROM deck_entries",
    "UPDATE catalog_sources SET content_sha256='altered'", "DELETE FROM catalog_sources",
    "UPDATE inventory_lots SET printing_id='missing'",
  ]) expect(() => db.exec(sql), sql).toThrow();
  expect(readReferenceToken(db)).toEqual(before);
});

it.each(["foreign_keys", "recursive_triggers"])("fails closed when %s is disabled", async pragma => {
  const { db } = await setup();
  const before = readReferenceToken(db);
  db.pragma(`${pragma}=OFF`);
  for (const sql of ["INSERT INTO decks VALUES ('probe','today',0)", "UPDATE inventory_lots SET quantity=5",
    "DELETE FROM deck_presentations", "INSERT OR REPLACE INTO commander_rules_profiles SELECT * FROM commander_rules_profiles"])
    expect(() => db.exec(sql)).toThrow(/pragmas/u);
  expect(readReferenceToken(db)).toEqual(before);
});

it("persists pending/blocked gates across reopen, rejects stale gate transitions and invalidates reopened tokens", async () => {
  const { handle, db } = await setup();
  const before = readReferenceToken(db);
  const pending = transitionSyntheticWriterGate(db, before, "pending-smoke");
  expect(transitionSyntheticWriterGate(db, pending, "pending-smoke")).toEqual(pending);
  expect(() => transitionSyntheticWriterGate(db, before, "healthy")).toThrow("Stale reference or gate token");
  db.close();
  const reopened = connect(handle);
  expect(readReferenceToken(reopened)).toEqual(pending);
  expect(() => reopened.exec("UPDATE inventory_lots SET quantity=5")).toThrow("gated");
  expect(() => reopened.exec("UPDATE catalog_reference_control SET gate_state='healthy',gate_revision=gate_revision+1"))
    .toThrow("Invalid reference-control mutation");
  const blocked = transitionSyntheticWriterGate(reopened, pending, "blocked");
  expect(() => reopened.exec("INSERT INTO decks VALUES ('probe','today',0)")).toThrow("gated");
  const healthy = transitionSyntheticWriterGate(reopened, blocked, "healthy");
  expect(healthy).toMatchObject({ referenceEpoch: "0", gateRevision: "3", gateState: "healthy" });
  expect(() => withExpectedReferenceToken(reopened, before, () => {})).toThrow("Stale reference or gate token");
  withExpectedReferenceToken(reopened, healthy, () => reopened.exec("UPDATE inventory_lots SET quantity=5"));
  expect(readReferenceToken(reopened).referenceEpoch).toBe("2");
});

it("rejects a stale WAL read snapshot after another connection commits and comparison obtains IMMEDIATE", async () => {
  const { handle, db: reader } = await setup();
  const writer = connect(handle);
  reader.exec("BEGIN");
  const snapshot = readReferenceToken(reader);
  writer.exec("UPDATE inventory_lots SET quantity=5");
  expect(readReferenceToken(reader)).toEqual(snapshot);
  expect(() => withExpectedReferenceToken(reader, snapshot, () => {})).toThrow("top-level");
  reader.exec("COMMIT");
  expect(() => withExpectedReferenceToken(reader, snapshot, () => {})).toThrow("Stale reference or gate token");
});

it("serializes competing writers behind IMMEDIATE, then allows them after rollback", async () => {
  const { handle, db } = await setup();
  const writer = connect(handle);
  writer.pragma("busy_timeout=0");
  const before = readReferenceToken(db);
  expect(() => withExpectedReferenceToken(db, before, () => {
    db.exec("UPDATE inventory_lots SET quantity=8");
    expect(() => writer.exec("UPDATE inventory_lots SET quantity=5")).toThrow(/locked/u);
    expect(() => transitionSyntheticWriterGate(writer, before, "pending-smoke")).toThrow(/locked/u);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(readReferenceToken(db)).toEqual(before);
  writer.exec("UPDATE inventory_lots SET quantity=5");
  expect(readReferenceToken(db).referenceEpoch).toBe("2");
});

// Counter boundary setup deliberately uses DDL only in this disposable fixture; the opener then
// verifies the original trigger again. No public API can set/decrement a counter.
function seedCounter(db: Database.Database, column: "reference_epoch" | "gate_revision", value: bigint) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name='epoch_v1_control_update'").get() as { sql: string };
  db.exec("DROP TRIGGER epoch_v1_control_update");
  db.prepare(`UPDATE catalog_reference_control SET ${column}=?`).run(value);
  db.exec(sql);
}
it("handles exact 64-bit epochs beyond JS precision, refuses overflow and rolls back partial work at the boundary", async () => {
  const { handle, db } = await setup();
  seedCounter(db, "reference_epoch", maximumReferenceEpoch - 1n);
  const checked = connect(handle);
  const before = readReferenceToken(checked);
  expect(before.referenceEpoch).toBe("9223372036854775806");
  expect(() => checked.exec("UPDATE inventory_lots SET quantity=5")).toThrow("Reference epoch exhausted");
  expect(readReferenceToken(checked)).toEqual(before);
  checked.exec("UPDATE inventory_lots SET quantity=5 WHERE id='new-lot'");
  expect(readReferenceToken(checked).referenceEpoch).toBe(maximumReferenceEpoch.toString());
  expect(() => checked.exec("DELETE FROM deck_presentations")).toThrow("Reference epoch exhausted");
  expect(transitionSyntheticWriterGate(checked, readReferenceToken(checked), "pending-smoke").referenceEpoch)
    .toBe(maximumReferenceEpoch.toString());
});
it("refuses gate revision overflow without changing gate or epoch", async () => {
  const { db } = await setup();
  seedCounter(db, "gate_revision", maximumReferenceEpoch);
  const before = readReferenceToken(db);
  expect(() => transitionSyntheticWriterGate(db, before, "pending-smoke")).toThrow("Invalid reference-control mutation");
  expect(readReferenceToken(db)).toEqual(before);
});

it.each(["missing trigger", "unknown table", "changed schema", "wrong identity", "wrong format"])("rejects %s on reopen", async failure => {
  const { handle, db } = await setup();
  if (failure === "missing trigger") db.exec("DROP TRIGGER epoch_v1_inventory_lots_insert_gate");
  if (failure === "unknown table") db.exec("CREATE TABLE unclassified(id TEXT)");
  if (failure === "changed schema") db.exec("ALTER TABLE decks ADD COLUMN unclassified TEXT");
  if (failure === "wrong identity") handle.storeId = "other-store";
  if (failure === "wrong format") handle.kind = "unsupported" as typeof epochStoreFormat;
  expect(() => openSyntheticEpochStore(handle)).toThrow();
});
it("requires synchronous top-level work and rolls back a returned thenable", async () => {
  const { db } = await setup();
  const before = readReferenceToken(db);
  expect(() => withExpectedReferenceToken(db, before, () => {
    db.exec("UPDATE inventory_lots SET quantity=5");
    return Promise.resolve();
  })).toThrow("must be synchronous");
  expect(readReferenceToken(db)).toEqual(before);
});

it("rejects another store's token and unregistered raw connections while allowing conservative invalidation", async () => {
  const first = await setup();
  const second = await setup();
  expect(() => withExpectedReferenceToken(second.db, readReferenceToken(first.db), () => {})).toThrow("Stale reference or gate token");
  const raw = new Database(first.handle.path);
  connections.push(raw);
  raw.pragma("foreign_keys=ON");
  raw.pragma("recursive_triggers=ON");
  expect(() => raw.exec("UPDATE inventory_lots SET quantity=5")).toThrow(/epoch_gate_authorized/u);
  expect(() => transitionSyntheticWriterGate(raw, readReferenceToken(first.db), "pending-smoke"))
    .toThrow("controlled synthetic epoch connection");
  first.db.exec("UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1");
  expect(readReferenceToken(first.db).referenceEpoch).toBe("1");
});
