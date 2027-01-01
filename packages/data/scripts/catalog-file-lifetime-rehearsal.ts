// Offline native rehearsal; no production store selection or user data.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { GuardedCatalogFileCache, openImmutableCatalog, type CatalogVerificationIdentity } from "../src/catalog-verified-files.js";
import { createGuardedCatalogReadView } from "../src/catalog-read-view.js";
import { assertDatabaseIntegrity } from "../src/backup.js";

const root = fileURLToPath(new URL("../../../.local/native-lifetime-rehearsal/", import.meta.url));
mkdirSync(root, { recursive: true });
const directory = mkdtempSync(join(root, "fixture-")), path = join(directory, "catalog.sqlite"), other = join(directory, "other.sqlite");
let verifications = 0;
const cache = new GuardedCatalogFileCache(async (_identity, open) => {
  const db = open();
  try { assertDatabaseIntegrity(db.sqlite); assert.equal(db.sqlite.prepare("SELECT value FROM evidence").pluck().get(), "verified base"); }
  finally { db.close(); }
  verifications++; return { fullTestVerification: true };
});
let writer: Database.Database | undefined;
try {
  const initial = new Database(path);
  initial.pragma("journal_mode=WAL"); initial.exec("CREATE TABLE evidence(value TEXT); INSERT INTO evidence VALUES('verified base')");
  // Minimal authored projection schema exercises the actual guarded ATTACH path.
  initial.exec(`
    CREATE TABLE oracle_cards(oracle_id TEXT); CREATE TABLE card_faces(oracle_id TEXT);
    CREATE TABLE oracle_name_aliases(oracle_id TEXT); CREATE TABLE printings(printing_id TEXT);
    CREATE TABLE printing_name_aliases(printing_id TEXT); CREATE TABLE printing_finishes(printing_id TEXT);
    CREATE TABLE printing_images(printing_id TEXT,face_index INTEGER); CREATE TABLE printing_face_facts(printing_id TEXT);
    CREATE TABLE card_relations(source_printing_id TEXT); CREATE TABLE price_observations(id INTEGER,printing_id TEXT);
    CREATE TABLE commander_catalog_fact_snapshots(source_snapshot_id TEXT);
    CREATE TABLE commander_catalog_facts(source_snapshot_id TEXT,oracle_id TEXT);
    CREATE TABLE source_snapshots(id TEXT,status TEXT);
  `);
  initial.close();
  const bytes = readFileSync(path);
  const identity: CatalogVerificationIdentity = { path, format: "offline-rehearsal", schemaVersion: 1,
    normalizationVersion: "test", runtimeVersion: process.version, sourceManifestSha256: "a".repeat(64),
    sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  if (process.argv.includes("--expect-disabled-uri")) {
    await assert.rejects(cache.acquire(identity), /SQLITE_USE_URI=1/u);
    console.log(JSON.stringify({ disabledUriRefused: true }));
  } else {
  const first = await cache.acquire(identity);
  copyFileSync(path, other); writer = new Database(other);
  writer.pragma("wal_autocheckpoint=0"); writer.exec("UPDATE evidence SET value='unverified WAL'");
  copyFileSync(other + "-wal", path + "-wal");
  // Prove the injected WAL is meaningful to an ordinary readonly open.
  const ordinary = new Database(path, { readonly: true });
  assert.equal(ordinary.prepare("SELECT value FROM evidence").pluck().get(), "unverified WAL"); ordinary.close();
  const immutable = openImmutableCatalog(first);
  assert.equal(immutable.sqlite.prepare("SELECT value FROM evidence").pluck().get(), "verified base"); immutable.close();
  const userPath = join(directory, "user.sqlite"); new Database(userPath).close();
  const main = new Database(userPath, { readonly: true });
  const view = createGuardedCatalogReadView(main, [{ generationId: "test-base", path, lease: first }], "test-source");
  assert.equal(view.sqlite.prepare("SELECT value FROM catalog_0.evidence").pluck().get(), "verified base");
  assert.throws(() => { view.sqlite.pragma("query_only=OFF"); view.sqlite.exec("UPDATE catalog_0.evidence SET value='bad'"); }, /readonly/u);
  view.close();
  first.release();
  const second = await cache.acquire(identity); second.release();
  const third = await cache.acquire(identity); third.release();
  assert.equal(verifications, 1);
  console.log(JSON.stringify({ immutableWalIsolation: true, immutableAttachmentIsolation: true, coldVerifications: verifications, warmAcquisitions: 2 }));
  }
} finally { cache.close(); writer?.close(); rmSync(directory, { recursive: true, force: true }); }
