import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { isPreparedCollectionUserWrite, isPreparedDeckUserWrite, prepareCollectionImportForCatalogWrite, prepareCollectionUserWrite, prepareDeckDeleteUserWrite, prepareDeckPresentationUserWrite, prepareDeckUserWrite, prepareEmptyNamedCollectionUserWrite } from "@mtg-tool/data";
import {
  deckDocumentResponseSchema,
  deckDocumentSchema,
  deckPreferenceSnapshotSchema,
  formatBinderCoverImage,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import Database from "better-sqlite3";
import { buildApp } from "../../../apps/api/src/app.js";
import { runCatalogUserWrite } from "../dist/catalog-user-write-context.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import {
  blockProductionActivation,
  cancelProductionActivation,
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  prepareProductionCompositionFallback,
  productionCompositionExtension,
  productionCompositionExtensionFor,
  productionCompositionInventoryMetadataFor,
  readProductionActivationSnapshot,
  readProductionComposition,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
  productionCandidateFromRead,
} from "../src/catalog-production-composition-read-store.js";
import { catalogReviewBinding } from "../src/catalog-read-store.js";
import { catalogSchemaSha256, validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { captureCatalogReferenceSnapshot } from "../src/catalog-reference-snapshot.js";
import type { CatalogRegistryRows, CatalogUserWritePlan } from "../src/catalog-user-writes.js";
import {
  prepareCollectionUndoUserWrite,
  prepareManualHoldingUserWrite,
  prepareRulesProfileUserWrite,
} from "../src/catalog-user-writes.js";
import { openImmutableCatalog } from "../src/catalog-verified-files.js";
import type { ApplyCollectionImportOptions } from "../src/collection-store.js";
import { openDatabase } from "../src/database.js";
import { getActiveDeck, getDeckVersion } from "../src/deck-store.js";
import { installNamedCollectionRetirementSchema } from "../src/named-collection-schema.js";
import { getPrintingImageReference } from "../src/printing-image-reference.js";
import { SCRYFALL_BULK_ENDPOINT, ScryfallClient } from "../src/scryfall-client.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  activateInitialProductionComposition,
  assertCurrentStoreCheckpoint,
  openProductionApplicationStores,
  readProductionApplicationHandle,
  readProductionRefreshConfiguration,
} from "./catalog-production-application.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  buildProductionCandidate,
  createProductionCandidateCache,
  type ProductionCandidateOptions,
} from "./catalog-production-candidate.js";
import {
  acquireRegisteredProductionClosure,
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import {
  createProductionCatalogMaintenanceStore,
  recoverProductionComposition,
  refreshProductionComposition,
} from "./catalog-production-maintenance.js";
import { type ProductionMappingComponent } from "./catalog-production-mapping.js";

assert.equal(process.argv.length, 2, "Authored offline fixtures only");
const parent = fileURLToPath(new URL("../../../.local/production-composition-tests/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
const cases: string[] = [],
  caches: { close(): void }[] = [],
  leases: { release(): void }[] = [];
const readers: { close(): void }[] = [];
const startedAt = performance.now();
let assertionsFinishedAt = startedAt;
function operatorCommand(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./catalog-production-store-cli.ts", import.meta.url)), ...args],
    { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim()) as {
    command: string;
    result: { head?: { state: string }; availability?: string };
    applicationSelectionChanged: boolean;
  };
}
try {
  const fixture = await createMigrationFixture(root),
    original = openDatabase(fixture),
    backup = join(root, "verified.sqlite");
  try {
    await createVerifiedBackup(original, backup);
  } finally {
    original.close();
  }
  const converted = join(root, "converted"),
    destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({
    conversionDirectory: converted,
    destinationDirectory: destination,
    composition: true,
    evidenceLayout: "legacy",
  });
  const checkpointPath = join(destination, "initialization.json");
  const checkpointSha256 = await sha256File(checkpointPath);
  await assert.rejects(readProductionApplicationHandle(checkpointPath, "0".repeat(64)), /hash changed/u);
  await assert.rejects(readProductionApplicationHandle(checkpointPath, "invalid"));
  const applicationHandle = await readProductionApplicationHandle(checkpointPath, checkpointSha256);
  assert.deepEqual(applicationHandle.controls, initial.controls);
  cases.push("operator checkpoint requires independently pinned publication hash");
  await assert.rejects(openProductionApplicationStores(applicationHandle), /unselected|unavailable|healthy/u);
  cases.push("operator launch refuses unselected initialization before constructing API");
  const legacyReceipt = {
    ...initial.legacy,
    identity: { ...initial.legacy.identity, path: join(destination, ...initial.legacy.identity.path.split("/")) },
  };
  const legacyCache = createLegacyCatalogCache(legacyReceipt);
  caches.push(legacyCache);
  const legacyLease = await legacyCache.acquire(legacyReceipt.identity);
  leases.push(legacyLease);
  const legacy: ProductionMappingComponent = {
    kind: "legacy",
    generationId: "legacy-baseline",
    receipt: legacyReceipt,
    lease: legacyLease,
  };
  const records = (
    await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const printing = "20000000-0000-4000-8000-000000000001",
    removed = "20000000-0000-4000-8000-000000000002",
    oracle = "10000000-0000-4000-8000-000000000001";
  const addedPrinting = "20000000-0000-4000-8000-000000000099";
  const handoffPrinting = "20000000-0000-4000-8000-000000000098";
  const collectionPrinting = "20000000-0000-4000-8000-000000000096";
  async function candidateOptions(id: string, rows: Record<string, unknown>[]) {
    const archive = join(root, `${id}.gz`),
      bytes = gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await writeFile(archive, bytes, { flag: "wx" });
    const options: ProductionCandidateOptions = {
      kind: "authored-offline-archive",
      directory: join(destination, "components", id),
      generationId: id,
      compressedFilePath: archive,
      compressedSha256: await sha256File(archive),
      batchSize: 2,
      minimumRecords: 1,
      retrievedAt: "2026-10-01T00:00:00.000Z",
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000001",
        type: "all_cards",
        name: "Authored production mapping",
        updated_at: "2026-10-01T00:00:00.000Z",
        compressed_size: bytes.length,
        jsonl_download_uri: "https://data.scryfall.io/never-requested-mapping.gz",
      },
    };
    return options;
  }
  async function candidate(id: string, rows: Record<string, unknown>[]) {
    const built = await buildProductionCandidate(await candidateOptions(id, rows)),
      cache = createProductionCandidateCache(built.manifest);
    caches.push(cache);
    const lease = await cache.acquire(built.identity);
    leases.push(lease);
    return { kind: "candidate" as const, generationId: id, manifest: built.manifest, lease };
  }
  const current = await candidate("current", [
    ...records.filter((row) => row.id !== removed),
    { ...records.find((row) => row.id === printing)!, id: addedPrinting },
    { ...records.find((row) => row.id === printing)!, id: handoffPrinting },
    { ...records.find((row) => row.id === printing)!, id: collectionPrinting },
  ]);
  const input = {
    components: [current, legacy],
    currentGenerationId: "current",
    historicalFallbackOrder: ["legacy-baseline"],
  };
  let user = new Database(join(destination, "user.sqlite"));
  try {
    assert.equal(initial.controlFormat, "composition-v1");
    validateCatalogReferenceControl(user, initial.controls, productionCompositionExtension);
    assert.throws(() => user.exec("DELETE FROM catalog_composition_schema"), /immutable/u);
    assert.throws(
      () => user.exec("INSERT INTO catalog_set_compositions VALUES('forged','{}','forged')"),
      /owner required/u,
    );
    cases.push("explicit versioned immutable composition controls");
    const legacyCatalog = openImmutableCatalog(legacyLease);
    const legacySourceSnapshotId = String(
      legacyCatalog.sqlite
        .prepare("SELECT source_snapshot_id FROM legacy_catalog_heads WHERE provider='scryfall' AND feed='all_cards'")
        .pluck()
        .get(),
    );
    legacyCatalog.close();
    const baselineInput = {
      components: [legacy],
      currentGenerationId: "legacy-baseline",
      legacySourceSnapshotId,
      historicalFallbackOrder: [],
    };
    const activationCommand = operatorCommand("activate", checkpointPath, checkpointSha256);
    assert.equal(activationCommand.result.head?.state, "healthy");
    assert.equal(activationCommand.applicationSelectionChanged, false);
    const baselineHead = readProductionActivationSnapshot(user);
    assert.equal(baselineHead.head.state, "healthy");
    cases.push("legacy-only initial composition activation");
    await assert.rejects(activateInitialProductionComposition(applicationHandle), /unselected/u);
    assert.deepEqual(readProductionActivationSnapshot(user), baselineHead);
    cases.push("operator initial activation refuses to rewind a selected composition");
    let validations = 0, diagnosticFailures = 0;
    const reader = await openProductionCompositionReadStore({
      userPath: join(destination, "user.sqlite"),
      controls: initial.controls,
      legacy: legacyReceipt,
      onInventoryValidation: () => validations++,
      onPerformanceStage: () => { diagnosticFailures++; throw new Error("Ignored diagnostic failure"); },
    });
    readers.push(reader);
    const baselineLease = await reader.acquire();
    assert.equal(baselineLease.generationId, "legacy-baseline");
    assert.equal(validations, 1, "Unchanged head must reuse its inventory validation");
    assert(diagnosticFailures >= 4, "Diagnostic observer errors must not interrupt complete validation");
    leases.push(baselineLease);
    cases.push("guarded request opener validates startup and reuses unchanged user inventory");
    const prepared = prepareProductionCompositionActivation(user, input);
    assert.deepEqual(readProductionActivationSnapshot(user), baselineHead);
    const composition = readProductionComposition(user, prepared.setId);
    assert.deepEqual(
      composition.members.map((row) => row.generationId),
      ["current", "legacy-baseline"],
    );
    const mappings = user
      .prepare("SELECT evidence_json FROM catalog_dependency_mappings WHERE set_id=?")
      .all(prepared.setId) as { evidence_json: string }[];
    assert(mappings.some((row) => JSON.parse(row.evidence_json).reason === "original-art"));
    assert(mappings.some((row) => JSON.parse(row.evidence_json).reason === "historical"));
    assert(mappings.some((row) => JSON.parse(row.evidence_json).reason === "original-source"));
    cases.push("persisted full closure original art source and historical dependencies");
    cancelProductionActivation(user, prepared);
    assert.throws(() => switchProductionActivation(user, prepared), /Cancelled/u);
    assert.deepEqual(readProductionActivationSnapshot(user), baselineHead);
    cases.push("cancelled composition job cannot publish");
    const stale = prepareProductionCompositionActivation(user, input);
    user.exec("UPDATE decks SET deleting=deleting");
    assert.throws(() => switchProductionActivation(user, stale), /Stale/u);
    cases.push("direct user writes advance epoch and invalidate prepared switch");
    const fresh = prepareProductionCompositionActivation(user, input);
    const oldReader = new Database(join(destination, "user.sqlite"), { readonly: true });
    oldReader.exec("BEGIN");
    const oldHead = readProductionActivationSnapshot(oldReader);
    const pending = switchProductionActivation(user, fresh);
    assert.equal(pending.head.state, "pending-smoke");
    await assert.rejects(reader.acquire(), /smoke\/recovery required/u);
    assert.equal(baselineLease.generationId, "legacy-baseline");
    assert.equal(
      readProductionActivationSnapshot(baselineLease.connection.sqlite).head.activeSetId,
      baselineHead.head.activeSetId,
    );
    assert(baselineLease.connection.sqlite.prepare("SELECT 1 FROM printings WHERE printing_id=?").get(removed));
    assert.deepEqual(readProductionActivationSnapshot(oldReader), oldHead);
    oldReader.close();
    assert.throws(() => user.exec("UPDATE decks SET deleting=deleting"), /gated/u);
    cases.push("atomic switch preserves existing WAL snapshots and gates new writes");
    assert.throws(
      () =>
        completeProductionCompositionSmoke(user, pending, {
          ...input,
          referencePins: [{ family: "image", key: [printing, 1], generationId: "current" }],
        }),
      /composition changed/u,
    );
    assert.deepEqual(readProductionActivationSnapshot(user), pending);
    cases.push("smoke refuses changed original artwork pins");
    const corruptSmokePath = join(destination, "corrupt-smoke.sqlite");
    await user.backup(corruptSmokePath);
    const corruptSmoke = new Database(corruptSmokePath);
    const secondMapping = corruptSmoke.prepare(
      "SELECT rowid,evidence_json FROM catalog_dependency_mappings WHERE set_id=? ORDER BY rowid LIMIT 1 OFFSET 1",
    ).get(pending.head.activeSetId) as { rowid: number; evidence_json: string };
    assert(secondMapping, "Authored smoke fixture needs a non-first mapping");
    const updateGuards = corruptSmoke.prepare(
      "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='catalog_dependency_mappings'",
    ).all() as { name: string; sql: string }[];
    // Deliberate privileged corruption of an isolated fixture copy, preserving guard DDL.
    const replaceEvidence = (evidence: string) => corruptSmoke.transaction(() => {
      for (const trigger of updateGuards) corruptSmoke.exec(`DROP TRIGGER "${trigger.name}"`);
      corruptSmoke.prepare("UPDATE catalog_dependency_mappings SET evidence_json=? WHERE rowid=?")
        .run(evidence, secondMapping.rowid);
      for (const trigger of updateGuards) corruptSmoke.exec(trigger.sql);
    })();
    replaceEvidence(JSON.stringify({ ...JSON.parse(secondMapping.evidence_json), generationId: "authored-corruption" }));
    try {
      validateCatalogReferenceControl(corruptSmoke, initial.controls, productionCompositionExtension);
      assert.throws(() => completeProductionCompositionSmoke(corruptSmoke, pending, input), /Registered dependency evidence changed/u);
      assert.deepEqual(readProductionActivationSnapshot(corruptSmoke), pending);
      await assert.rejects(createProductionCompositionBackup({
        userPath: corruptSmokePath,
        controls: initial.controls,
        legacy: legacyReceipt,
        destinationDirectory: join(root, "corrupt-proof-backup"),
      }), /Backup saved dependency evidence changed/u);
      cases.push("batched backup refuses corruption in a non-first saved proof");
    } finally {
      corruptSmoke.close();
    }
    cases.push("batched smoke refuses corruption in a non-first registered proof");
    user.close();
    user = new Database(join(destination, "user.sqlite"));
    validateCatalogReferenceControl(user, initial.controls, productionCompositionExtension);
    const healthy = completeProductionCompositionSmoke(user, readProductionActivationSnapshot(user), input);
    assert.equal(healthy.head.state, "healthy");
    assert.equal(healthy.reference.referenceEpoch, pending.reference.referenceEpoch);
    assert.equal(healthy.head.sequence, pending.head.sequence);
    cases.push("reopened pending composition completes exact smoke without changing user history");
    const selected = await reader.acquire();
    leases.push(selected);
    assert.equal(selected.generationId, "current");
    assert.deepEqual(selected.retainedGenerationIds, ["current", "legacy-baseline"]);
    assert(selected.connection.sqlite.prepare("SELECT 1 FROM printings WHERE printing_id=?").get(removed));
    assert.equal(selected.sourceSnapshotId, current.manifest.source.snapshotId);
    assert.equal(validations, 2);
    cases.push("new requests capture complete current and historical closure after smoke");
    const writer = openProductionCompositionWriteStore({
      userPath: join(destination, "user.sqlite"),
      controls: initial.controls,
      legacy: legacyReceipt,
      onPerformanceStage: () => { diagnosticFailures++; throw new Error("Ignored writer diagnostic failure"); },
    });
    readers.push(writer);
    const newRow = selected.connection.sqlite
      .prepare("SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings WHERE printing_id=?")
      .get(addedPrinting) as CatalogRegistryRows["printings"][number];
    const newImage = selected.connection.sqlite
      .prepare("SELECT printing_id,face_index FROM printing_images WHERE printing_id=? ORDER BY face_index LIMIT 1")
      .get(addedPrinting) as CatalogRegistryRows["images"][number];
    const source = selected.connection.sqlite
      .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
      provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots WHERE id=?`)
      .get(current.manifest.source.snapshotId) as NonNullable<CatalogRegistryRows["sources"]>[number];
    const registry: CatalogRegistryRows = {
      oracles: [oracle],
      printings: [newRow],
      finishes: [],
      images: [newImage],
      sources: [source],
    };
    const plan: CatalogUserWritePlan<number> = {
      registry,
      apply: (connection) => Number(connection.sqlite.prepare("UPDATE decks SET deleting=deleting").run().changes),
    };
    await assert.rejects(writer.apply({ ...selected }, plan), /verification or recovery/u);
    cases.push("writer refuses copied response authority");
    const beforeWrite = readProductionActivationSnapshot(user);
    const snapshotUserTables = (): Record<string, unknown[]> => {
      const names = user.prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).pluck().all() as string[];
      return Object.fromEntries(names.map((name) => [name, user.prepare(
        `SELECT * FROM "${name.replace(/"/gu, '""')}" ORDER BY rowid`,
      ).all()]));
    };
    const beforeRegistryBatches = snapshotUserTables();
    const existingPrinting = selected.connection.sqlite.prepare(
      "SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings WHERE printing_id=?",
    ).get(printing) as CatalogRegistryRows["printings"][number];
    const existingImage = user.prepare(
      "SELECT printing_id,face_index FROM catalog_image_identities LIMIT 1",
    ).get() as CatalogRegistryRows["images"][number];
    assert(existingImage);
    const validOracles = Array.from({ length: 205 }, () => oracle);
    const validPrintings = Array.from({ length: 205 }, () => existingPrinting);
    const validFinishes = Array.from({ length: 205 }, () => ({ printing_id: printing, finish: "foil" }));
    const validImages = Array.from({ length: 205 }, () => existingImage);
    const batchedRegistry: CatalogRegistryRows = {
      oracles: validOracles, printings: validPrintings, finishes: validFinishes, images: validImages, sources: [],
    };
    assert.equal(await writer.apply(selected, {
      registry: batchedRegistry,
      apply() { return 123; },
    }), 123);
    assert.deepEqual(snapshotUserTables(), beforeRegistryBatches);
    cases.push("multi-batch registry and trailing keys preserve all existing user rows");
    const badRegistries: CatalogRegistryRows[] = [
      { ...batchedRegistry, oracles: [...validOracles, "90000000-0000-4000-8000-000000000001"] },
      { ...batchedRegistry, printings: [...validPrintings, { ...newRow, oracle_id: "90000000-0000-4000-8000-000000000001" }] },
      { ...batchedRegistry, finishes: [...validFinishes, { printing_id: printing, finish: "unsupported" }] },
      { ...batchedRegistry, images: [...validImages, { ...existingImage, face_index: 999 }] },
    ];
    for (const badRegistry of badRegistries) {
      let callbackCalled = false;
      await assert.rejects(writer.apply(selected, {
        registry: badRegistry,
        apply() {
          callbackCalled = true;
          throw new Error("Invalid registry reached history callback");
        },
      }), /verification or recovery/u);
      assert(!callbackCalled);
      assert.deepEqual(snapshotUserTables(), beforeRegistryBatches);
    }
    cases.push("late invalid Oracle printing finish and image keys reject before mutation");
    await assert.rejects(
      writer.apply(selected, {
        registry,
        apply() {
          throw new Error("authored immutable-history failure");
        },
      }),
      /authored immutable-history failure/u,
    );
    assert.deepEqual(readProductionActivationSnapshot(user), beforeWrite);
    assert(!user.prepare("SELECT 1 FROM catalog_printing_identities WHERE printing_id=?").get(addedPrinting));
    assert.equal(user.prepare("SELECT count(*) FROM catalog_reference_origins").pluck().get(), 0);
    cases.push("failed user history rolls back new registry origins and epochs");
    await assert.rejects(
      writer.apply(selected, {
        registry: { ...registry, images: [{ ...newImage, unexpected: "invalid" }] } as unknown as CatalogRegistryRows,
        apply() {
          throw new Error("Malformed registry reached history");
        },
      }),
      /verification or recovery/u,
    );
    assert.deepEqual(readProductionActivationSnapshot(user), beforeWrite);
    cases.push("strict registry parsing rejects unexpected columns before SQL mutation");
    await assert.rejects(
      writer.apply(selected, {
        registry,
        apply() {
          return Promise.resolve("invalid async history");
        },
      }),
      /verification or recovery/u,
    );
    assert.deepEqual(readProductionActivationSnapshot(user), beforeWrite);
    assert.equal(user.prepare("SELECT count(*) FROM catalog_reference_origins").pluck().get(), 0);
    cases.push("asynchronous history is refused with complete registry and epoch rollback");
    let undefinedFailure = false;
    try {
      await writer.apply(selected, {
        registry,
        apply() {
          throw undefined;
        },
      });
    } catch (error) {
      undefinedFailure = true;
      assert.equal(error, undefined);
    }
    assert(undefinedFailure);
    assert.deepEqual(readProductionActivationSnapshot(user), beforeWrite);
    cases.push("undefined callback failures retain their original outcome and roll back history");
    assert((await writer.apply(selected, plan)) > 0);
    assert.equal(
      user.prepare("SELECT generation_id FROM catalog_reference_origins WHERE family='image'").pluck().get(),
      "current",
    );
    assert.equal(
      user.prepare("SELECT generation_id FROM catalog_reference_origins WHERE family='source'").pluck().get(),
      "current",
    );
    cases.push("new printing image and source origins commit atomically with user history");
    await assert.rejects(
      writer.apply(selected, plan),
      (error) => error instanceof Error && "status" in error && error.status === 409,
    );
    cases.push("writer refuses reviews made before committed user history");
    const withOrigins = await reader.acquire();
    leases.push(withOrigins);
    assert(
      withOrigins.connection.sqlite
        .prepare("SELECT 1 FROM source_snapshots WHERE id=?")
        .get(current.manifest.source.snapshotId),
    );
    assert.equal(validations, 3);
    cases.push("new reference epochs validate immutable candidate artwork and profile-source origins");
    assert.throws(
      () => user.exec("UPDATE catalog_reference_origins SET generation_id='legacy-baseline'"),
      /immutable/u,
    );
    assert.throws(
      () =>
        prepareProductionCompositionActivation(user, {
          ...input,
          referencePins: [
            { family: "image", key: [newImage.printing_id, newImage.face_index], generationId: "legacy-baseline" },
          ],
        }),
      /Cannot rebind/u,
    );
    cases.push("later compositions cannot rebind saved candidate origins");
    const manual = await writer.apply(
      withOrigins,
      prepareManualHoldingUserWrite(withOrigins.connection, {
        sourceNamespace: "production-manual",
        expectedActiveSnapshotId: null,
        change: { type: "add", holding: { printingId: addedPrinting, finish: "nonfoil", quantity: 3 } },
      }),
    );
    assert.equal(manual.lots.find((lot) => lot.lotId === manual.addedLotId)?.quantity, 3);
    assert(user.prepare("SELECT 1 FROM inventory_lots WHERE id=?").get(manual.addedLotId));
    assert.deepEqual(user.pragma("foreign_key_check"), []);
    cases.push("canonical manual holding writes immutable exact-printing collection history");
    const released = await reader.acquire();
    released.release();
    await assert.rejects(writer.apply(released, plan), /verification or recovery/u);
    cases.push("released response authority cannot authorize user history");
    user.exec("UPDATE decks SET deleting=deleting");
    const changed = await reader.acquire();
    changed.release();
    assert.equal(validations, 5);
    cases.push("trusted SQL epoch changes revalidate full current reference closure");
    // A separate reader proves the bounded handoff without changing the earlier
    // full-validation counters or relying on a caller-authored SQL callback.
    let deckValidations = 0;
    const deckReader = await openProductionCompositionReadStore({
      userPath: join(destination, "user.sqlite"), controls: initial.controls, legacy: legacyReceipt,
      onInventoryValidation: () => deckValidations++,
    });
    readers.push(deckReader);
    let deckLease = await deckReader.acquire();
    leases.push(deckLease);
    const unknown = { state: "unknown", reason: "not-provided" };
    const preferences = deckPreferenceSnapshotSchema.parse({
      schemaVersion: 1, budget: unknown, collectionMode: unknown, availability: unknown,
      strategy: unknown, normalizedStrategyTags: unknown, powerIntent: unknown,
      complexity: unknown, proxies: unknown, infiniteCombos: unknown, tutors: unknown, reservedList: unknown,
      protectedCards: [], dislikedCards: [], socialPolicy: neutralSocialPolicy(),
      printingChoices: { gameMedium: "paper", preferredLanguages: unknown, allowedFinishes: unknown, conditions: unknown },
    });
    let deck = deckDocumentSchema.parse({ schemaVersion: 1, deckId: randomUUID(), createdAt: "2026-10-07T00:00:00.000Z", version: {
      versionId: randomUUID(), revision: 1, previousVersionId: null, title: "Guarded handoff",
      createdAt: "2026-10-07T00:00:00.000Z", format: "commander-paper-multiplayer", notes: "", preferences,
      entries: [{ entryId: randomUUID(), board: "mainboard", quantity: 2, name: "Authored new printing",
        identity: { state: "known", oracleId: oracle },
        printing: { state: "printing", printingId: handoffPrinting, finish: { state: "exact", value: "foil" } } }],
    } });
    const failedDeck = { ...deck, version: { ...deck.version, entries: [{ ...deck.version.entries[0]!, quantity: 0 }] } };
    const failedSnapshot = readProductionActivationSnapshot(user);
    await assert.rejects(writer.apply(deckLease, prepareDeckUserWrite(deckLease.connection, failedDeck)), /quantity/u);
    assert.deepEqual(readProductionActivationSnapshot(user), failedSnapshot);
    assert(!user.prepare("SELECT 1 FROM catalog_printing_identities WHERE printing_id=?").get(handoffPrinting));
    const afterFailure = await deckReader.acquire();
    afterFailure.release();
    assert.equal(deckValidations, 1);
    cases.push("core deck failure rolls back new printing finish image origin and does not promote an epoch");
    const deckPlan = prepareDeckUserWrite(deckLease.connection, deck);
    assert(isPreparedDeckUserWrite(deckPlan, deckLease.connection));
    assert(!isPreparedDeckUserWrite({ ...deckPlan }, deckLease.connection));
    assert(!isPreparedDeckUserWrite(deckPlan, withOrigins.connection));
    assert.throws(() => { deckPlan.registry.images.push(newImage); }, TypeError);
    assert.throws(() => { deckPlan.registry.printings[0]!.oracle_id = null; }, TypeError);
    assert.throws(() => { deckPlan.apply = () => deck; }, TypeError);
    await assert.rejects(writer.apply({ ...deckLease }, deckPlan), /verification or recovery/u);
    deck.version.entries[0]!.quantity = 77;
    deck = await writer.apply(deckLease, deckPlan);
    assert.equal(deck.version.entries[0]!.quantity, 2);
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 1);
    assert(user.prepare("SELECT 1 FROM catalog_finish_identities WHERE printing_id=? AND finish='foil'").get(handoffPrinting));
    assert.equal(user.prepare("SELECT generation_id FROM catalog_reference_origins WHERE family='image' AND json_extract(key_json,'$[0]')=?").pluck().get(handoffPrinting), "current");
    cases.push("sealed lease-bound deck plan proves new printing finish image and default artwork without full traversal");
    const fullyChecked = await openProductionCompositionReadStore({
      userPath: join(destination, "user.sqlite"), controls: initial.controls, legacy: legacyReceipt,
    });
    readers.push(fullyChecked);
    const reconcileDeck = async () => {
      const full = await fullyChecked.acquire();
      try {
        assert.deepEqual(getActiveDeck(deckLease.connection, deck.deckId), getActiveDeck(full.connection, deck.deckId));
        assert.deepEqual(deckLease.connection.sqlite.prepare("SELECT * FROM deck_presentations ORDER BY deck_id").all(), full.connection.sqlite.prepare("SELECT * FROM deck_presentations ORDER BY deck_id").all());
        const a = captureCatalogReferenceSnapshot(deckLease.connection.sqlite, productionCompositionInventoryMetadataFor(deckLease.connection.sqlite));
        const b = captureCatalogReferenceSnapshot(full.connection.sqlite, productionCompositionInventoryMetadataFor(full.connection.sqlite));
        try { assert.equal(a.inventorySha256, b.inventorySha256); assert.deepEqual(a.tableCoverage, b.tableCoverage); }
        finally { a.close(); b.close(); }
      } finally { full.release(); }
    };
    await reconcileDeck();
    const previous = structuredClone(deck);
    const revised = deckDocumentSchema.parse({ ...deck, version: { ...deck.version, versionId: randomUUID(), revision: 2,
      previousVersionId: deck.version.versionId, entries: [{ ...deck.version.entries[0], printing: { state: "printing", printingId: removed, finish: { state: "exact", value: "nonfoil" } } }],
    } });
    deck = await writer.apply(deckLease, prepareDeckUserWrite(deckLease.connection, revised, deck.version.versionId));
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 1);
    assert.deepEqual(getDeckVersion(deckLease.connection, previous.deckId, previous.version.versionId), previous);
    await reconcileDeck();
    cases.push("deck revision handoff preserves immutable history and reconciles changed artwork historical printing and full inventory");
    const unknownRevision = deckDocumentSchema.parse({ ...deck, version: { ...deck.version, versionId: randomUUID(), revision: 3,
      previousVersionId: deck.version.versionId, entries: [{ entryId: randomUUID(), board: "mainboard", quantity: 1, name: "Unresolved authored entry",
        identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" }, printing: { state: "unlocked" } }],
    } });
    deck = await writer.apply(deckLease, prepareDeckUserWrite(deckLease.connection, unknownRevision, deck.version.versionId));
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 1);
    assert.equal(deck.version.entries[0]!.identity.state, "unknown");
    assert(!user.prepare("SELECT 1 FROM deck_presentations WHERE deck_id=?").get(deck.deckId));
    await reconcileDeck();
    cases.push("trusted unresolved deck edit preserves nullable dependencies and clears removed exact artwork");
    const cloneRevision = deckDocumentSchema.parse({ ...deck, version: { ...deck.version, versionId: randomUUID(), revision: 4, previousVersionId: deck.version.versionId, entries: [] } });
    const originalPlan = prepareDeckUserWrite(deckLease.connection, cloneRevision, deck.version.versionId);
    deck = await writer.apply(deckLease, { ...originalPlan });
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 2);
    await reconcileDeck();
    cases.push("cloned core plan takes full validation and empty deck removes artwork without losing history");
    const stalePlan = prepareDeckUserWrite(deckLease.connection, deck, deck.version.versionId);
    user.exec("UPDATE decks SET deleting=deleting");
    await assert.rejects(writer.apply(deckLease, stalePlan), (error) => error instanceof Error && "status" in error && error.status === 409);
    const externalChange = await deckReader.acquire();
    externalChange.release();
    assert.equal(deckValidations, 3);
    cases.push("concurrent external writes invalidate prepared deck authority and force complete validation");
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    const beforeDelete = readProductionActivationSnapshot(user);
    await assert.rejects(writer.apply(deckLease, prepareDeckDeleteUserWrite(deckLease.connection, deck.deckId, previous.version.versionId)), /active|changed|version/u);
    assert.deepEqual(readProductionActivationSnapshot(user), beforeDelete);
    const failedDeleteRead = await deckReader.acquire();
    failedDeleteRead.release();
    assert.equal(deckValidations, 3);
    cases.push("core delete stale-head failure preserves history and cannot promote an epoch");
    const deletePlan = prepareDeckDeleteUserWrite(deckLease.connection, deck.deckId, deck.version.versionId);
    assert(isPreparedDeckUserWrite(deletePlan, deckLease.connection));
    assert.throws(() => { deletePlan.apply = () => true; }, TypeError);
    assert.throws(() => { deletePlan.registry.oracles.push(oracle); }, TypeError);
    assert.equal(await writer.apply(deckLease, deletePlan), true);
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 3);
    assert.equal(getActiveDeck(deckLease.connection, deck.deckId), undefined);
    await reconcileDeck();
    cases.push("sealed removal-only deck deletion reuses predecessor artwork and reconciles full independent inventory");
    deck = deckDocumentSchema.parse({ ...previous, deckId: randomUUID(), version: {
      ...previous.version, versionId: randomUUID(), revision: 1, previousVersionId: null,
      entries: [previous.version.entries[0]!, { ...revised.version.entries[0]!, entryId: randomUUID() }],
    } });
    deck = await writer.apply(deckLease, prepareDeckUserWrite(deckLease.connection, deck));
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    const beforePresentation = structuredClone(deck);
    const imageFace = deckLease.connection.sqlite.prepare("SELECT face_index FROM printing_images WHERE printing_id=? AND normal_uri_state='known' AND normal_uri IS NOT NULL ORDER BY face_index DESC LIMIT 1").pluck().get(removed) as number;
    assert.equal(typeof imageFace, "number");
    const presentation = { deckId: deck.deckId, expectedActiveVersionId: deck.version.versionId,
      title: "Presentation handoff", artwork: { printingId: removed as never, faceIndex: imageFace },
      versionId: randomUUID() as never, versionCreatedAt: "2026-10-08T00:00:00.000Z" };
    const mutablePresentation = structuredClone(presentation);
    const presentationPlan = prepareDeckPresentationUserWrite(deckLease.connection, mutablePresentation);
    mutablePresentation.title = "Caller mutation must not save";
    mutablePresentation.artwork.faceIndex = 999;
    assert(isPreparedDeckUserWrite(presentationPlan, deckLease.connection));
    assert(!isPreparedDeckUserWrite({ ...presentationPlan }, deckLease.connection));
    assert(!isPreparedDeckUserWrite(presentationPlan, withOrigins.connection));
    assert.throws(() => { presentationPlan.registry.images.push(newImage); }, TypeError);
    assert.throws(() => { presentationPlan.registry.images[0]!.face_index = 999; }, TypeError);
    assert.throws(() => { presentationPlan.apply = () => ({ document: deck, artwork: null }); }, TypeError);
    const renamed = await writer.apply(deckLease, presentationPlan);
    deck = renamed.document;
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 3, "Presentation save must reuse verified dependencies instead of traversing all references");
    assert.equal(deck.version.title, presentation.title);
    assert.deepEqual(deck.version.entries, beforePresentation.version.entries);
    assert.deepEqual(getDeckVersion(deckLease.connection, deck.deckId, beforePresentation.version.versionId), beforePresentation);
    assert.deepEqual(renamed.artwork, presentation.artwork);
    await reconcileDeck();
    cases.push("presentation rename preserves entries history and exact historical face without full reference traversal");
    const clear = { ...presentation, expectedActiveVersionId: deck.version.versionId, artwork: null };
    const cleared = await writer.apply(deckLease, prepareDeckPresentationUserWrite(deckLease.connection, clear));
    assert.equal(cleared.document.version.versionId, deck.version.versionId);
    assert.equal(cleared.artwork, null);
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 3);
    await reconcileDeck();
    const restoredPresentation = await writer.apply(deckLease, prepareDeckPresentationUserWrite(deckLease.connection, { ...clear, artwork: presentation.artwork }));
    assert.equal(restoredPresentation.document.version.versionId, deck.version.versionId);
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 3);
    await reconcileDeck();
    cases.push("artwork-only clearing and restoration keep the version and independently reconcile retained face origins");
    const failedPresentationSnapshot = readProductionActivationSnapshot(user);
    const failedPresentationDocument = getActiveDeck(deckLease.connection, deck.deckId);
    assert.throws(() => prepareDeckPresentationUserWrite(deckLease.connection, { ...clear, artwork: { printingId: removed as never, faceIndex: 999 } }), /Artwork face/u);
    await assert.rejects(writer.apply(deckLease, prepareDeckPresentationUserWrite(deckLease.connection, { ...clear, title: " " })), /blank/u);
    const addedFace = deckLease.connection.sqlite.prepare("SELECT face_index FROM printing_images WHERE printing_id=? AND normal_uri_state='known' AND normal_uri IS NOT NULL ORDER BY face_index DESC LIMIT 1").pluck().get(addedPrinting) as number;
    await assert.rejects(writer.apply(deckLease, prepareDeckPresentationUserWrite(deckLease.connection, { ...clear, title: "Invalid membership", artwork: { printingId: addedPrinting as never, faceIndex: addedFace } })), /not present/u);
    await assert.rejects(writer.apply(deckLease, prepareDeckPresentationUserWrite(deckLease.connection, { ...presentation, title: "Stale rename" })), /changed after/u);
    const failurePlan = prepareDeckPresentationUserWrite(deckLease.connection, { ...clear, title: "Injected rename", versionId: randomUUID() as never });
    await assert.rejects(writer.apply(deckLease, { ...failurePlan, apply(connection) { failurePlan.apply(connection); throw new Error("Injected presentation failure"); } }), /Injected presentation failure/u);
    assert.deepEqual(readProductionActivationSnapshot(user), failedPresentationSnapshot);
    assert.deepEqual(getActiveDeck(deckLease.connection, deck.deckId), failedPresentationDocument);
    const unchangedPresentation = await deckReader.acquire();
    unchangedPresentation.release();
    assert.equal(deckValidations, 3);
    await reconcileDeck();
    cases.push("invalid artwork stale head and injected presentation failure roll back and never promote verification");
    const clonePresentation = prepareDeckPresentationUserWrite(deckLease.connection, { ...clear, title: "Cloned presentation", versionId: randomUUID() as never });
    deck = (await writer.apply(deckLease, { ...clonePresentation })).document;
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 4);
    await reconcileDeck();
    cases.push("cloned presentation plan retains full reference validation rather than acquiring core authority");
    await writer.apply(deckLease, prepareDeckDeleteUserWrite(deckLease.connection, deck.deckId, deck.version.versionId));
    deckLease = await deckReader.acquire();
    leases.push(deckLease);
    assert.equal(deckValidations, 4);
    await reconcileDeck();
    {
      // A copied current candidate keeps the removed printing's parent row but
      // drops its image records, so the cover face is only in the legacy.
      const coverCurrent = await candidate(
        "binder-history-current",
        records.map((row) =>
          row.id === printing || row.id === removed
            ? { ...row, image_uris: undefined, card_faces: undefined }
            : row,
        ),
      );
      const historyUser = join(destination, "binder-history-user.sqlite");
      await user.backup(historyUser);
      const setup = new Database(historyUser);
      let binderControls: typeof initial.controls;
      try {
        setup.transaction(() => installNamedCollectionRetirementSchema(setup))();
        binderControls = { ...initial.controls, schemaSha256: catalogSchemaSha256(setup) };
      } finally {
        setup.close();
      }
      {
        const activationDb = new Database(historyUser);
        try {
          validateCatalogReferenceControl(
            activationDb,
            binderControls,
            productionCompositionExtensionFor(activationDb),
          );
          const coverInput = {
            components: [coverCurrent, current, legacy],
            currentGenerationId: "binder-history-current",
            historicalFallbackOrder: ["current", "legacy-baseline"],
          };
          completeProductionCompositionSmoke(
            activationDb,
            switchProductionActivation(
              activationDb,
              prepareProductionCompositionActivation(activationDb, coverInput),
            ),
            coverInput,
          );
        } finally {
          activationDb.close();
        }
      }
      const binderReader = await openProductionCompositionReadStore({
        userPath: historyUser,
        controls: binderControls,
        legacy: legacyReceipt,
      });
      const binderWriter = openProductionCompositionWriteStore({
        userPath: historyUser,
        controls: binderControls,
        legacy: legacyReceipt,
      });
      try {
        const coverImage = formatBinderCoverImage({
          printingId: removed as never,
          faceIndex: imageFace,
          size: "normal",
        });
        const lease = await binderReader.acquire();
        try {
          await binderWriter.apply(
            lease,
            prepareEmptyNamedCollectionUserWrite(lease.connection, {
              displayName: "History-only binder cover",
              coverImage,
            }),
          );
        } finally {
          lease.release();
        }
        const after = await binderReader.acquire();
        try {
          const reference = getPrintingImageReference(after.connection, removed as never, imageFace, "normal");
          assert.equal(
            reference.state,
            "known",
            "History-only binder cover is not readable immediately after its production write",
          );
        } finally {
          after.release();
        }
      } finally {
        binderWriter.close();
        binderReader.close();
      }
      cases.push("binder cover written through the production path resolves retained history without restart");
    }
    {
      const sourceNamespace = "handoff-collection";
      const csv = `quantity,scryfall_id,finish,language\n2,${collectionPrinting},foil,ja\n`;
      const replacement = `quantity,scryfall_id,finish,language\n3,${collectionPrinting},foil,ja\n4,${collectionPrinting},foil,ja\n`;
      const artworkBefore = user.prepare("SELECT * FROM deck_presentations ORDER BY deck_id").all();
      let collectionValidations = 0;
      const collectionReader = await openProductionCompositionReadStore({
        userPath: join(destination, "user.sqlite"), controls: initial.controls, legacy: legacyReceipt,
        onInventoryValidation: () => collectionValidations++,
      });
      readers.push(collectionReader);
      let collectionLease = await collectionReader.acquire();
      leases.push(collectionLease);
      const reacquire = async () => {
        collectionLease = await collectionReader.acquire();
        leases.push(collectionLease);
      };
      const options: ApplyCollectionImportOptions = {
        sourceNamespace, format: "generic-collection-csv", expectedActiveSnapshotId: null,
        appliedAt: "2026-10-09T00:00:00.000Z", corrections: [],
      };
      const lots = (id: string) => user.prepare(`SELECT l.* FROM inventory_lots l
        JOIN collection_snapshot_lots s ON s.inventory_lot_id=l.id WHERE s.snapshot_id=? ORDER BY l.import_row_ordinal`)
        .all(id) as Array<{ id: string; printing_id: string; finish: string; language: string; quantity: number; import_row_ordinal: number }>;
      const history = (id: string) => ({
        snapshot: user.prepare("SELECT * FROM collection_snapshots WHERE id=?").get(id),
        lots: lots(id),
        rows: user.prepare(`SELECT r.* FROM import_rows r JOIN collection_snapshots s ON s.import_batch_id=r.batch_id
          WHERE s.id=? ORDER BY r.row_ordinal`).all(id),
      });
      assert.equal(collectionValidations, 1);
      const preparedImport = prepareCollectionImportForCatalogWrite(collectionLease.connection, csv, options);
      const preparedRow = preparedImport.preview.rows[0]!;
      for (const value of [preparedImport, preparedImport.preview, preparedImport.preview.rows,
        preparedRow, preparedRow.raw, preparedRow.value, preparedRow.resolution, preparedRow.issues]) {
        assert(Object.isFrozen(value));
      }
      assert.throws(() => { preparedRow.raw.quantity = "999"; }, TypeError);
      assert.throws(() => { preparedRow.value!.quantity = 999; }, TypeError);
      assert.throws(() => { preparedRow.resolution!.state = "invalid"; }, TypeError);
      assert.throws(() => { preparedRow.issues.push({ severity: "warning", code: "explicit-printing-correction", message: "forged" }); }, TypeError);
      assert.throws(() => preparedImport.apply(collectionLease.connection), /exact catalog user-write context/u);
      const unguarded = openDatabase(join(destination, "user.sqlite"));
      try { assert.throws(() => prepareCollectionImportForCatalogWrite(unguarded, csv, options), /readonly catalog lease/u); }
      finally { unguarded.close(); }
      cases.push("prepared collection resolution is deeply immutable and refuses unguarded use and preparation");
      assert(!user.prepare("SELECT 1 FROM catalog_printing_identities WHERE printing_id=?").get(collectionPrinting));
      const beforeFailure = snapshotUserTables();
      await assert.rejects(writer.apply(collectionLease,
        prepareCollectionUserWrite(collectionLease.connection, csv, { ...options, sourceNamespace: "" })), /namespace/u);
      assert.deepEqual(snapshotUserTables(), beforeFailure);
      await reacquire();
      assert.equal(collectionValidations, 1);
      cases.push("collection failure rolls back new printing finish import rows and epoch without promoting evidence");

      const importPlan = prepareCollectionUserWrite(collectionLease.connection, csv, options);
      assert.equal(importPlan.contentSha256, preparedImport.preview.contentSha256);
      assert(isPreparedCollectionUserWrite(importPlan, collectionLease.connection));
      assert(!isPreparedCollectionUserWrite({ ...importPlan }, collectionLease.connection));
      assert(!isPreparedCollectionUserWrite(importPlan, deckLease.connection));
      assert.throws(() => { importPlan.registry.printings.push(importPlan.registry.printings[0]!); }, TypeError);
      assert.throws(() => { importPlan.registry.finishes[0]!.finish = "unsupported"; }, TypeError);
      assert.throws(() => { importPlan.registry.printings[0]!.oracle_id = null; }, TypeError);
      assert.throws(() => { importPlan.apply = () => { throw new Error("Replaced callback"); }; }, TypeError);
      options.sourceNamespace = "caller-mutated";
      options.appliedAt = "invalid";
      options.corrections!.push({ rowNumber: 2, printingId: removed });
      const imported = await writer.apply(collectionLease, importPlan);
      await reacquire();
      assert.equal(collectionValidations, 1);
      assert.equal(imported.state, "applied");
      assert.equal(imported.rows, 1);
      assert.equal(imported.quantity, 2);
      assert.equal(imported.sourceNamespace, sourceNamespace);
      assert.equal(user.prepare("SELECT created_at FROM collection_snapshots WHERE id=?").pluck().get(imported.snapshotId), "2026-10-09T00:00:00.000Z");
      assert.deepEqual(lots(imported.snapshotId).map(row => [row.printing_id,row.finish,row.language,row.quantity,row.import_row_ordinal]), [[collectionPrinting,"foil","ja",2,1]]);
      assert(user.prepare("SELECT 1 FROM catalog_finish_identities WHERE printing_id=? AND finish='foil'").get(collectionPrinting));
      assert.deepEqual(JSON.parse(user.prepare("SELECT raw_values_json FROM import_rows WHERE batch_id=? AND row_ordinal=1").pluck().get(imported.importBatchId) as string), imported.preview.rows[0]!.raw);
      const oldHistory = history(imported.snapshotId);
      cases.push("sealed originating collection plan freezes dependencies callback and options while proving new printing finish");

      const replacementOptions: ApplyCollectionImportOptions = {
        sourceNamespace, format: "generic-collection-csv", expectedActiveSnapshotId: imported.snapshotId,
      };
      const replaced = await writer.apply(collectionLease,
        prepareCollectionUserWrite(collectionLease.connection, replacement, replacementOptions));
      await reacquire();
      assert.equal(collectionValidations, 1);
      assert.equal(replaced.rows, 2);
      assert.equal(replaced.quantity, 7);
      assert.notEqual(replaced.snapshotId, imported.snapshotId);
      assert.deepEqual(lots(replaced.snapshotId).map(row => [row.printing_id,row.finish,row.language,row.quantity,row.import_row_ordinal]).sort(), [[collectionPrinting,"foil","ja",3,1],[collectionPrinting,"foil","ja",2,1],[collectionPrinting,"foil","ja",4,2]].sort());
      assert.equal(new Set(lots(replaced.snapshotId).map(row => row.id)).size, 3);
      assert.deepEqual(history(imported.snapshotId), oldHistory);
      assert.deepEqual(user.prepare("SELECT * FROM deck_presentations ORDER BY deck_id").all(), artworkBefore);
      cases.push("collection import adds to existing lots while preserving immutable raw history separate physical lots and existing deck artwork");

      const currentOptions = { ...replacementOptions, expectedActiveSnapshotId: replaced.snapshotId };
      const beforeReapply = snapshotUserTables();
      const reapplied = await writer.apply(collectionLease,
        prepareCollectionUserWrite(collectionLease.connection, replacement, currentOptions));
      await reacquire();
      assert.equal(reapplied.state, "applied");
      assert.equal(reapplied.quantity, 7);
      assert.notEqual(reapplied.snapshotId, replaced.snapshotId);
      assert.deepEqual(lots(reapplied.snapshotId).map(row => row.quantity).sort(), [2,3,3,4,4]);
      assert.notDeepEqual(snapshotUserTables(), beforeReapply);
      assert.equal(collectionValidations, 1);
      currentOptions.expectedActiveSnapshotId = reapplied.snapshotId;
      cases.push("identical sealed collection import adds fresh lots instead of reporting a no-op");

      // Reconcile while the originating reader still holds promoted evidence,
      // before a cloned plan could force it through the full path itself.
      let independentValidations = 0;
      const independent = await openProductionCompositionReadStore({
        userPath: join(destination, "user.sqlite"), controls: initial.controls, legacy: legacyReceipt,
        onInventoryValidation: () => independentValidations++,
      });
      readers.push(independent);
      const full = await independent.acquire();
      try {
        assert.equal(independentValidations, 1);
        assert.equal(collectionValidations, 1);
        const a = captureCatalogReferenceSnapshot(collectionLease.connection.sqlite, productionCompositionInventoryMetadataFor(collectionLease.connection.sqlite));
        const b = captureCatalogReferenceSnapshot(full.connection.sqlite, productionCompositionInventoryMetadataFor(full.connection.sqlite));
        try { assert.equal(a.inventorySha256, b.inventorySha256); assert.deepEqual(a.tableCoverage, b.tableCoverage); }
        finally { a.close(); b.close(); }
        for (const table of ["import_rows","inventory_lots","collection_snapshots","collection_snapshot_lots","collection_source_heads","deck_presentations"]) {
          assert.deepEqual(collectionLease.connection.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), full.connection.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
        }
      } finally { full.release(); }
      cases.push("independent full validation reconciles promoted collection references raw rows history and artwork");

      const clonedPlan = { ...prepareCollectionUserWrite(collectionLease.connection,
        `quantity,scryfall_id,finish,language\n8,${collectionPrinting},foil,ja\n`, currentOptions) };
      assert(!isPreparedCollectionUserWrite(clonedPlan, collectionLease.connection));
      const cloned = await writer.apply(collectionLease, clonedPlan);
      await reacquire();
      assert.equal(cloned.quantity, 8);
      assert.equal(collectionValidations, 2);
      cases.push("copied collection plans perform ordinary writes but force complete reference validation");

      const beforeStale = snapshotUserTables();
      const stalePlan = prepareCollectionUserWrite(collectionLease.connection, replacement,
        { ...currentOptions, expectedActiveSnapshotId: randomUUID() });
      await assert.rejects(writer.apply(collectionLease, stalePlan), /changed|stale|snapshot/u);
      await assert.rejects(writer.apply({ ...collectionLease }, stalePlan), /verification or recovery/u);
      const released = await collectionReader.acquire();
      released.release();
      await assert.rejects(writer.apply(released, stalePlan), /verification or recovery/u);
      assert.deepEqual(snapshotUserTables(), beforeStale);
      await reacquire();
      assert.equal(collectionValidations, 2);
      cases.push("stale collection source head and copied or released authority cannot write or promote evidence");

      const externalPlan = prepareCollectionUserWrite(collectionLease.connection, replacement,
        { ...currentOptions, expectedActiveSnapshotId: cloned.snapshotId });
      user.exec("UPDATE decks SET deleting=deleting");
      const afterExternalWrite = snapshotUserTables();
      await assert.rejects(writer.apply(collectionLease, externalPlan), error => error instanceof Error && "status" in error && error.status === 409);
      assert.deepEqual(snapshotUserTables(), afterExternalWrite);
      await reacquire();
      assert.equal(collectionValidations, 3);
      assert.deepEqual(history(imported.snapshotId), oldHistory);
      assert.deepEqual(user.prepare("SELECT * FROM deck_presentations ORDER BY deck_id").all(), artworkBefore);
      cases.push("external epoch changes reject stale collection proof and require complete validation without altering imports");

      const wrongCatalog = await collectionReader.acquire();
      leases.push(wrongCatalog);
      assert.notEqual(wrongCatalog.connection, collectionLease.connection);
      const bound = prepareCollectionImportForCatalogWrite(collectionLease.connection, csv,
        { sourceNamespace: "prepared-context-refusal", expectedActiveSnapshotId: null });
      const beforeContextFailure = snapshotUserTables();
      await assert.rejects(writer.apply(collectionLease, {
        registry: importPlan.registry,
        apply: mutable => runCatalogUserWrite(mutable, wrongCatalog.connection, () => bound.apply(mutable)),
      }), /exact catalog user-write context/u);
      assert.deepEqual(snapshotUserTables(), beforeContextFailure);
      cases.push("prepared collection refuses a different catalog context inside the controlled transaction without writes");

      const callbackCsv = `quantity,scryfall_id,finish,language\n9,${collectionPrinting},foil,ja\n`;
      const callbackPlan = prepareCollectionUserWrite(collectionLease.connection, callbackCsv,
        { ...currentOptions, expectedActiveSnapshotId: cloned.snapshotId });
      let catalogCalls = 0;
      const catalogSqlite = collectionLease.connection.sqlite;
      const originalPrepare = catalogSqlite.prepare;
      const callbackReceipt = await writer.apply(collectionLease, {
        ...callbackPlan,
        apply: mutable => {
          catalogSqlite.prepare = function (this: typeof catalogSqlite, ...args: Parameters<typeof originalPrepare>) {
            catalogCalls++;
            return originalPrepare.apply(this, args);
          } as typeof originalPrepare;
          try { return callbackPlan.apply(mutable); }
          finally { catalogSqlite.prepare = originalPrepare; }
        },
      });
      assert.equal(callbackReceipt.state, "applied");
      assert.equal(callbackReceipt.quantity, 9);
      assert.equal(catalogCalls, 0, "Persistence callback must reuse resolved data without querying the catalog");
      await reacquire();
      cases.push("collection persistence callback makes zero catalog queries while preserving separate rows and copies");

      const correctedCsv = csv.replace(collectionPrinting, removed);
      const correctedOptions: ApplyCollectionImportOptions = {
        sourceNamespace: "prepared-correction", expectedActiveSnapshotId: null,
        corrections: [{ rowNumber: 2, printingId: collectionPrinting }],
      };
      const beforeWarnings = snapshotUserTables();
      await assert.rejects(writer.apply(collectionLease,
        prepareCollectionUserWrite(collectionLease.connection, correctedCsv, correctedOptions)), /warning/u);
      assert.deepEqual(snapshotUserTables(), beforeWarnings);
      const correctedPlan = prepareCollectionUserWrite(collectionLease.connection, correctedCsv,
        { ...correctedOptions, acknowledgeWarnings: true });
      const corrected = await writer.apply(collectionLease, correctedPlan);
      assert.notEqual(corrected.sourceContentSha256, corrected.contentSha256);
      assert.equal(corrected.contentSha256, correctedPlan.contentSha256);
      const correctedRaw = JSON.parse(user.prepare("SELECT raw_values_json FROM import_rows WHERE batch_id=?").pluck().get(corrected.importBatchId) as string);
      assert.equal(correctedRaw.scryfall_id, removed);
      assert.deepEqual(lots(corrected.snapshotId).map(row => [row.printing_id,row.finish,row.language,row.quantity]), [[collectionPrinting,"foil","ja",2]]);
      assert.deepEqual(history(imported.snapshotId), oldHistory);
      cases.push("prepared corrections require warning acknowledgement and preserve source hash raw ID and physical Japanese lot");
    }
    const countSets = () => user.prepare("SELECT count(*) FROM catalog_dependency_sets").pluck().get();
    const before = countSets();
    assert.throws(() => prepareProductionCompositionActivation(user, baselineInput), /omit a retained/u);
    assert.equal(countSets(), before);
    cases.push("omitted retained components roll back preparation");
    const forged = { ...input, components: [{ ...current, lease: { ...current.lease } }, legacy] };
    assert.throws(() => prepareProductionCompositionActivation(user, forged), /issued|proof|lease/u);
    cases.push("caller-forged proof cannot register or prepare");
    const other = await candidate(
      "next",
      records.map((row) => ({ ...row, name: `Next ${String(row.name)}` })),
    );
    const nextInput = {
      components: [other, current, legacy],
      currentGenerationId: "next",
      historicalFallbackOrder: ["current", "legacy-baseline"],
    };
    const second = prepareProductionCompositionActivation(user, nextInput);
    const nextPending = switchProductionActivation(user, second);
    const backupAuthority = { controls: initial.controls, legacy: legacyReceipt };
    const userHistory = (db: Database.Database) => ({
      lots: db.prepare("SELECT * FROM inventory_lots ORDER BY rowid").all(),
      decks: db.prepare("SELECT * FROM deck_versions ORDER BY rowid").all(),
    });
    const historyBeforeRecovery = userHistory(user);
    const pendingBackup = await createProductionCompositionBackup({
      ...backupAuthority,
      userPath: join(destination, "user.sqlite"),
      destinationDirectory: join(root, "pending-recovery-backup"),
    });
    assert.equal(pendingBackup.user.snapshot.head.state, "pending-smoke");
    // Isolated restored copies exercise the startup recovery against authored damage.
    async function recoveryCopy(name: string) {
      return restoreProductionCompositionBackup({
        ...backupAuthority,
        backupDirectory: join(root, "pending-recovery-backup"),
        destinationDirectory: join(root, name),
      });
    }
    function damagePending(damage: "none" | "no-previous" | "damaged-previous" | "damaged-store", path: string) {
      const copy = new Database(path, { fileMustExist: true });
      try {
        const head = readProductionActivationSnapshot(copy).head;
        const replace = (table: string, mutate: () => void) => {
          const saved = copy
            .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? AND sql IS NOT NULL")
            .all(table) as { name: string; sql: string }[];
          copy.transaction(() => {
            for (const trigger of saved) copy.exec(`DROP TRIGGER "${trigger.name}"`);
            mutate();
            for (const trigger of saved) copy.exec(trigger.sql);
          })();
        };
        if (damage === "no-previous")
          replace("catalog_activation_control", () =>
            copy.prepare("UPDATE catalog_activation_control SET previous_set_id=NULL WHERE id=1").run(),
          );
        if (damage === "damaged-previous")
          replace("catalog_set_compositions", () =>
            copy.prepare("UPDATE catalog_set_compositions SET composition_json='{}' WHERE set_id=?").run(
              head.previousSetId!,
            ),
          );
        if (damage === "damaged-store") {
          // Structurally valid user references that no registered catalog can resolve.
          const missing = "90000000-0000-4000-8000-000000000777";
          replace("catalog_oracle_identities", () =>
            copy.prepare("INSERT INTO catalog_oracle_identities VALUES(?)").run(missing),
          );
          replace("catalog_printing_identities", () =>
            copy
              .prepare(
                "INSERT INTO catalog_printing_identities(printing_id,oracle_id,oracle_id_state) VALUES(?,?,'known')",
              )
              .run(`${missing}-print`, missing),
          );
        }
        const mapping = copy
          .prepare("SELECT rowid,evidence_json FROM catalog_dependency_mappings WHERE set_id=? ORDER BY rowid LIMIT 1")
          .get(head.activeSetId!) as { rowid: number; evidence_json: string } | undefined;
        assert(mapping, "Pending set has no saved mapping evidence");
        replace("catalog_dependency_mappings", () =>
          copy
            .prepare("UPDATE catalog_dependency_mappings SET evidence_json=? WHERE rowid=?")
            .run(
              JSON.stringify({ ...(JSON.parse(mapping.evidence_json) as object), generationId: "authored-recovery-corruption" }),
              mapping.rowid,
            ),
        );
      } finally {
        copy.close();
      }
    }
    function recoveryHandle(restored: Awaited<ReturnType<typeof restoreProductionCompositionBackup>>) {
      return { userPath: restored.userPath, controls: restored.controls, legacy: restored.receipt };
    }
    function expectBlocked(path: string, jobId: string | null) {
      const copy = new Database(path, { fileMustExist: true, readonly: true });
      try {
        const snapshot = readProductionActivationSnapshot(copy);
        assert.equal(snapshot.head.state, "blocked");
        assert.equal(snapshot.reference.gateState, "blocked");
        assert.equal(
          copy.prepare("SELECT state FROM catalog_activation_jobs WHERE job_id=?").pluck().get(jobId),
          "blocked",
          "Failed startup smoke must stay blocked in the activation journal",
        );
      } finally {
        copy.close();
      }
    }
    const previousRestore = await recoveryCopy("pending-recovery-previous");
    damagePending("none", previousRestore.userPath);
    await recoverProductionComposition(recoveryHandle(previousRestore));
    const previousRecovered = new Database(previousRestore.userPath, { fileMustExist: true, readonly: true });
    try {
      const snapshot = readProductionActivationSnapshot(previousRecovered);
      assert.equal(snapshot.head.state, "healthy");
      assert.equal(snapshot.reference.gateState, "healthy");
      assert.equal(
        readProductionComposition(previousRecovered, snapshot.head.activeSetId!).currentGenerationId,
        "current",
        "Recovery must launch the previous card list",
      );
      assert.equal(snapshot.head.previousSetId, nextPending.head.activeSetId);
      assert.deepEqual(userHistory(previousRecovered), historyBeforeRecovery, "Recovery must preserve user history");
      assert.match(
        previousRecovered.prepare("SELECT diagnostic FROM catalog_activation_jobs WHERE job_id=?").pluck().get(
          snapshot.head.jobId,
        ) as string,
        /previous card list/u,
        "Recovery must record why the previous card list was launched",
      );
    } finally {
      previousRecovered.close();
    }
    cases.push("failed startup smoke launches the verified previous card list with user history intact");
    const noPreviousRestore = await recoveryCopy("pending-recovery-no-previous");
    damagePending("no-previous", noPreviousRestore.userPath);
    await assert.rejects(
      recoverProductionComposition(recoveryHandle(noPreviousRestore)),
      /Registered dependency evidence changed/u,
    );
    expectBlocked(noPreviousRestore.userPath, pendingBackup.user.snapshot.head.jobId);
    cases.push("failed startup smoke without a previous set keeps the existing blocked message");
    const damagedPreviousRestore = await recoveryCopy("pending-recovery-damaged-previous");
    damagePending("damaged-previous", damagedPreviousRestore.userPath);
    await assert.rejects(
      recoverProductionComposition(recoveryHandle(damagedPreviousRestore)),
      /Registered dependency evidence changed/u,
    );
    expectBlocked(damagedPreviousRestore.userPath, pendingBackup.user.snapshot.head.jobId);
    cases.push("failed startup smoke with damaged previous evidence stays blocked");
    const damagedStoreRestore = await recoveryCopy("pending-recovery-damaged-store");
    damagePending("damaged-store", damagedStoreRestore.userPath);
    await assert.rejects(
      recoverProductionComposition(recoveryHandle(damagedStoreRestore)),
      /Current user inventory differs from activation preparation/u,
    );
    expectBlocked(damagedStoreRestore.userPath, pendingBackup.user.snapshot.head.jobId);
    cases.push("failed startup smoke on a damaged user store stays blocked");
    // A corrupt pending component is renamed into the store's own quarantine and the previous list launches.
    const componentPath = (path: string, generationId: string) =>
      join(dirname(path), "components", generationId, "catalog.sqlite");
    const setAsideMessage = "mtg-tool-component-set-aside-v1";
    async function damageComponent(path: string, generationId: string, mode: "corrupt" | "absent") {
      const file = componentPath(path, generationId);
      unsealOwnedWindowsFile(file);
      if (mode === "absent") await rm(file);
      else await writeFile(file, "authored corrupt card data\n");
    }
    function readSetAsideRecord(path: string, jobId: string | null) {
      if (!jobId) return undefined;
      const db = new Database(path, { fileMustExist: true, readonly: true });
      try {
        const diagnostic = db
          .prepare("SELECT diagnostic FROM catalog_activation_jobs WHERE job_id=?")
          .pluck()
          .get(jobId) as string | null;
        return diagnostic && diagnostic.includes(setAsideMessage) ? JSON.parse(diagnostic) : undefined;
      } finally {
        db.close();
      }
    }
    const setAsideRestore = await recoveryCopy("pending-set-aside");
    const corruptedComponent = componentPath(setAsideRestore.userPath, "next");
    await damageComponent(setAsideRestore.userPath, "next", "corrupt");
    const corruptedInfo = await lstat(corruptedComponent, { bigint: true });
    await recoverProductionComposition(recoveryHandle(setAsideRestore));
    const setAsideReopened = new Database(setAsideRestore.userPath, { fileMustExist: true });
    let setAsideRecord: {
      format: string;
      failedSetId: string;
      failedJobId: string;
      generationId: string;
      receiptSha256: string;
      quarantinePath: string;
      observedState: string;
      observedSizeBytes: string | null;
      observedMtimeNs: string | null;
    };
    try {
      const snapshot = readProductionActivationSnapshot(setAsideReopened);
      assert.equal(snapshot.head.state, "healthy");
      assert.equal(
        readProductionComposition(setAsideReopened, snapshot.head.activeSetId!).currentGenerationId,
        "current",
        "Set-aside recovery must launch the previous card list",
      );
      setAsideRecord = JSON.parse(
        setAsideReopened
          .prepare("SELECT diagnostic FROM catalog_activation_jobs WHERE job_id=?")
          .pluck()
          .get(pendingBackup.user.snapshot.head.jobId) as string,
      );
      assert.equal(setAsideRecord.format, setAsideMessage);
      assert.equal(setAsideRecord.failedSetId, nextPending.head.activeSetId);
      assert.equal(setAsideRecord.failedJobId, pendingBackup.user.snapshot.head.jobId);
      assert.equal(setAsideRecord.generationId, "next");
      assert.equal(setAsideRecord.receiptSha256, pendingBackup.user.registrations.find(row => row.generation_id === "next")!.receipt_sha256);
      assert.equal(setAsideRecord.quarantinePath, "set-aside/next");
      assert.equal(setAsideRecord.observedState, "present");
      assert.equal(setAsideRecord.observedSizeBytes, String(corruptedInfo.size));
      assert.equal(setAsideRecord.observedMtimeNs, String(corruptedInfo.mtimeNs));
      assert.deepEqual(userHistory(setAsideReopened), historyBeforeRecovery, "Set-aside recovery must preserve user history");
      assert.equal((await lstat(join(dirname(setAsideRestore.userPath), "set-aside", "next", "catalog.sqlite"), { bigint: true })).size, corruptedInfo.size);
      assert.equal(await lstat(join(dirname(setAsideRestore.userPath), "components", "next")).then(() => true, () => false), false);
    } finally {
      setAsideReopened.close();
    }
    const guardedSetAside = new Database(setAsideRestore.userPath, { fileMustExist: true });
    try {
      validateCatalogReferenceControl(guardedSetAside, setAsideRestore.controls, productionCompositionExtensionFor(guardedSetAside));
      assert.throws(() => guardedSetAside.prepare("DELETE FROM catalog_activation_jobs WHERE job_id=?").run(pendingBackup.user.snapshot.head.jobId), /cannot be removed|Invalid/u);
      assert.throws(() => guardedSetAside.prepare("UPDATE catalog_activation_jobs SET diagnostic='forged' WHERE job_id=?").run(pendingBackup.user.snapshot.head.jobId), /Invalid production activation job transition/u);
      assert.throws(() => guardedSetAside.prepare("UPDATE catalog_store_components SET receipt_sha256=? WHERE generation_id='next'").run("0".repeat(64)), /immutable/u);
    } finally {
      guardedSetAside.close();
    }
    cases.push("corrupt pending component is set aside, blocked and journaled while the previous list launches");
    const absentRestore = await recoveryCopy("pending-set-aside-absent");
    await damageComponent(absentRestore.userPath, "next", "absent");
    await recoverProductionComposition(recoveryHandle(absentRestore));
    const absentRecord = readSetAsideRecord(absentRestore.userPath, pendingBackup.user.snapshot.head.jobId);
    assert(absentRecord, "An absent pending component must still be journaled");
    assert.equal(absentRecord.observedState, "absent");
    assert.equal(absentRecord.observedSizeBytes, null);
    assert.equal(absentRecord.observedMtimeNs, null);
    const absentReopened = new Database(absentRestore.userPath, { fileMustExist: true, readonly: true });
    try {
      assert.equal(readProductionActivationSnapshot(absentReopened).head.state, "healthy");
      assert.equal(readProductionComposition(absentReopened, readProductionActivationSnapshot(absentReopened).head.activeSetId!).currentGenerationId, "current");
    } finally {
      absentReopened.close();
    }
    assert.equal(await lstat(join(dirname(absentRestore.userPath), "set-aside")).then(() => true, () => false), false);
    cases.push("an absent pending component records absence without moving a quarantine and still recovers");
    const previousCorruptRestore = await recoveryCopy("pending-set-aside-previous-corrupt");
    await damageComponent(previousCorruptRestore.userPath, "current", "corrupt");
    await assert.rejects(recoverProductionComposition(recoveryHandle(previousCorruptRestore)), /Catalog (size|hash) mismatch/u);
    assert.equal(readSetAsideRecord(previousCorruptRestore.userPath, pendingBackup.user.snapshot.head.jobId), undefined);
    const previousCorruptDb = new Database(previousCorruptRestore.userPath, { fileMustExist: true, readonly: true });
    try { assert.equal(readProductionActivationSnapshot(previousCorruptDb).head.state, "pending-smoke"); } finally { previousCorruptDb.close(); }
    assert.equal(await lstat(componentPath(previousCorruptRestore.userPath, "next")).then(() => true, () => false), true);
    cases.push("a corrupt previous member keeps the existing block with no record and no move");
    const probeErrorRestore = await recoveryCopy("pending-set-aside-probe-error");
    await damageComponent(probeErrorRestore.userPath, "next", "corrupt");
    const busyProbe = async () => { throw Object.assign(new Error("component is in use"), { code: "EBUSY" }); };
    await assert.rejects(recoverProductionComposition(recoveryHandle(probeErrorRestore), undefined, busyProbe), /Catalog (size|hash) mismatch/u);
    assert.equal(readSetAsideRecord(probeErrorRestore.userPath, pendingBackup.user.snapshot.head.jobId), undefined);
    const probeErrorDb = new Database(probeErrorRestore.userPath, { fileMustExist: true, readonly: true });
    try { assert.equal(readProductionActivationSnapshot(probeErrorDb).head.state, "pending-smoke"); } finally { probeErrorDb.close(); }
    assert.equal(await lstat(componentPath(probeErrorRestore.userPath, "next")).then(() => true, () => false), true);
    cases.push("a busy single-component probe keeps the existing block with no record and no move");
    // Backup and restore follow the journal skip set and pass without the quarantine.
    const setAsideBackupDirectory = join(root, "set-aside-backup");
    const setAsideBackup = await createProductionCompositionBackup({
      ...backupAuthority,
      userPath: setAsideRestore.userPath,
      destinationDirectory: setAsideBackupDirectory,
    });
    assert.equal(setAsideBackup.user.registrations.length, 3);
    assert(!(await readdir(join(setAsideBackupDirectory, "components"))).includes("next"));
    assert.deepEqual(await verifyProductionCompositionBackup(setAsideBackupDirectory, backupAuthority), setAsideBackup);
    const setAsideRestored = await restoreProductionCompositionBackup({
      ...backupAuthority,
      backupDirectory: setAsideBackupDirectory,
      destinationDirectory: join(root, "set-aside-restored"),
    });
    assert.equal(setAsideRestored.selectable, false);
    assert.equal(await lstat(join(root, "set-aside-restored", "set-aside")).then(() => true, () => false), false);
    await recoverProductionComposition(recoveryHandle(setAsideRestored));
    const setAsideReader = await openProductionCompositionReadStore({
      ...backupAuthority,
      userPath: setAsideRestored.userPath,
      legacy: setAsideRestored.receipt,
    });
    readers.push(setAsideReader);
    const setAsideLease = await setAsideReader.acquire();
    setAsideLease.release();
    cases.push("set-aside journal evidence backs up, verifies and restores without the quarantine");
    await rm(join(setAsideBackupDirectory, "components", "current", "catalog.sqlite"));
    await assert.rejects(verifyProductionCompositionBackup(setAsideBackupDirectory, backupAuthority), /ENOENT|missing|Unclassified|Cannot guard catalog/u);
    cases.push("a served member removed from the bundle fails verification");
    // A prepare or smoke that includes the set-aside generation is refused.
    const reusedDb = new Database(setAsideRestore.userPath, { fileMustExist: true });
    try {
      validateCatalogReferenceControl(reusedDb, setAsideRestore.controls, productionCompositionExtensionFor(reusedDb));
      const reusedNext = { ...legacy, generationId: "next" } as unknown as ProductionMappingComponent;
      const reusedInput = {
        components: [reusedNext, current, legacy],
        currentGenerationId: "current",
        historicalFallbackOrder: ["legacy-baseline"],
      };
      assert.throws(() => prepareProductionCompositionActivation(reusedDb, reusedInput), /set-aside/u);
      const reusedSnapshot = readProductionActivationSnapshot(reusedDb);
      assert.throws(() => completeProductionCompositionSmoke(reusedDb, reusedSnapshot, reusedInput), /set-aside/u);
    } finally {
      reusedDb.close();
    }
    cases.push("a prepare or smoke that includes the set-aside generation is refused");
    // A crash between the rename and the journal record is completed by the next start.
    const crashRestore = await recoveryCopy("pending-set-aside-crash");
    await damageComponent(crashRestore.userPath, "next", "corrupt");
    const crashRoot = dirname(crashRestore.userPath);
    await mkdir(join(crashRoot, "set-aside"));
    await rename(join(crashRoot, "components", "next"), join(crashRoot, "set-aside", "next"));
    await recoverProductionComposition(recoveryHandle(crashRestore));
    const crashRecord = readSetAsideRecord(crashRestore.userPath, pendingBackup.user.snapshot.head.jobId);
    assert(crashRecord, "The next start must record a finished rename");
    assert.equal(crashRecord.observedState, "present");
    assert.equal(crashRecord.observedSizeBytes, String(corruptedInfo.size));
    const crashDb = new Database(crashRestore.userPath, { fileMustExist: true, readonly: true });
    try { assert.equal(readProductionActivationSnapshot(crashDb).head.state, "healthy"); } finally { crashDb.close(); }
    cases.push("a crash between rename and record is completed by the next start");
    // A blocked store with a valid record is backed up, restored non-selectable, then auto-retried once.
    const blockedSetAsideRestore = await recoveryCopy("pending-set-aside-blocked");
    const blockedRoot = dirname(blockedSetAsideRestore.userPath);
    await damageComponent(blockedSetAsideRestore.userPath, "next", "corrupt");
    const blockedFileInfo = await lstat(componentPath(blockedSetAsideRestore.userPath, "next"), { bigint: true });
    const blockedReceipt = (() => {
      const db = new Database(blockedSetAsideRestore.userPath, { fileMustExist: true, readonly: true });
      try { return db.prepare("SELECT receipt_sha256 FROM catalog_store_components WHERE generation_id='next'").pluck().get() as string; } finally { db.close(); }
    })();
    await mkdir(join(blockedRoot, "set-aside"));
    await rename(join(blockedRoot, "components", "next"), join(blockedRoot, "set-aside", "next"));
    const blockedSetAside = (() => {
      const db = new Database(blockedSetAsideRestore.userPath, { fileMustExist: true });
      try {
        validateCatalogReferenceControl(db, blockedSetAsideRestore.controls, productionCompositionExtensionFor(db));
        const snapshot = readProductionActivationSnapshot(db);
        return blockProductionActivation(db, snapshot, "authored set-aside block", {
          message: "authored set-aside block",
          generationId: "next",
          receiptSha256: blockedReceipt,
          quarantinePath: "set-aside/next",
          observedState: "present",
          observedSizeBytes: String(blockedFileInfo.size),
          observedMtimeNs: String(blockedFileInfo.mtimeNs),
        });
      } finally {
        db.close();
      }
    })();
    assert.equal(blockedSetAside.head.state, "blocked");
    const blockedSetAsideBackup = await createProductionCompositionBackup({
      ...backupAuthority,
      userPath: blockedSetAsideRestore.userPath,
      destinationDirectory: join(root, "set-aside-blocked-backup"),
    });
    assert.deepEqual(await verifyProductionCompositionBackup(join(root, "set-aside-blocked-backup"), backupAuthority), blockedSetAsideBackup);
    const blockedSetAsideRestored = await restoreProductionCompositionBackup({
      ...backupAuthority,
      backupDirectory: join(root, "set-aside-blocked-backup"),
      destinationDirectory: join(root, "set-aside-blocked-restored"),
    });
    assert.equal(blockedSetAsideRestored.selectable, false);
    await assert.rejects(
      openProductionCompositionReadStore({ ...backupAuthority, userPath: blockedSetAsideRestored.userPath, legacy: blockedSetAsideRestored.receipt }),
      /smoke\/recovery/u,
    );
    cases.push("a blocked set-aside store backs up, verifies and restores as non-selectable");
    await recoverProductionComposition(recoveryHandle(blockedSetAsideRestore));
    const retriedDb = new Database(blockedSetAsideRestore.userPath, { fileMustExist: true, readonly: true });
    try {
      const snapshot = readProductionActivationSnapshot(retriedDb);
      assert.equal(snapshot.head.state, "healthy");
      assert.equal(readProductionComposition(retriedDb, snapshot.head.activeSetId!).currentGenerationId, "current");
    } finally {
      retriedDb.close();
    }
    cases.push("a blocked set-aside store auto-retries the previous card list once per start");
    const blocked = blockProductionActivation(user, nextPending, "authored smoke failure");
    const blockedBackup = await createProductionCompositionBackup({
      ...backupAuthority,
      userPath: join(destination, "user.sqlite"),
      destinationDirectory: join(root, "blocked-backup"),
    });
    assert.deepEqual(blockedBackup.user.snapshot, blocked);
    const blockedRestore = await restoreProductionCompositionBackup({
      ...backupAuthority,
      backupDirectory: join(root, "blocked-backup"),
      destinationDirectory: join(root, "blocked-restore"),
    });
    assert.equal(blockedRestore.selectable, false);
    await assert.rejects(
      openProductionCompositionReadStore({
        ...backupAuthority,
        userPath: blockedRestore.userPath,
        legacy: blockedRestore.receipt,
      }),
      /smoke\/recovery/u,
    );
    cases.push("blocked multiple-component backup and mutable restore preserve writer recovery gate");
    const fallbackInput = {
      ...input,
      components: [current, other, legacy],
      historicalFallbackOrder: ["next", "legacy-baseline"],
    };
    const fallback = prepareProductionCompositionFallback(user, blocked, fallbackInput);
    const recovered = completeProductionCompositionSmoke(
      user,
      switchProductionActivation(user, fallback),
      fallbackInput,
    );
    assert.equal(recovered.head.state, "healthy");
    assert.equal(readProductionComposition(user, fallback.setId).currentGenerationId, "current");
    assert.equal(readProductionComposition(user, fallback.setId).members.length, 3);
    cases.push("blocked fallback preserves previous current pins precedence and newly retained closure");
    const restored = await reader.acquire();
    leases.push(restored);
    assert.deepEqual(restored.retainedGenerationIds, ["current", "next", "legacy-baseline"]);
    const snapshotBeforeBackup = readProductionActivationSnapshot(user);
    const componentIntegrityScans = new Map<string, number>();
    const originalPragma = Database.prototype.pragma;
    Database.prototype.pragma = function (...args: Parameters<typeof originalPragma>) {
      if (args[0] === "integrity_check") {
        const path = resolve(this.name.startsWith("file:") ? fileURLToPath(this.name) : this.name);
        if (path.includes(`${sep}components${sep}`))
          componentIntegrityScans.set(path, (componentIntegrityScans.get(path) ?? 0) + 1);
      }
      return originalPragma.apply(this, args);
    };
    let compositionBackup: Awaited<ReturnType<typeof createProductionCompositionBackup>>;
    try {
      compositionBackup = await createProductionCompositionBackup({
        ...backupAuthority,
        userPath: join(destination, "user.sqlite"),
        destinationDirectory: join(root, "composition-backup"),
        fault(point) {
          if (point === "after-user-copy") user.exec("UPDATE decks SET deleting=deleting");
        },
      });
    } finally {
      Database.prototype.pragma = originalPragma;
    }
    const expectedScans = new Map<string, number>();
    for (const row of compositionBackup.user.registrations) {
      const path = JSON.parse(row.receipt_json).path ?? "components/legacy-catalog.sqlite";
      for (const directory of [destination, join(root, "composition-backup")])
        expectedScans.set(resolve(directory, path), 1);
    }
    assert.deepEqual(componentIntegrityScans, expectedScans,
      "Verify each source once under a retained guard and each copied component independently");
    cases.push("backup retains native source proofs across coherent copy and independently verifies every copied component");
    assert.deepEqual(compositionBackup.user.snapshot, snapshotBeforeBackup);
    assert.notDeepEqual(readProductionActivationSnapshot(user), snapshotBeforeBackup);
    assert.equal(compositionBackup.user.registrations.length, 3);
    assert.deepEqual(
      await verifyProductionCompositionBackup(join(root, "composition-backup"), backupAuthority),
      compositionBackup,
    );
    cases.push("online backup reconciles copied snapshot despite subsequent source writes and retains all components");
    const recoveryAuthorityDirectory = join(root, "recovery-authority");
    await mkdir(recoveryAuthorityDirectory);
    const recoveryAuthority = join(recoveryAuthorityDirectory, "initialization.json");
    await copyFile(checkpointPath, recoveryAuthority);
    await assert.rejects(readProductionApplicationHandle(recoveryAuthority, checkpointSha256), /ENOENT/u);
    operatorCommand(
      "restore",
      recoveryAuthority,
      checkpointSha256,
      join(root, "composition-backup"),
      join(root, "composition-restore"),
    );
    cases.push("operator independent restore requires reviewed checkpoint and backup without surviving original store");
    const restoredCheckpoint = join(root, "composition-restore", "restoration.json");
    const restoredHandle = await readProductionApplicationHandle(
      restoredCheckpoint,
      await sha256File(restoredCheckpoint),
    );
    const independent = { userPath: restoredHandle.userPath, receipt: restoredHandle.legacy };
    const applicationStores = await openProductionApplicationStores(restoredHandle);
    const acquireApplicationRead = applicationStores.reader.acquire.bind(applicationStores.reader);
    let statusAcquisitions = 0;
    applicationStores.reader.acquire = async () => {
      statusAcquisitions++;
      return acquireApplicationRead();
    };
    try {
      assert.equal((await applicationStores.maintenance.status()).availability, "healthy");
      assert.equal(statusAcquisitions, 1, "Maintenance must reuse the application's guarded reader");
      assert.equal((await applicationStores.maintenance.status()).availability, "healthy");
      assert.equal(statusAcquisitions, 2, "Each status must still acquire a fresh authoritative head");
      const applicationLease = await applicationStores.reader.acquire();
      assert.deepEqual(applicationLease.retainedGenerationIds, ["current", "next", "legacy-baseline"]);
      applicationLease.release();
      cases.push("operator restored checkpoint opens independently verified mutable production stores");
      await assert.rejects(applicationStores.maintenance.refresh({}), /explicitly configured verified archive/u);
      cases.push("operator launch refuses refresh without explicitly configured archive");
      applicationStores.maintenance.close();
      const survivingRead = await applicationStores.reader.acquire();
      survivingRead.release();
      await assert.rejects(applicationStores.maintenance.status(), /closed/u);
      await assert.rejects(applicationStores.maintenance.rulesStatus!(), /closed/u);
      const schemaMonitor = createProductionCatalogMaintenanceStore(restoredHandle, undefined, undefined,
        () => applicationStores.reader);
      const schemaProbe = new Database(restoredHandle.userPath, { fileMustExist: true });
      try {
        assert.equal((await schemaMonitor.status()).availability, "healthy");
        schemaProbe.exec("CREATE TABLE maintenance_schema_probe (id INTEGER)");
        await assert.rejects(schemaMonitor.status(), /schema changed since startup/u);
        await assert.rejects(schemaMonitor.rulesStatus!(), /schema changed since startup/u);
      } finally {
        schemaProbe.exec("DROP TABLE IF EXISTS maintenance_schema_probe");
        schemaProbe.close();
        schemaMonitor.close();
      }
    } finally {
      applicationStores.close();
    }
    const verifiedCommand = operatorCommand("verify", restoredCheckpoint, await sha256File(restoredCheckpoint));
    assert.equal(verifiedCommand.result.availability, "healthy");
    assert.equal(verifiedCommand.applicationSelectionChanged, false);
    cases.push("operator verification CLI validates restored closure without application selection");
    const { directory: _unusedDirectory, ...operatorCandidate } = await candidateOptions("operator-current", records);
    const refreshConfiguration = join(root, "operator-refresh.json");
    const refreshBody = { format: "mtg-tool-catalog-refresh-configuration-v1", candidate: operatorCandidate };
    await writeFile(refreshConfiguration, JSON.stringify(refreshBody), { flag: "wx" });
    const refreshSha256 = await sha256File(refreshConfiguration);
    await assert.rejects(
      readProductionRefreshConfiguration(refreshConfiguration, "0".repeat(64), restoredHandle),
      /hash changed/u,
    );
    const loadedRefresh = await readProductionRefreshConfiguration(refreshConfiguration, refreshSha256, restoredHandle);
    assert.equal(
      loadedRefresh.candidate.directory,
      join(dirname(independent.userPath), "components", "operator-current"),
    );
    const malformedConfiguration = join(root, "operator-refresh-malformed.json");
    for (const candidate of [
      { ...operatorCandidate, generationId: "../escape" },
      { ...operatorCandidate, directory: destination },
      { ...operatorCandidate, batchSize: 10001 },
      { ...operatorCandidate, bulkItem: { ...operatorCandidate.bulkItem, type: "oracle_cards" } },
    ]) {
      await writeFile(malformedConfiguration, JSON.stringify({ ...refreshBody, candidate }));
      await assert.rejects(
        readProductionRefreshConfiguration(
          malformedConfiguration,
          await sha256File(malformedConfiguration),
          restoredHandle,
        ),
      );
    }
    cases.push("reviewed refresh configuration requires independent hash strict bounds and store-owned destination");
    const latestConfiguration = join(root, "operator-latest.json");
    const latestBody = { ...refreshBody, source: "latest-scryfall", candidate: { ...operatorCandidate, kind: "permitted-scryfall-archive" } };
    await writeFile(latestConfiguration, JSON.stringify(latestBody));
    assert.equal((await readProductionRefreshConfiguration(latestConfiguration, await sha256File(latestConfiguration), restoredHandle)).source, "latest-scryfall");
    await writeFile(latestConfiguration, JSON.stringify({ ...latestBody, candidate: operatorCandidate }));
    await assert.rejects(readProductionRefreshConfiguration(latestConfiguration, await sha256File(latestConfiguration), restoredHandle), /permitted Scryfall/u);
    cases.push("latest source mode requires independently pinned configuration and permitted Scryfall authorization");
    await assert.rejects(
      assertCurrentStoreCheckpoint(restoredCheckpoint),
      /older format.*new empty store/u,
    );
    cases.push("production server admission refuses the older composition store before startup");
    await assert.rejects(assertCurrentStoreCheckpoint(restoredCheckpoint), /Create a new empty store/u);
    cases.push("the refusal names the new-empty-store recovery path");

    const restoredReader = await openProductionCompositionReadStore({
      ...backupAuthority,
      userPath: independent.userPath,
      legacy: independent.receipt,
    });
    readers.push(restoredReader);
    const restoredWriter = openProductionCompositionWriteStore({
      ...backupAuthority,
      userPath: independent.userPath,
      legacy: independent.receipt,
    });
    readers.push(restoredWriter);
    const restoredLease = await restoredReader.acquire();
    leases.push(restoredLease);
    assert.deepEqual(restoredLease.retainedGenerationIds, ["current", "next", "legacy-baseline"]);
    const restoredManual = await restoredWriter.apply(
      restoredLease,
      prepareManualHoldingUserWrite(restoredLease.connection, {
        sourceNamespace: "restored-manual",
        expectedActiveSnapshotId: null,
        change: { type: "add", holding: { printingId: addedPrinting, finish: "nonfoil", quantity: 2 } },
      }),
    );
    assert.equal(restoredManual.lots.find((lot) => lot.lotId === restoredManual.addedLotId)?.quantity, 2);
    cases.push("independent mutable restore verifies immutable origins and permits canonical user history");
    await assert.rejects(
      restoreProductionCompositionBackup({
        ...backupAuthority,
        backupDirectory: join(root, "composition-backup"),
        destinationDirectory: join(root, "composition-restore"),
      }),
      /overwrite refused/u,
    );
    cases.push("restore refuses replacing an existing destination");
    const cancellation = new AbortController();
    await assert.rejects(
      createProductionCompositionBackup({
        ...backupAuthority,
        userPath: join(destination, "user.sqlite"),
        destinationDirectory: join(root, "cancelled-backup"),
        signal: cancellation.signal,
        fault(point) {
          if (point === "before-publication") cancellation.abort(Error("authored backup cancellation"));
        },
      }),
      /authored backup cancellation/u,
    );
    assert(!(await readdir(join(root, "cancelled-backup"))).includes("backup.json"));
    cases.push("cancellation before manifest publication leaves no completed backup authority");
    reader.close();
    assert(restored.connection.sqlite.prepare("SELECT 1 FROM printings WHERE printing_id=?").get(printing));
    await assert.rejects(reader.acquire(), /closed/u);
    cases.push("owner close blocks acquisition while existing response retains all guarded components");
    const wrong = await candidate(
      "conflict",
      records.map((row) => (row.id === printing ? { ...row, oracle_id: "10000000-0000-4000-8000-000000000099" } : row)),
    );
    const beforeConflict = countSets();
    assert.throws(
      () =>
        prepareProductionCompositionActivation(user, {
          components: [wrong, current, other, legacy],
          currentGenerationId: "conflict",
          historicalFallbackOrder: ["current", "next", "legacy-baseline"],
        }),
      /Conflicting/u,
    );
    assert.equal(countSets(), beforeConflict);
    assert(!user.prepare("SELECT 1 FROM catalog_store_components WHERE generation_id='conflict'").get());
    cases.push("global known identity conflicts fail before registration");
    const final = prepareProductionCompositionActivation(user, { ...nextInput, components: [other, current, legacy] });
    other.lease.release();
    assert.throws(() => switchProductionActivation(user, final), /released/u);
    cases.push("released retained proof prevents bounded switch");
    cancelProductionActivation(user, final);
    const handle = { ...backupAuthority, userPath: join(destination, "user.sqlite"), legacy: legacyReceipt };
    const workerRows = [...records, { ...records.find((row) => row.id === printing)!, id: addedPrinting }];
    const configuration = { candidate: await candidateOptions("worker-current", workerRows) };
    const maintenance = createProductionCatalogMaintenanceStore(handle, configuration);
    readers.push(maintenance);
    assert.equal((await maintenance.status()).availability, "healthy");
    const progress: string[] = [];
    assert.equal(
      (await maintenance.refresh({ onProgress: (value) => progress.push(value.phase) })).reusedActiveSnapshot,
      false,
    );
    assert(progress.includes("staging") && progress.includes("validating") && progress.includes("activating"));
    assert.equal(
      (await maintenance.status()).active?.snapshotId,
      String(
        user
          .prepare("SELECT source_snapshot_id FROM catalog_dependency_sets WHERE set_id=?")
          .pluck()
          .get(readProductionActivationSnapshot(user).head.activeSetId!),
      ),
    );
    assert.equal(restored.generationId, "current", "Held response must retain its former composition");
    cases.push("actual maintenance worker stages activates smokes and reports authoritative current source");
    const unchanged = readProductionActivationSnapshot(user);
    assert.equal((await maintenance.refresh({})).reusedActiveSnapshot, true);
    assert.deepEqual(readProductionActivationSnapshot(user), unchanged);
    cases.push("unchanged maintenance refresh validates closure without another head switch");
    let inventoryValidations = 0;
    const warmReader = await openProductionCompositionReadStore({ ...handle, onInventoryValidation: () => { inventoryValidations++; } });
    readers.push(warmReader);
    const warmMaintenance = createProductionCatalogMaintenanceStore(handle, configuration, undefined, () => warmReader);
    readers.push(warmMaintenance);
    const warmProgress: string[] = [];
    assert.equal((await warmMaintenance.refresh({ onProgress: value => warmProgress.push(value.phase) })).reusedActiveSnapshot, true);
    assert.deepEqual(warmProgress, ["validating"]);
    assert.equal(inventoryValidations, 1);
    assert.deepEqual(readProductionActivationSnapshot(user), unchanged);
    cases.push("unchanged refresh reuses application proof and inventory without staging or head mutation");
    const live = await warmReader.acquire();
    try {
      assert.equal(productionCandidateFromRead(live, handle.userPath)?.manifest.generationId, configuration.candidate.generationId);
      assert.throws(() => productionCandidateFromRead({ ...live }, handle.userPath), /core-issued/u);
      assert.throws(() => productionCandidateFromRead(live, join(root, "other-user.sqlite")), /core-issued/u);
      const originalSource = live.sourceSnapshotId;
      live.sourceSnapshotId = "forged-source";
      assert.throws(() => productionCandidateFromRead(live, handle.userPath), /binding changed/u);
      live.sourceSnapshotId = originalSource;
    } finally { live.release(); }
    assert.throws(() => productionCandidateFromRead(live, handle.userPath), /released/u);
    cases.push("current candidate reuse refuses forged aliased changed and released response authority");
    for (const change of [
      { retrievedAt: "2026-10-02T00:00:00.000Z" }, { batchSize: 3 },
      { compressedSha256: "0".repeat(64) }, { bulkItem: { ...configuration.candidate.bulkItem, name: "Changed source declaration" } },
      { minimumRecords: 2 }, { maximumUncompressedBytes: 1234 },
    ]) {
      const changed = createProductionCatalogMaintenanceStore(handle, { candidate: { ...configuration.candidate, ...change } }, undefined, () => warmReader);
      try { await assert.rejects(changed.refresh({}), /hash changed|input\/version/u); }
      finally { changed.close(); }
    }
    assert.deepEqual(readProductionActivationSnapshot(user), unchanged);
    cases.push("unchanged refresh refuses changed archive construction limits metadata and version pins");
    const damagedArchive = join(root, "warm-damaged.gz");
    const archiveBytes = await readFile(configuration.candidate.compressedFilePath);
    archiveBytes[0] = archiveBytes[0]! ^ 1;
    await writeFile(damagedArchive, archiveBytes, { flag: "wx" });
    const damaged = createProductionCatalogMaintenanceStore(handle,
      { candidate: { ...configuration.candidate, compressedFilePath: damagedArchive } }, undefined, () => warmReader);
    try { await assert.rejects(damaged.refresh({}), /Archive hash changed/u); }
    finally { damaged.close(); }
    cases.push("same-size source corruption refuses instead of trusting an active source hash");
    const cancelledReuse = new AbortController();
    await assert.rejects(warmMaintenance.refresh({ signal: cancelledReuse.signal,
      onProgress: () => { setImmediate(() => cancelledReuse.abort(Error("cancel warm input verification"))); } }), /cancel warm/u);
    assert.deepEqual(readProductionActivationSnapshot(user), unchanged);
    assert.equal((await warmMaintenance.refresh({ onProgress: () => { throw Error("observer failure"); } })).reusedActiveSnapshot, true);
    cases.push("cancelled reuse releases input guards while observer errors do not weaken successful reuse");
    const closedReuse = createProductionCatalogMaintenanceStore(handle, configuration, undefined, () => warmReader);
    closedReuse.close();
    await assert.rejects(closedReuse.refresh({}), /closed/u);
    cases.push("closed maintenance owner cannot reuse another owner's live proof");
    const workerBackup = await maintenance.backup(join(root, "worker-backup"));
    assert.equal(workerBackup.bundleFormat, "mtg-tool-catalog-composition-backup-v1");
    assert.equal(
      (await verifyProductionCompositionBackup(workerBackup.backupPath, backupAuthority)).user.registrations.length,
      4,
    );
    cases.push("actual backup worker publishes independently verified full registered closure");
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(maintenance.refresh({ signal: aborted.signal }));
    assert.deepEqual(readProductionActivationSnapshot(user), unchanged);
    cases.push("pre-cancelled worker request makes no history or head change");
    let advanced = false;
    await assert.rejects(warmMaintenance.refresh({ onProgress: () => {
      const result = user.prepare("UPDATE deck_heads SET active_version_id=active_version_id").run();
      assert(result.changes > 0); advanced = true;
    } }), /Stale unchanged refresh/u);
    assert(advanced);
    assert.equal(readProductionActivationSnapshot(user).head.activeSetId, unchanged.head.activeSetId);
    assert.equal((await warmMaintenance.refresh({})).reusedActiveSnapshot, true);
    assert.equal(inventoryValidations, 2, "Changed references must be revalidated before reuse");
    cases.push("concurrent reference changes refuse stale reuse and require new inventory validation");
    const cancelConfig = { candidate: { ...(await candidateOptions("worker-cancel", workerRows)), batchSize: 1 } };
    const cancelAtPreparation = new AbortController();
    const stagingUpdates: {
      phaseStartedAt: string;
      completed?: number;
      total?: number;
      unit?: string;
      step?: { current: number; total: number };
    }[] = [];
    await assert.rejects(
      refreshProductionComposition(handle, cancelConfig, {
        signal: cancelAtPreparation.signal,
        onProgress(value) {
          if (value.phase === "staging")
            stagingUpdates.push({
              phaseStartedAt: value.phaseStartedAt,
              completed: value.counter?.completed,
              total: value.counter?.total,
              unit: value.counter?.unit,
              ...(value.step ? { step: value.step } : {}),
            });
        },
        fault(point) {
          if (point === "after-preparation")
            cancelAtPreparation.abort(Error("authored worker preparation cancellation"));
        },
      }),
      /authored worker preparation cancellation/u,
    );
    assert(stagingUpdates.length > 1);
    assert.equal(new Set(stagingUpdates.map((value) => value.phaseStartedAt)).size, 1);
    let lastStagedBytes = -1;
    for (const update of stagingUpdates) {
      assert.equal(update.unit, "bytes");
      assert.equal(update.total, cancelConfig.candidate.bulkItem.compressed_size);
      assert(update.completed !== undefined && update.completed >= lastStagedBytes);
      assert(update.completed! <= update.total!);
      assert.deepEqual(update.step, { current: 2, total: 7 });
      lastStagedBytes = update.completed!;
    }
    assert.equal(lastStagedBytes, cancelConfig.candidate.bulkItem.compressed_size);
    assert.deepEqual(readProductionActivationSnapshot(user).head, unchanged.head);
    assert.equal((await maintenance.status()).availability, "healthy");
    cases.push("pre-switch cancellation retires prepared job while preserving healthy selection");
    const commitConfig = { candidate: await candidateOptions("worker-committed", workerRows) };
    await assert.rejects(
      refreshProductionComposition(handle, commitConfig, {
        fault(point) {
          if (point === "after-switch") throw Error("authored worker committed failure");
        },
      }),
      (error) => error instanceof Error && "activationCommitted" in error && error.activationCommitted === true,
    );
    assert.equal(readProductionActivationSnapshot(user).head.state, "healthy");
    assert.equal(
      readProductionComposition(user, readProductionActivationSnapshot(user).head.activeSetId!).currentGenerationId,
      "worker-committed",
    );
    cases.push("post-switch failure completes smoke and reports committed activation");
    const recoveryClosure = await acquireRegisteredProductionClosure(user, handle.userPath, handle);
    try {
      const composition = readProductionComposition(user, readProductionActivationSnapshot(user).head.activeSetId!);
      const recoveryInput = { ...composition, components: recoveryClosure.components };
      const recovery = prepareProductionCompositionActivation(user, recoveryInput);
      switchProductionActivation(user, recovery);
      assert.equal((await maintenance.status()).availability, "pending-smoke");
      await maintenance.recover!();
      assert.equal((await maintenance.status()).availability, "healthy");
    } finally {
      recoveryClosure.close();
    }
    cases.push("actual startup recovery worker verifies pending composition before reopening healthy status");
    maintenance.close();
    await assert.rejects(maintenance.status(), /closed/u);
    cases.push("closed maintenance owner refuses further status acquisition");
    const apiReader = await openProductionCompositionReadStore(handle);
    const apiWriter = openProductionCompositionWriteStore(handle);
    const apiMaintenance = createProductionCatalogMaintenanceStore(handle, {
      candidate: await candidateOptions("worker-http", workerRows),
    });
    readers.push(apiReader, apiWriter, apiMaintenance);
    async function canonicalWrite<T>(
      prepare: (lease: Awaited<ReturnType<typeof apiReader.acquire>>) => CatalogUserWritePlan<T>,
    ) {
      const lease = await apiReader.acquire();
      try {
        return await apiWriter.apply(lease, prepare(lease));
      } finally {
        lease.release();
      }
    }
    const firstHolding = await canonicalWrite((lease) =>
      prepareManualHoldingUserWrite(lease.connection, {
        sourceNamespace: "production-undo",
        expectedActiveSnapshotId: null,
        change: { type: "add", holding: { printingId: printing, finish: "foil", quantity: 1 } },
      }),
    );
    const secondHolding = await canonicalWrite((lease) =>
      prepareManualHoldingUserWrite(lease.connection, {
        sourceNamespace: "production-undo",
        expectedActiveSnapshotId: firstHolding.snapshotId,
        change: { type: "add", holding: { printingId: printing, finish: "foil", quantity: 2 } },
      }),
    );
    const undo = await canonicalWrite((lease) =>
      prepareCollectionUndoUserWrite(lease.connection, "production-undo", {
        expectedActiveSnapshotId: secondHolding.snapshotId,
      }),
    );
    assert.equal(undo.toSnapshotId, firstHolding.snapshotId);
    assert.equal(
      undo.lots.reduce((sum, lot) => sum + lot.quantity, 0),
      1,
    );
    assert(user.prepare("SELECT 1 FROM collection_snapshots WHERE id=?").get(secondHolding.snapshotId));
    await assert.rejects(
      canonicalWrite((lease) =>
        prepareCollectionUndoUserWrite(lease.connection, "production-undo", {
          expectedActiveSnapshotId: secondHolding.snapshotId,
        }),
      ),
      /changed|stale/iu,
    );
    cases.push("canonical production collection undo preserves immutable snapshots and refuses stale heads");
    const profile = await canonicalWrite((lease) =>
      prepareRulesProfileUserWrite(lease.connection, {
        catalogSourceSnapshotId: lease.sourceSnapshotId,
        installedAt: "2026-10-01T14:00:00.000Z",
        artifact: {
          schemaVersion: 1,
          profileId: "authored-production-owner-v1",
          format: "commander-paper-multiplayer",
          effectiveDate: "2026-10-01",
          updatePolicy: "new-profile-on-source-change",
          sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map(
            (kind, index) => ({
              kind,
              url: `https://fixture.example/${kind}`,
              retrievedAt: "2026-10-01T14:00:00.000Z",
              declaredEffectiveDate: "2026-10-01",
              contentSha256: String(index + 1).repeat(64),
            }),
          ),
          bannedEnglishNames: [String(records.find((row) => row.id === printing)!.name)],
          conditionalRestrictions: [],
        },
      }),
    );
    assert.equal(profile.bannedCards[0]!.oracleId, oracle);
    const profileBeforeRefresh = user
      .prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?")
      .get(profile.profile.profileId);
    cases.push("canonical production rules profile resolves authored names and installs exact source provenance");
    const app = await buildApp({
      catalogReadStore: apiReader,
      catalogWriteStore: apiWriter,
      catalogMaintenanceStore: apiMaintenance,
      backupDirectory: join(root, "api-backups"),
      serveWeb: false,
      imageCacheDirectory: false,
    });
    try {
      const token = (await app.inject({ url: "/api/health" })).json().writeToken as string;
      const headers = {
        origin: "http://127.0.0.1:4310",
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
      };
      for (const url of [
        "/api/decks",
        "/api/catalog/refresh",
        "/api/system/backup",
        "/api/collection/import/preview",
      ]) {
        assert.equal(
          (
            await app.inject({
              method: "POST",
              url,
              headers: { ...headers, origin: "https://invalid.example" },
              payload: {},
            })
          ).statusCode,
          403,
        );
        assert.equal(
          (
            await app.inject({
              method: "POST",
              url,
              headers: { ...headers, "x-mtg-tool-write-token": "stale" },
              payload: {},
            })
          ).statusCode,
          403,
        );
        assert.equal(
          (
            await app.inject({
              method: "POST",
              url,
              headers: { ...headers, "content-type": "text/plain" },
              payload: "{}",
            })
          ).statusCode,
          415,
        );
      }
      const search = await app.inject({ url: "/api/cards/search?q=Fixture" });
      assert.equal(search.statusCode, 200, search.body);
      assert.equal(search.headers["cache-control"], "no-store");
      cases.push("production HTTP readers preserve no-store and protected writes reject unsafe transport");
      const csv = `quantity,name,scryfall_id,finish\n2,${String(records.find((row) => row.id === printing)!.name)},${printing},nonfoil\n`;
      const preview = await app.inject({
        method: "POST",
        url: "/api/collection/import/preview",
        headers,
        payload: { csv },
      });
      assert.equal(preview.statusCode, 200, preview.body);
      const applied = await app.inject({
        method: "POST",
        url: "/api/collection/import/apply",
        headers,
        payload: { csv, ...preview.json<Record<string, unknown>>(), acknowledgeWarnings: true },
      });
      assert.equal(applied.statusCode, 200, applied.body);
      assert.equal(applied.json().quantity, 2);
      const exported = await app.inject({ url: "/api/collection/export.csv" });
      assert.equal(exported.statusCode, 200, exported.body);
      assert(exported.body.includes(printing));
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/api/collection/import/apply",
            headers,
            payload: { csv, ...preview.json<Record<string, unknown>>(), acknowledgeWarnings: true },
          })
        ).statusCode,
        409,
      );
      cases.push(
        "production collection HTTP preview apply export preserve quantity printing and stale-review rejection",
      );
      const lease = await apiReader.acquire();
      const review = catalogReviewBinding(lease);
      lease.release();
      const created = await app.inject({
        method: "POST",
        url: "/api/decks",
        headers,
        payload: { title: "Production owner fixture", expectedCatalogReview: review },
      });
      assert.equal(created.statusCode, 201, created.body);
      const createdData = deckDocumentResponseSchema.parse(created.json());
      const document = createdData.document;
      const appended = await app.inject({
        method: "POST",
        url: `/api/decks/${document.deckId}/versions`,
        headers,
        payload: {
          document: {
            ...document,
            version: {
              ...document.version,
              title: "Production revision",
              entries: [
                {
                  entryId: "80000000-0000-4000-8000-000000000001",
                  board: "mainboard",
                  quantity: 2,
                  name: String(records.find((row) => row.id === printing)!.name),
                  identity: { state: "known", oracleId: oracle },
                  printing: { state: "printing", printingId: printing, finish: { state: "exact", value: "nonfoil" } },
                },
              ],
            },
          },
          expectedActiveVersionId: document.version.versionId,
          expectedCatalogReview: createdData.catalogReview,
        },
      });
      assert.equal(appended.statusCode, 200, appended.body);
      const appendData = deckDocumentResponseSchema.parse(appended.json());
      const saved = await app.inject({
        method: "PUT",
        url: `/api/decks/${document.deckId}/presentation`,
        headers,
        payload: {
          expectedActiveVersionId: appendData.document.version.versionId,
          expectedCatalogReview: appendData.catalogReview,
          title: "Production exact art",
          artwork: { printingId: printing, faceIndex: 0 },
        },
      });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(saved.json().document.version.revision, 3);
      const deckRead = await app.inject({ url: `/api/decks/${document.deckId}` });
      assert.equal(deckRead.statusCode, 200, deckRead.body);
      assert.equal(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/decks/${document.deckId}`,
            headers,
            payload: {
              expectedActiveVersionId: document.version.versionId,
              expectedCatalogReview: deckRead.json().catalogReview,
            },
          })
        ).statusCode,
        409,
      );
      assert.equal(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/decks/${document.deckId}`,
            headers,
            payload: {
              expectedActiveVersionId: deckRead.json().document.version.versionId,
              expectedCatalogReview: deckRead.json().catalogReview,
            },
          })
        ).statusCode,
        204,
      );
      cases.push(
        "production canonical deck HTTP revisions exact presentation stale heads and deletion use guarded writer",
      );
      const name = String(records.find((row) => row.id === printing)!.name);
      const importSpecs = [
        { url: "/api/decks/import", payload: { text: `2 ${name}` } },
        { url: "/api/decks/import/file", payload: { content: `2 ${name} (tst) 002a`, format: "manabox-deck-text-v1" } },
      ];
      for (const spec of importSpecs) {
        const importedPreview = await app.inject({
          method: "POST",
          url: spec.url + "/preview",
          headers,
          payload: spec.payload,
        });
        assert.equal(importedPreview.statusCode, 200, importedPreview.body);
        const imported = await app.inject({
          method: "POST",
          url: spec.url + "/apply",
          headers,
          payload: {
            ...spec.payload,
            ...importedPreview.json<Record<string, unknown>>(),
            title: "Production import",
            notes: "Authored offline",
            preferences: document.version.preferences,
            choices: [],
          },
        });
        assert.equal(imported.statusCode, 201, imported.body);
        assert.equal(imported.json().document.version.entries[0].quantity, 2);
      }
      cases.push("production plaintext and exact-printing deck-file HTTP imports append immutable user history");
      const stalePreview = await app.inject({
        method: "POST",
        url: "/api/collection/import/preview",
        headers,
        payload: { csv },
      });
      assert.equal(
        (await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode,
        202,
      );
      assert.equal(
        (await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} })).statusCode,
        409,
      );
      async function settled(url: string, key: "refresh" | "backup") {
        for (let attempt = 0; attempt < 1500; attempt++) {
          const response = await app.inject({ url });
          const state = response.json()[key] as { state: string; error?: string; bundleFormat?: string };
          if (state.state !== "running") {
            assert.equal(state.state, "succeeded", JSON.stringify(state));
            return state;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw Error("Authored production HTTP job did not settle");
      }
      await settled("/api/catalog/status", "refresh");
      assert.deepEqual(
        user.prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?").get(profile.profile.profileId),
        profileBeforeRefresh,
      );
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/api/collection/import/apply",
            headers,
            payload: { csv, ...stalePreview.json<Record<string, unknown>>(), acknowledgeWarnings: true },
          })
        ).statusCode,
        409,
      );
      assert.equal((await app.inject({ url: "/api/cards/search?q=Fixture" })).statusCode, 200);
      cases.push("production HTTP refresh runs actual worker serializes backup and invalidates old reviewed imports");
      assert.equal(
        (await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} })).statusCode,
        202,
      );
      assert.equal(
        (await settled("/api/system/backup/status", "backup")).bundleFormat,
        "mtg-tool-catalog-composition-backup-v1",
      );
      cases.push("production HTTP backup exposes actual independently versioned worker bundle receipt");
    } finally {
      await app.close();
      apiMaintenance.close();
      apiWriter.close();
      apiReader.close();
    }
    const latestTemplate = { ...configuration.candidate, kind: "permitted-scryfall-archive" as const, minimumRecords: 1 };
    const latestBytes = await readFile(latestTemplate.compressedFilePath);
    const latestBulk = { ...latestTemplate.bulkItem, updated_at: "2026-10-08T00:00:00.000Z" };
    let metadataRequests = 0, downloads = 0, offline = false;
    const latestClient = new ScryfallClient({ minimumIntervalMs: 0, maximumAttempts: 1, fetch: async url => {
      if (offline) throw Error("authored provider outage");
      if (String(url) === SCRYFALL_BULK_ENDPOINT) {
        metadataRequests++;
        return new Response(JSON.stringify({ data: [latestBulk] }));
      }
      downloads++;
      return new Response(latestBytes);
    } });
    const latestReader = await openProductionCompositionReadStore(handle);
    readers.push(latestReader);
    const latestMaintenance = createProductionCatalogMaintenanceStore(handle,
      { source: "latest-scryfall", candidate: latestTemplate }, undefined, () => latestReader, { client: latestClient });
    readers.push(latestMaintenance);
    const latestBefore = readProductionActivationSnapshot(user);
    const latestProgress: string[] = [];
    const refreshedLatest = await latestMaintenance.refresh({ onProgress: value => latestProgress.push(value.phase) });
    assert.equal(refreshedLatest.reusedActiveSnapshot, false);
    const latestStatus = await latestMaintenance.status();
    assert.equal(latestStatus.active?.providerUpdatedAt, latestBulk.updated_at);
    assert.notEqual(readProductionActivationSnapshot(user).head.activeSetId, latestBefore.head.activeSetId);
    assert(latestProgress.includes("discovering") && latestProgress.includes("downloading") && latestProgress.includes("activating"));
    assert.deepEqual(user.prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?").get(profile.profile.profileId), profileBeforeRefresh);
    cases.push("latest refresh discovers downloads and activates a new owned generation preserving installed profile pins");
    const latestHead = readProductionActivationSnapshot(user);
    assert.equal((await latestMaintenance.refresh({})).reusedActiveSnapshot, true);
    assert.equal(metadataRequests, 2);
    assert.equal(downloads, 1);
    assert.deepEqual(readProductionActivationSnapshot(user), latestHead);
    cases.push("latest repeat checks provider again and reuses the active guarded proof without another download or switch");
    offline = true;
    await assert.rejects(latestMaintenance.refresh({}), /Scryfall request failed/u);
    assert.deepEqual(readProductionActivationSnapshot(user), latestHead);
    offline = false;
    latestBulk.updated_at = "2026-10-09T00:00:00.000Z";
    const cancelLatest = new AbortController();
    await assert.rejects(latestMaintenance.refresh({ signal: cancelLatest.signal,
      onProgress: value => { if (value.phase === "downloading") cancelLatest.abort(Error("cancel latest download")); } }), /cancel latest download/u);
    assert.deepEqual(readProductionActivationSnapshot(user), latestHead);
    cases.push("latest discovery failure and download cancellation preserve the exact active selection");
    assert.equal((await latestMaintenance.refresh({})).reusedActiveSnapshot, false);
    assert.equal((await latestMaintenance.status()).active?.providerUpdatedAt, latestBulk.updated_at);
    cases.push("a later provider snapshot advances the catalog through another immutable generation");
  } finally {
    user.close();
  }
  assertionsFinishedAt = performance.now();
} finally {
  for (const lease of leases) lease.release();
  for (const reader of readers) reader.close();
  for (const cache of caches) cache.close();
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
  async function unseal(path: string) {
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
console.log(JSON.stringify({
  cases, privateInputUsed: false, selectable: false, cleanupCompleted: true,
  timingsMs: { assertions: assertionsFinishedAt - startedAt, cleanup: performance.now() - assertionsFinishedAt },
}));

