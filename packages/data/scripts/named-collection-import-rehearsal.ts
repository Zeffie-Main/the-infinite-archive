// packages/data/scripts/named-collection-import-rehearsal.ts
// Authored offline production fixture: exercises the named-collection import
// path (review -> prepareNamedCollectionImportUserWrite -> writer.apply) end
// to end. Failure injection uses only a TEMP trigger created on the writer's
// own SQLite connection; no persistent schema or core fault options added.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { collectionDestinationSchema } from "@mtg-tool/shared";
import { openDatabase } from "../src/database.js";
import type { DatabaseConnection } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { catalogTableDigest } from "../src/catalog-legacy-component.js";
import { catalogSchemaSha256, readCatalogReferenceToken } from "../src/catalog-reference-control.js";
import { reviewNamedCollectionImport, CollectionStoreError } from "../src/collection-store.js";
import { prepareNamedCollectionImportUserWrite, type CatalogUserWritePlan } from "../src/catalog-user-writes.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  readProductionApplicationHandle,
  activateInitialProductionComposition,
  openProductionApplicationStores,
} from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

assert.equal(process.argv.length, 2, "Offline authored fixtures only");
const parent = fileURLToPath(new URL("../../../.local/named-collection-import/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
  // 1) Fixture -> verified backup -> production init -> activation -> named upgrade step only.
  const original = openDatabase(await createMigrationFixture(root, true));
  const originalBackup = join(root, "original.sqlite");
  try { await createVerifiedBackup(original, originalBackup); } finally { original.close(); }
  const converted = join(root, "converted");
  const initialState = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: originalBackup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({ conversionDirectory: converted, destinationDirectory: initialState, composition: true, evidenceLayout: "legacy" });
  assert.equal(initial.controlFormat, "composition-v1");
  const initialCheckpoint = join(initialState, "initialization.json");
  const initialPin = await sha256File(initialCheckpoint);
  const oldHandle = await readProductionApplicationHandle(initialCheckpoint, initialPin);
  await activateInitialProductionComposition(oldHandle);
  const oldBackup = join(root, "old-backup");
  await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: oldBackup });
  const oldBackupPin = await sha256File(join(oldBackup, "backup.json"));
  const namedDir = join(root, "named-upgrade");
  await restoreProductionCompositionBackup({
    ...oldHandle, backupDirectory: oldBackup, destinationDirectory: namedDir,
    namedCollectionsUpgrade: { backupManifestSha256: oldBackupPin },
  });
  const namedCheckpoint = join(namedDir, "restoration.json");
  const namedPin = await sha256File(namedCheckpoint);
  const handle = await readProductionApplicationHandle(namedCheckpoint, namedPin);
  const userFileHashBefore = await sha256File(oldHandle.userPath);

  const stores = await openProductionApplicationStores(handle);
  try {
    let printingId: string;
    {
      const lease = await stores.reader.acquire();
      try {
        printingId = (lease.connection.sqlite.prepare("SELECT printing_id FROM inventory_lots WHERE id='new-lot'").get() as { printing_id: string }).printing_id;
      } finally { lease.release(); }
    }
    assert(printingId);
    const csvA = `scryfall_id,quantity,finish\n${printingId},2,foil\n`;
    const csvB = `scryfall_id,quantity,finish\n${printingId},5,foil\n`;
    const csvC = `scryfall_id,quantity,finish\n${printingId},6,foil\n`;
    const badCSV = `scryfall_id,quantity,finish\n${randomUUID()},2,foil\n`;

    // Helper snapshots every user table reachable from this connection
    // (sqlite_master tables only; no catalog attached views) plus control token.
    const snapshot = (conn: DatabaseConnection) => {
      const sqlite = conn.sqlite;
      const tables = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(r => r.name);
      const digests: Record<string, unknown> = {};
      for (const t of tables) digests[t] = catalogTableDigest(sqlite, t);
      return { digests, token: readCatalogReferenceToken(sqlite), schema: catalogSchemaSha256(sqlite) };
    };
    const sourceLots = (conn: DatabaseConnection, ns: string) => conn.sqlite.prepare(`
      SELECT lot.* FROM collection_source_heads head
      JOIN collection_snapshots s ON s.id = head.active_snapshot_id
      JOIN collection_snapshot_lots m ON m.snapshot_id = s.id
      JOIN inventory_lots lot ON lot.id = m.inventory_lot_id
      WHERE head.source_namespace = ? ORDER BY lot.id`).all(ns);
    const sourceHead = (conn: DatabaseConnection, ns: string) =>
      (conn.sqlite.prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?").get(ns) as { active_snapshot_id: string } | undefined)?.active_snapshot_id ?? null;
    const takeSnapshot = async () => { const l = await stores.reader.acquire(); try { return snapshot(l.connection); } finally { l.release(); } };

    const idA = randomUUID(), nsA = `collection-${randomUUID()}`;
    const idB = randomUUID(), nsB = `collection-${randomUUID()}`;
    const destA = collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: idA, proposedSourceNamespace: nsA, name: "Alpha" });
    const destB = collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: idB, proposedSourceNamespace: nsB, name: "Bravo" });
    const existingA = collectionDestinationSchema.parse({ kind: "existing", collectionId: idA });
    const existingB = collectionDestinationSchema.parse({ kind: "existing", collectionId: idB });

    // Equal null heads and identical hashes cannot transfer a reviewed destination.
    {
      const lease = await stores.reader.acquire();
      try {
        const before = snapshot(lease.connection);
        const reviewA = reviewNamedCollectionImport(lease.connection, csvA, { destination: destA });
        const reviewB = reviewNamedCollectionImport(lease.connection, csvA, { destination: destB });
        assert.equal(reviewA.expectedActiveSnapshotId, null); assert.equal(reviewB.expectedActiveSnapshotId, null);
        assert.equal(reviewA.effectiveContentSha256, reviewB.effectiveContentSha256);
        assert.notEqual(reviewA.fingerprint, reviewB.fingerprint);
        for (const fingerprint of [reviewA.fingerprint, "0".repeat(64)]) {
          assert.throws(() => prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
            destination: destB, destinationReviewFingerprint: fingerprint,
          }), (error: unknown) => error instanceof CollectionStoreError && error.code === "destination-review-stale");
        }
        assert.throws(() => prepareNamedCollectionImportUserWrite(lease.connection, csvB, {
          destination: destA, destinationReviewFingerprint: reviewA.fingerprint,
        }), (error: unknown) => error instanceof CollectionStoreError && error.code === "destination-review-stale");
        assert.deepEqual(snapshot(lease.connection), before);
      } finally { lease.release(); }
    }

    // (a) Review is genuinely a no-write operation.
    {
      const lease = await stores.reader.acquire();
      try {
        const before = snapshot(lease.connection);
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: destA, format: "generic-collection-csv" });
        assert.equal(Object.hasOwn(review, "warnings"), false);
        assert.equal(review.fingerprint.length, 64);
        assert.equal(review.effectiveContentSha256, review.preview.contentSha256);
        assert(Object.isFrozen(review));
        assert(Object.isFrozen(review.preview));
        assert(Object.isFrozen(review.preview.rows));
        assert(Object.isFrozen(review.destination));
        const after = snapshot(lease.connection);
        assert.deepEqual(after, before);
      } finally { lease.release(); }
    }

    // (b) Prepare + apply A; plan & review deep-frozen; source UUID independent.
    {
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: destA, format: "generic-collection-csv" });
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: destA, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        assert(Object.isFrozen(prepared));
        assert(Object.isFrozen(prepared.registry));
        assert.notEqual(idA, nsA.slice("collection-".length));
        const report = await stores.writer.apply(lease, prepared);
        assert.equal(report.state, "applied");
        assert.equal(report.destinationKind, "new");
        assert.equal(report.collectionId, idA);
      } finally { lease.release(); }
    }

    // (c) Review for B: identical content in another binder is not a warning, and
    // the review still writes nothing.
    {
      const lease = await stores.reader.acquire();
      try {
        const before = snapshot(lease.connection);
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: destB, format: "generic-collection-csv" });
        assert.equal(Object.hasOwn(review, "warnings"), false);
        assert.deepEqual(snapshot(lease.connection), before);
      } finally { lease.release(); }
    }

    // (d) Applying the same CSV to B succeeds without an extra acknowledgement.
    {
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: destB, format: "generic-collection-csv" });
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: destB, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        const report = await stores.writer.apply(lease, prepared);
        assert.equal(report.state, "applied");
        assert.equal(report.collectionId, idB);
      } finally { lease.release(); }
    }

    // (f) Same CSV in A and B: separate physical holdings (distinct lot rows).
    let bLotsAfterApply: unknown[] = [], bHeadAfterApply: string | null = null;
    {
      const lease = await stores.reader.acquire();
      try {
        const aLots = sourceLots(lease.connection, nsA) as { id: string; quantity: number }[];
        bLotsAfterApply = sourceLots(lease.connection, nsB);
        bHeadAfterApply = sourceHead(lease.connection, nsB);
        const bLotsTyped = bLotsAfterApply as { id: string; quantity: number }[];
        assert.equal(aLots.length, 1); assert.equal(bLotsTyped.length, 1);
        assert.notEqual(aLots[0]!.id, bLotsTyped[0]!.id, "A and B must record separate physical lots");
        assert.equal(aLots[0]!.quantity, 2); assert.equal(bLotsTyped[0]!.quantity, 2);
      } finally { lease.release(); }
    }

    // (g) Re-applying the identical file to B adds the file again; the new batch
    // and lots are the write, not a no-op.
    {
      const before = await takeSnapshot();
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: existingB, format: "generic-collection-csv" });
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: existingB, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        const report = await stores.writer.apply(lease, prepared);
        assert.equal(report.state, "applied");
        assert.equal(report.destinationKind, "existing");
        assert.notEqual(report.snapshotId, bHeadAfterApply);
      } finally { lease.release(); }
      assert.notDeepEqual(await takeSnapshot(), before);
      const afterLease = await stores.reader.acquire();
      try {
        bHeadAfterApply = sourceHead(afterLease.connection, nsB);
        bLotsAfterApply = sourceLots(afterLease.connection, nsB);
        assert.equal((bLotsAfterApply as unknown[]).length, 2);
      } finally { afterLease.release(); }
    }

    // (h) Adding csvB and then re-adding historical csvA both append fresh lots.
    {
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, csvB, { destination: existingA, format: "generic-collection-csv" });
        assert.equal(Object.hasOwn(review, "warnings"), false);
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, csvB, {
          destination: existingA, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        const report = await stores.writer.apply(lease, prepared);
        assert.equal(report.state, "applied");
      } finally { lease.release(); }

      const lease2 = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease2.connection, csvA, { destination: existingA, format: "generic-collection-csv" });
        assert.equal(Object.hasOwn(review, "warnings"), false);
        const prepared = prepareNamedCollectionImportUserWrite(lease2.connection, csvA, {
          destination: existingA, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        assert.equal((await stores.writer.apply(lease2, prepared)).state, "applied");
      } finally { lease2.release(); }
      const afterLease = await stores.reader.acquire();
      try {
        assert.equal(sourceLots(afterLease.connection, nsA).length, 3);
      } finally { afterLease.release(); }

      const bLease = await stores.reader.acquire();
      try {
        assert.equal(sourceHead(bLease.connection, nsB), bHeadAfterApply);
        assert.deepEqual(sourceLots(bLease.connection, nsB), bLotsAfterApply);
      } finally { bLease.release(); }
    }

    // Head changes inside the same guarded transaction invalidate the original
    // closure; earlier writes in that transaction must also roll back.
    {
      const lease = await stores.reader.acquire();
      try {
        const reviewed = reviewNamedCollectionImport(lease.connection, csvA, { destination: existingA });
        const exact = prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: existingA, destinationReviewFingerprint: reviewed.fingerprint,
        });
        const changingReview = reviewNamedCollectionImport(lease.connection, csvC, { destination: existingA });
        const changing = prepareNamedCollectionImportUserWrite(lease.connection, csvC, {
          destination: existingA, destinationReviewFingerprint: changingReview.fingerprint,
        });
        const before = snapshot(lease.connection);
        const wrapper: CatalogUserWritePlan<unknown> = { registry: changing.registry, apply(user) {
          changing.apply(user);
          return exact.apply(user);
        } };
        await assert.rejects(stores.writer.apply(lease, wrapper), (error: unknown) => error instanceof CollectionStoreError && error.code === "destination-review-stale");
        assert.deepEqual(snapshot(lease.connection), before);
      } finally { lease.release(); }
    }

    // TEXT snapshot IDs retain case. Both case-distinct UUIDs are reachable
    // historical snapshots under the actual schema and guarded writer.
    {
      const lowerHead = "cc000001-0000-4000-8000-000000000001";
      const upperHead = lowerHead.toUpperCase();
      function copySnapshotAndSwitch(user: DatabaseConnection, from: string, to: string): void {
        assert.equal(user.sqlite.prepare(`INSERT INTO collection_snapshots
          (id,source_namespace,previous_snapshot_id,import_batch_id,operation,created_at)
          SELECT ?,source_namespace,id,import_batch_id,operation,created_at FROM collection_snapshots WHERE id=? AND source_namespace=?`).run(to, from, nsA).changes, 1);
        user.sqlite.prepare("INSERT INTO collection_snapshot_lots(snapshot_id,inventory_lot_id) SELECT ?,inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id=?").run(to, from);
        assert.equal(user.sqlite.prepare("UPDATE collection_source_heads SET active_snapshot_id=? WHERE source_namespace=? AND active_snapshot_id=?").run(to, nsA, from).changes, 1);
        assert.deepEqual(user.sqlite.pragma("foreign_key_check"), []);
      }
      const seedLease = await stores.reader.acquire();
      try {
        const from = sourceHead(seedLease.connection, nsA);
        assert(from);
        await stores.writer.apply(seedLease, {
          registry: { oracles: [], printings: [], finishes: [], images: [] },
          apply(user) { copySnapshotAndSwitch(user, from, lowerHead); },
        });
      } finally { seedLease.release(); }
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: existingA });
        assert.equal(review.expectedActiveSnapshotId, lowerHead);
        const exact = prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: existingA, destinationReviewFingerprint: review.fingerprint,
        });
        const before = snapshot(lease.connection);
        let caseSwitchReached = false;
        await assert.rejects(stores.writer.apply(lease, {
          registry: exact.registry,
          apply(user) {
            copySnapshotAndSwitch(user, lowerHead, upperHead);
            assert.equal(sourceHead(user, nsA), upperHead);
            assert.equal(user.sqlite.prepare("SELECT count(*) FROM collection_snapshots WHERE id IN (?,?)").pluck().get(lowerHead, upperHead), 2);
            caseSwitchReached = true;
            return exact.apply(user);
          },
        }), (error: unknown) => error instanceof CollectionStoreError && error.code === "destination-review-stale");
        assert.equal(caseSwitchReached, true, "case-only head change must reach the actual core Apply");
        assert.deepEqual(snapshot(lease.connection), before);
        assert.equal(sourceHead(lease.connection, nsA), lowerHead);
        assert.equal(lease.connection.sqlite.prepare("SELECT 1 FROM collection_snapshots WHERE id=?").get(upperHead), undefined);
        assert.equal(sourceHead(lease.connection, nsB), bHeadAfterApply);
        assert.deepEqual(sourceLots(lease.connection, nsB), bLotsAfterApply);
      } finally { lease.release(); }
    }

    // A newly occupied name is rechecked on the writer connection; source and
    // metadata inserts made earlier in this same transaction cannot survive.
    {
      const lease = await stores.reader.acquire();
      try {
        const destinations = [0, 1].map(() => collectionDestinationSchema.parse({kind: "new", proposedCollectionId: randomUUID(), proposedSourceNamespace: `collection-${randomUUID()}`, name: "Race name"}));
        const plans = destinations.map(destination => {
          const review = reviewNamedCollectionImport(lease.connection, csvB, { destination });
          return prepareNamedCollectionImportUserWrite(lease.connection, csvB, { destination, destinationReviewFingerprint: review.fingerprint });
        });
        const before = snapshot(lease.connection);
        await assert.rejects(stores.writer.apply(lease, {registry: plans[0]!.registry, apply(user) {
          plans[0]!.apply(user);
          return plans[1]!.apply(user);
        }}), (error: unknown) => error instanceof CollectionStoreError && error.code === "destination-name-collision");
        assert.deepEqual(snapshot(lease.connection), before);
      } finally { lease.release(); }
    }

    // (i) Supplied fingerprint belongs to a different destination.
    {
      const lease = await stores.reader.acquire();
      try {
        const reviewB = reviewNamedCollectionImport(lease.connection, csvB, { destination: existingB, format: "generic-collection-csv" });
        assert.throws(() => prepareNamedCollectionImportUserWrite(lease.connection, csvB, {
          destination: existingA, destinationReviewFingerprint: reviewB.fingerprint, format: "generic-collection-csv",
        }), (e: unknown) => e instanceof CollectionStoreError && e.code === "destination-review-stale");
      } finally { lease.release(); }
    }

    // (j) Strict options: unknown fields, malformed fingerprint, wrong-typed ack.
    {
      const lease = await stores.reader.acquire();
      try {
        const dest = collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: randomUUID(), proposedSourceNamespace: `collection-${randomUUID()}`, name: "Strict" });
        assert.throws(() => reviewNamedCollectionImport(lease.connection, csvA, { destination: dest, format: "generic-collection-csv", extraOption: 1 } as never));
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: dest, format: "generic-collection-csv" });
        assert.throws(() => prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: dest, destinationReviewFingerprint: "not-a-hash" as never, format: "generic-collection-csv",
        }));
        assert.throws(() => prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: dest, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
          unexpectedOption: true,
        } as never));
      } finally { lease.release(); }
    }

    // (k) Name / id / source collisions and absent destination.
    {
      const lease = await stores.reader.acquire();
      try {
        assert.throws(() => reviewNamedCollectionImport(lease.connection, csvA, {
          destination: collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: randomUUID(), proposedSourceNamespace: `collection-${randomUUID()}`, name: "Alpha" }),
          format: "generic-collection-csv",
        }), (e: unknown) => e instanceof CollectionStoreError && e.code === "destination-name-collision");
        assert.throws(() => reviewNamedCollectionImport(lease.connection, csvA, {
          destination: collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: idA, proposedSourceNamespace: `collection-${randomUUID()}`, name: "Other" }),
          format: "generic-collection-csv",
        }), (e: unknown) => e instanceof CollectionStoreError && e.code === "destination-id-collision");
        assert.throws(() => reviewNamedCollectionImport(lease.connection, csvA, {
          destination: collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: randomUUID(), proposedSourceNamespace: nsA, name: "Other2" }),
          format: "generic-collection-csv",
        }), (e: unknown) => e instanceof CollectionStoreError && e.code === "destination-source-collision");
        const absent = { kind: "existing" as const, collectionId: randomUUID() };
        assert.throws(() => reviewNamedCollectionImport(lease.connection, csvA, { destination: absent, format: "generic-collection-csv" }),
          (e: unknown) => e instanceof CollectionStoreError && e.code === "destination-absent");
      } finally { lease.release(); }
    }

    // (l) Invalid preview: apply refuses and leaves every digest and token unchanged.
    {
      const lease = await stores.reader.acquire();
      try {
        const dest = collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: randomUUID(), proposedSourceNamespace: `collection-${randomUUID()}`, name: "Invalid" });
        const review = reviewNamedCollectionImport(lease.connection, badCSV, { destination: dest, format: "generic-collection-csv" });
        assert(review.preview.rows.some(row => row.state !== "matched"));
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, badCSV, {
          destination: dest, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        const before = snapshot(lease.connection);
        await assert.rejects(stores.writer.apply(lease, prepared));
        assert.deepEqual(snapshot(lease.connection), before);
      } finally { lease.release(); }
    }

    // (m) Fault via TEMP trigger on the writer's SQLite connection: fires after
    // named metadata creation and rolls the whole guarded transaction back.
    const idFault = randomUUID(), nsFault = `collection-${randomUUID()}`;
    const destFault = collectionDestinationSchema.parse({ kind: "new", proposedCollectionId: idFault, proposedSourceNamespace: nsFault, name: "Fault" });
    {
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, csvA, { destination: destFault, format: "generic-collection-csv" });
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, csvA, {
          destination: destFault, destinationReviewFingerprint: review.fingerprint, format: "generic-collection-csv",
        });
        const before = snapshot(lease.connection);
        let fired = false;
        const wrapper = {
          registry: prepared.registry,
          apply(user: DatabaseConnection) {
            user.sqlite.function("named_import_fault_probe", () => { fired = true; throw new Error("authored interruption"); });
            user.sqlite.exec(`CREATE TEMP TRIGGER named_import_fault_before_batch BEFORE INSERT ON main.import_batches
              WHEN EXISTS (SELECT 1 FROM main.named_collections WHERE id='${idFault}')
              BEGIN SELECT named_import_fault_probe(); END;`);
            try { return prepared.apply(user); }
            finally {
              try { user.sqlite.exec("DROP TRIGGER IF EXISTS named_import_fault_before_batch"); } catch { /* rollback may have already discarded */ }
            }
          },
        };
        await assert.rejects(stores.writer.apply(lease, wrapper), /authored interruption/);
        assert.equal(fired, true, "fault trigger must fire after named metadata creation");
        const after = snapshot(lease.connection);
        assert.deepEqual(after, before, "all tables and control token must roll back");
        assert.equal(lease.connection.sqlite.prepare("SELECT 1 FROM named_collections WHERE id=?").get(idFault), undefined);
        assert.equal(lease.connection.sqlite.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(nsFault), undefined);
        assert.equal(lease.connection.sqlite.prepare("SELECT 1 FROM import_batches WHERE source_namespace=?").get(nsFault), undefined);
      } finally { lease.release(); }
    }

    // A warning-bearing active CSV still needs ordinary preview acknowledgment
    // before its no-op is accepted; no history or epoch can change on refusal.
    {
      const destination = collectionDestinationSchema.parse({kind: "new", proposedCollectionId: randomUUID(), proposedSourceNamespace: `collection-${randomUUID()}`, name: "Warning destination"});
      const warningCsv = `scryfall_id,quantity,finish,mystery\n${printingId},2,foil,authored\n`;
      const lease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(lease.connection, warningCsv, {destination});
        assert(review.preview.issues.some(issue => issue.severity === "warning"));
        const prepared = prepareNamedCollectionImportUserWrite(lease.connection, warningCsv, {destination, destinationReviewFingerprint: review.fingerprint, acknowledgeWarnings: true});
        assert.equal((await stores.writer.apply(lease, prepared)).state, "applied");
      } finally {lease.release();}
      assert.equal(destination.kind, "new");
      const existing = collectionDestinationSchema.parse({kind: "existing", collectionId: destination.kind === "new" ? destination.proposedCollectionId : ""});
      const noOpLease = await stores.reader.acquire();
      try {
        const review = reviewNamedCollectionImport(noOpLease.connection, warningCsv, {destination: existing});
        const prepared = prepareNamedCollectionImportUserWrite(noOpLease.connection, warningCsv, {destination: existing, destinationReviewFingerprint: review.fingerprint});
        const before = snapshot(noOpLease.connection);
        await assert.rejects(stores.writer.apply(noOpLease, prepared), (error: unknown) => error instanceof CollectionStoreError && error.code === "preview-not-applicable");
        assert.deepEqual(snapshot(noOpLease.connection), before);
      } finally {noOpLease.release();}
    }

    // Authored empty Main can be marked manual through the guarded fixture
    // writer. CSV routing must retain that kind and refuse replacement.
    const manualLease = await stores.reader.acquire();
    try {
      await stores.writer.apply(manualLease, {registry: {oracles: [], printings: [], finishes: [], images: []}, apply(user) {
        user.sqlite.prepare("UPDATE collection_sources SET source_kind='manual' WHERE namespace='primary-collection'").run();
      }});
    } finally {manualLease.release();}
    const manualRead = await stores.reader.acquire();
    try {
      const id = manualRead.connection.sqlite.prepare("SELECT id FROM named_collections WHERE source_namespace='primary-collection'").pluck().get() as string;
      const before = snapshot(manualRead.connection);
      assert.throws(() => reviewNamedCollectionImport(manualRead.connection, csvA, {destination: {kind: "existing", collectionId: id}}), (error: unknown) => error instanceof CollectionStoreError && error.code === "destination-kind-invalid");
      assert.deepEqual(snapshot(manualRead.connection), before);
      assert.equal(manualRead.connection.sqlite.prepare("SELECT source_kind FROM collection_sources WHERE namespace='primary-collection'").pluck().get(), "manual");
    } finally {manualRead.release();}
  } finally { stores.close(); }

  // Original user file bytes unchanged by any rehearsal path.
  assert.equal(await sha256File(oldHandle.userPath), userFileHashBefore);

  console.log(JSON.stringify({
    privateInputUsed: false,
    selectable: false,
    reviewNoWrite: true,
    sameCsvImportsToBothBinders: true,
    existingNoOp: true,
    replaceAndHistoricalReuse: true,
    fingerprintMismatchRefused: true,
    caseDistinctHistoricalHeadRefused: true,
    strictOptionsRefused: true,
    collisionsRefused: true,
    absentDestinationRefused: true,
    invalidPreviewRefused: true,
    frozenReviewAndPlan: true,
    faultRolledBack: true,
    manualDestinationRefused: true,
    noOpWarningsValidated: true,
    bPreservedAcrossAReplace: true,
    epochAccounted: true,
    originalFilesUnchanged: true,
  }));
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
  async function unseal(path: string): Promise<void> {
    unsealOwnedWindowsDirectory(path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await unseal(child);
      else unsealOwnedWindowsFile(child);
    }
  }
  await unseal(root);
  await rm(root, { recursive: true, force: true });
}
