import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import type { SnapshotPreparationInputs, SyntheticGeneration } from "./catalog-dependency-mapping.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";
import { maximumReferenceEpoch, openSyntheticEpochStore, readReferenceToken, transitionSyntheticWriterGate } from "./catalog-reference-epochs.js";
import {
  activateSyntheticCatalog, activationPreparationFile, cancelSyntheticActivationJob, createSyntheticActivationStore,
  openSyntheticActivationStore, prepareSyntheticActivation, readHealthySyntheticSelection, readSyntheticActivationState,
  resolveSyntheticActivationSmoke, startSyntheticActivationJob, type SyntheticActivationStore,
} from "./catalog-activation-coordinator.js";

let root: string;
let bundleDirectory: string;
let emptyHeadBundle: string;
let template: SyntheticGeneration;
let sequence = 0;
const connections: Database.Database[] = [];
const runFile = promisify(execFile);
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-slice5-activation-test-"));
  const source = await createMigrationFixture(root);
  await convertSyntheticSchema15Fixture({ path: source, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  bundleDirectory = join(root, "bundle");
  await createSyntheticSplitBundle(join(root, "split"), bundleDirectory);
  template = await createDependencyGenerationFixture(root, "template");
  const absentRoot = join(root, "absent");
  await mkdir(absentRoot);
  const absentSource = await createMigrationFixture(absentRoot);
  const db = new Database(absentSource);
  try { db.exec("UPDATE source_snapshots SET status='superseded'"); } finally { db.close(); }
  await convertSyntheticSchema15Fixture({ path: absentSource, kind: "newly-generated-synthetic-schema-15-fixture" }, join(absentRoot, "split"));
  emptyHeadBundle = join(absentRoot, "bundle");
  await createSyntheticSplitBundle(join(absentRoot, "split"), emptyHeadBundle);
});
afterEach(() => { for (const db of connections.splice(0)) if (db.open) db.close(); });
afterAll(async () => {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-activation-test-"));
  await rm(root, { recursive: true, force: true });
});
function connect(handle: SyntheticActivationStore) {
  const db = openSyntheticActivationStore(handle);
  connections.push(db);
  return db;
}
async function setup(noHead = false) {
  const directory = join(root, `case-${sequence++}`);
  await mkdir(directory);
  const origin = noHead ? emptyHeadBundle : bundleDirectory;
  const handle = await createSyntheticActivationStore(origin, join(directory, "store"));
  const candidate = { ...template, generationId: "candidate", path: join(directory, "candidate.sqlite") };
  await copyFile(template.path, candidate.path);
  const inputs: SnapshotPreparationInputs = { bundleDirectory: origin, candidate, retained: [], historicalFallbackOrder: ["legacy-baseline"] };
  return { directory, handle, db: connect(handle), inputs, candidate };
}
async function ready(fixture: Awaited<ReturnType<typeof setup>>, name = "prepared") {
  return prepareSyntheticActivation(fixture.db, startSyntheticActivationJob(fixture.db), fixture.inputs, join(fixture.directory, name));
}
function corrupt(path: string) { return writeFile(path, "deliberately corrupt synthetic component"); }

it("captures current history/heads, registers immutable mappings and atomically switches bounded controls", async () => {
  const fixture = await setup();
  const { db, inputs } = fixture;
  const originalBundle = await validateSyntheticSplitBundle(inputs.bundleDirectory);
  const userHash = await sha256File(join(inputs.bundleDirectory, ...originalBundle.user.path.split("/")));
  db.exec("UPDATE inventory_lots SET quantity=4 WHERE id='new-lot'; UPDATE deck_heads SET active_version_id='v1'");
  const before = readSyntheticActivationState(db);
  const reference = readReferenceToken(db);
  const prepared = await ready(fixture);
  expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger'").get()).toEqual({ n: 143 });
  expect(readSyntheticActivationState(db)).toEqual(before);
  expect(prepared.prepared.snapshot.reference).toEqual(reference);
  expect(prepared.prepared.snapshot.inventory.copiedUserHeads.decks).toEqual([{ deckId: "deck", versionId: "v1" }]);
  expect(prepared.prepared.snapshot.inventory.scope).toBe("consistent-synthetic-read-transaction");
  expect(prepared.prepared.dependencies.mappings.some(mapping => mapping.reason === "original-art")).toBe(true);
  const changes = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const pending = await activateSyntheticCatalog(db, prepared.ready);
  expect((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n - changes).toBe(3);
  expect(pending.expected.activation).toMatchObject({ activeGenerationId: "candidate", previousGenerationId: "legacy-baseline",
    activeSetId: prepared.prepared.setId, previousSetId: before.activeSetId, activationSequence: "1", state: "pending-smoke" });
  expect(pending.expected.reference).toMatchObject({ referenceEpoch: reference.referenceEpoch, gateRevision: "1", gateState: "pending-smoke" });
  expect(() => db.exec("UPDATE inventory_lots SET quantity=5")).toThrow("gated");
  expect(() => readHealthySyntheticSelection(db)).toThrow("temporarily unavailable");
  const completed = await resolveSyntheticActivationSmoke(db, pending.expected);
  expect(completed.outcome).toBe("healthy");
  expect(readHealthySyntheticSelection(db).activation).toMatchObject({ activeGenerationId: "candidate", activationSequence: "2" });
  db.exec("UPDATE inventory_lots SET quantity=5 WHERE id='new-lot'");
  expect(BigInt(readReferenceToken(db).referenceEpoch)).toBe(BigInt(reference.referenceEpoch) + 1n);
  expect(await sha256File(join(inputs.bundleDirectory, ...originalBundle.user.path.split("/")))).toBe(userHash);
  expect(await validateSyntheticSplitBundle(inputs.bundleDirectory)).toEqual(originalBundle);
});
it.each(["before snapshot", "after snapshot", "before switch"])("rejects a concurrent writer %s", async stage => {
  const fixture = await setup();
  const writer = connect(fixture.handle);
  const before = readSyntheticActivationState(fixture.db);
  const pendingJob = startSyntheticActivationJob(fixture.db);
  if (stage === "before snapshot") writer.exec("UPDATE inventory_lots SET quantity=8");
  if (stage !== "before switch") {
    await expect(prepareSyntheticActivation(fixture.db, pendingJob, fixture.inputs, join(fixture.directory, "prepared"), hook => {
      if (hook === "after-snapshot" && stage === "after snapshot") writer.exec("UPDATE inventory_lots SET quantity=8");
    })).rejects.toThrow("Stale activation preparation");
  } else {
    const prepared = await prepareSyntheticActivation(fixture.db, pendingJob, fixture.inputs, join(fixture.directory, "prepared"));
    await expect(activateSyntheticCatalog(fixture.db, prepared.ready, hook => {
      if (hook === "after-validation") writer.exec("UPDATE inventory_lots SET quantity=8");
    })).rejects.toThrow("Stale activation switch");
  }
  expect(readSyntheticActivationState(fixture.db)).toEqual(before);
  expect(readReferenceToken(writer).gateState).toBe("healthy");
});
it("first activation works without a prior head and failed first smoke blocks instead of inventing fallback", async () => {
  const fixture = await setup(true);
  expect(readSyntheticActivationState(fixture.db).activeGenerationId).toBeNull();
  expect(() => readHealthySyntheticSelection(fixture.db)).toThrow("No synthetic catalog active");
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  expect(pending.expected.activation.previousGenerationId).toBeNull();
  await corrupt(fixture.candidate.path);
  const result = await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  expect(result.outcome).toBe("blocked");
  expect(result.expected.reference.gateState).toBe("blocked");
  expect(() => fixture.db.exec("INSERT INTO decks VALUES ('blocked','today',0)")).toThrow("gated");
});
it("completes successful first activation without a prior head", async () => {
  const fixture = await setup(true);
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  expect((await resolveSyntheticActivationSmoke(fixture.db, pending.expected)).outcome).toBe("healthy");
  expect(readHealthySyntheticSelection(fixture.db).activation.previousGenerationId).toBeNull();
});
it("restores the exact old head/set after failed pending smoke without rewinding user rows", async () => {
  const fixture = await setup();
  fixture.db.exec("UPDATE inventory_lots SET quantity=6");
  const before = readHealthySyntheticSelection(fixture.db);
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  await corrupt(fixture.candidate.path);
  const result = await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  expect(result.outcome).toBe("rolled-back");
  expect(result.expected.activation).toMatchObject({ activeGenerationId: before.activation.activeGenerationId,
    activeSetId: before.activation.activeSetId, previousGenerationId: "candidate", activationSequence: "2", state: "healthy" });
  expect(result.expected.reference.referenceEpoch).toBe(before.reference.referenceEpoch);
  expect(fixture.db.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 6 }, { quantity: 6 }]);
  expect(fixture.db.prepare("SELECT status FROM catalog_activation_jobs WHERE job_id=?").get(prepared.ready.jobId)).toEqual({ status: "rolled-back" });
  expect(cancelSyntheticActivationJob(fixture.db, prepared.ready).outcome).toBe("committed-rolled-back");
});
it("fails closed if both candidate and old component are unavailable", async () => {
  // Use a separately published origin bundle so other tests' legacy inputs remain unchanged.
  const fixture = await setup();
  const ownBundle = join(fixture.directory, "own-bundle");
  const manifest = await createSyntheticSplitBundle(join(root, "split"), ownBundle);
  fixture.handle = await createSyntheticActivationStore(ownBundle, join(fixture.directory, "own-store"));
  fixture.db = connect(fixture.handle);
  fixture.inputs.bundleDirectory = ownBundle;
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  await corrupt(fixture.candidate.path);
  await rm(join(ownBundle, ...manifest.catalogComponents[0]!.path.split("/")));
  expect((await resolveSyntheticActivationSmoke(fixture.db, pending.expected)).outcome).toBe("blocked");
});
it("forbids rollback after healthy dependent writes and preserves the new identities/user data", async () => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  fixture.db.exec("INSERT INTO catalog_oracle_identities VALUES ('new-dependency'); INSERT INTO decks VALUES ('after-healthy','today',0)");
  const expected = readHealthySyntheticSelection(fixture.db);
  await corrupt(fixture.candidate.path);
  const result = await resolveSyntheticActivationSmoke(fixture.db, expected);
  expect(result.outcome).toBe("blocked");
  expect(result.expected.activation.activeGenerationId).toBe("candidate");
  expect(result.expected.reference.referenceEpoch).toBe(expected.reference.referenceEpoch);
  expect(fixture.db.prepare("SELECT id FROM decks WHERE id='after-healthy'").get()).toEqual({ id: "after-healthy" });
  expect(fixture.db.prepare("SELECT oracle_id FROM catalog_oracle_identities WHERE oracle_id='new-dependency'").get())
    .toEqual({ oracle_id: "new-dependency" });
});
it("permits guarded rollback of a formerly healthy generation before any dependent writes", async () => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  const healthy = await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  await corrupt(fixture.candidate.path);
  expect((await resolveSyntheticActivationSmoke(fixture.db, healthy.expected)).outcome).toBe("rolled-back");
});
it.each(["preparing", "during preparation", "ready", "during validation"])("honors cancellation while %s", async stage => {
  const fixture = await setup();
  const initial = readSyntheticActivationState(fixture.db);
  const preparing = startSyntheticActivationJob(fixture.db);
  if (stage === "preparing") {
    expect(cancelSyntheticActivationJob(fixture.db, preparing).outcome).toBe("cancelled");
    await expect(prepareSyntheticActivation(fixture.db, preparing, fixture.inputs, join(fixture.directory, "prepared")))
      .rejects.toThrow("Stale activation job token");
  } else if (stage === "during preparation") {
    await expect(prepareSyntheticActivation(fixture.db, preparing, fixture.inputs, join(fixture.directory, "prepared"), hook => {
      if (hook === "after-snapshot") cancelSyntheticActivationJob(fixture.db, preparing);
    })).rejects.toThrow("Stale activation job token");
  } else {
    const prepared = await prepareSyntheticActivation(fixture.db, preparing, fixture.inputs, join(fixture.directory, "prepared"));
    if (stage === "ready") {
      cancelSyntheticActivationJob(fixture.db, prepared.ready);
      await expect(activateSyntheticCatalog(fixture.db, prepared.ready)).rejects.toThrow("Stale activation job token");
    } else await expect(activateSyntheticCatalog(fixture.db, prepared.ready, hook => {
      if (hook === "after-validation") cancelSyntheticActivationJob(fixture.db, prepared.ready);
    })).rejects.toThrow("Stale activation job token");
  }
  expect(readSyntheticActivationState(fixture.db)).toEqual(initial);
});
it("reports committed/recovered outcomes for late cancellation and rejects stale completion messages", async () => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  expect(cancelSyntheticActivationJob(fixture.db, pending.ticket).outcome).toBe("committed-pending-smoke");
  expect(cancelSyntheticActivationJob(fixture.db, prepared.ready).outcome).toBe("committed-pending-smoke");
  await expect(activateSyntheticCatalog(fixture.db, prepared.ready)).rejects.toThrow("Stale activation job token");
  const healthy = await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  expect(cancelSyntheticActivationJob(fixture.db, healthy.ticket).outcome).toBe("committed-healthy");
  expect(cancelSyntheticActivationJob(fixture.db, prepared.ready).outcome).toBe("committed-healthy");
  await expect(resolveSyntheticActivationSmoke(fixture.db, pending.expected)).rejects.toThrow("Stale smoke token");
});
it("serializes concurrent preparations and rejects a competing switch and duplicate smoke", async () => {
  const fixture = await setup();
  const other = connect(fixture.handle);
  const first = await ready(fixture, "first");
  const second = await prepareSyntheticActivation(other, startSyntheticActivationJob(other), fixture.inputs, join(fixture.directory, "second"));
  const pending = await activateSyntheticCatalog(fixture.db, first.ready);
  await expect(activateSyntheticCatalog(other, second.ready)).rejects.toThrow("Stale activation switch");
  const outcomes = await Promise.allSettled([resolveSyntheticActivationSmoke(fixture.db, pending.expected),
    resolveSyntheticActivationSmoke(other, pending.expected)]);
  expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
  const rejected = outcomes.find(outcome => outcome.status === "rejected");
  expect(rejected?.status === "rejected" && String(rejected.reason)).toContain("Stale smoke token");
});
it("keeps pending state across reopen and prevents direct SQL or the 5C helper reopening it", async () => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  fixture.db.close();
  const db = connect(fixture.handle);
  expect(readReferenceToken(db)).toEqual(pending.expected.reference);
  expect(() => openSyntheticEpochStore(fixture.handle.epochStore)).toThrow("Unclassified epoch-store table");
  expect(() => transitionSyntheticWriterGate(db, readReferenceToken(db), "healthy")).toThrow("coordinator owns writer gate");
  for (const sql of ["UPDATE catalog_activation_control SET state='healthy',activation_sequence=activation_sequence+1",
    "DELETE FROM catalog_activation_jobs", "UPDATE catalog_dependency_sets SET body_json='{}'",
    "INSERT OR REPLACE INTO catalog_activation_control SELECT * FROM catalog_activation_control"])
    expect(() => db.exec(sql)).toThrow("Protected activation record");
  expect((await resolveSyntheticActivationSmoke(db, pending.expected)).outcome).toBe("healthy");
});
it.each(["changed artifact", "changed component", "wrong job", "wrong revision"])("refuses %s before switching", async failure => {
  const fixture = await setup();
  const initial = readSyntheticActivationState(fixture.db);
  const prepared = await ready(fixture);
  if (failure === "changed artifact") await writeFile(join(fixture.directory, "prepared", activationPreparationFile), "{}");
  if (failure === "changed component") await corrupt(fixture.candidate.path);
  if (failure === "wrong job") prepared.ready.jobToken = "unknown";
  if (failure === "wrong revision") prepared.ready.revision = "99";
  await expect(activateSyntheticCatalog(fixture.db, prepared.ready)).rejects.toThrow();
  expect(readSyntheticActivationState(fixture.db)).toEqual(initial);
  expect(readReferenceToken(fixture.db).gateState).toBe("healthy");
});
it("rolls back injected pre-commit failure, excludes competing writes and leaves post-commit failure pending", async () => {
  const fixture = await setup();
  const writer = connect(fixture.handle);
  writer.pragma("busy_timeout=0");
  const prepared = await ready(fixture);
  const initial = readSyntheticActivationState(fixture.db);
  await expect(activateSyntheticCatalog(fixture.db, prepared.ready, stage => {
    if (stage === "before-switch-commit") {
      expect(() => writer.exec("UPDATE inventory_lots SET quantity=8")).toThrow(/locked/u);
      throw new Error("pre-commit fault");
    }
  })).rejects.toThrow("pre-commit fault");
  expect(readSyntheticActivationState(fixture.db)).toEqual(initial);
  expect(readReferenceToken(fixture.db).gateState).toBe("healthy");
  await expect(activateSyntheticCatalog(fixture.db, prepared.ready, stage => {
    if (stage === "after-switch-commit") throw new Error("post-commit fault");
  })).rejects.toThrow("post-commit fault");
  expect(readSyntheticActivationState(writer).state).toBe("pending-smoke");
  expect(() => writer.exec("UPDATE inventory_lots SET quantity=8")).toThrow("gated");
});
it("rejects smoke races and leaves a failed smoke commit pending for retry", async () => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  await expect(resolveSyntheticActivationSmoke(fixture.db, pending.expected, stage => {
    if (stage === "before-smoke-commit") throw new Error("smoke commit fault");
  })).rejects.toThrow("smoke commit fault");
  expect(readSyntheticActivationState(fixture.db)).toEqual(pending.expected.activation);
  expect((await resolveSyntheticActivationSmoke(fixture.db, pending.expected)).outcome).toBe("healthy");
});
it("refuses activation sequence exhaustion without changing heads, jobs or gates", async () => {
  const fixture = await setup();
  const db = fixture.db;
  const guards = ["activation_v1_sequence", "activation_v1_catalog_activation_control_update"].map(name =>
    db.prepare("SELECT name,sql FROM sqlite_master WHERE name=?").get(name) as { name: string; sql: string });
  for (const guard of guards) db.exec(`DROP TRIGGER ${guard.name}`);
  db.prepare("UPDATE catalog_activation_control SET activation_sequence=?").run(maximumReferenceEpoch);
  for (const guard of guards) db.exec(guard.sql);
  const prepared = await ready(fixture);
  const initial = readSyntheticActivationState(db);
  await expect(activateSyntheticCatalog(db, prepared.ready)).rejects.toThrow("Activation sequence capacity exhausted");
  expect(readSyntheticActivationState(db)).toEqual(initial);
  expect(readReferenceToken(db).gateState).toBe("healthy");
});
it.each(["before-switch-commit", "after-switch-commit", "before-smoke-commit", "after-smoke-commit"] as const)("recovers a fresh process interruption at %s", async stage => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  fixture.db.close();
  const moduleUrl = new URL("./catalog-activation-coordinator.ts", import.meta.url).href;
  const code = `import {openSyntheticActivationStore,activateSyntheticCatalog,resolveSyntheticActivationSmoke} from ${JSON.stringify(moduleUrl)};
    const db=openSyntheticActivationStore(JSON.parse(process.argv[1]));
    const hook=stage=>{if(stage===process.argv[3])process.exit(77)};
    const pending=await activateSyntheticCatalog(db,JSON.parse(process.argv[2]),hook);
    await resolveSyntheticActivationSmoke(db,pending.expected,hook);
    process.exit(1);`;
  await expect(runFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code,
    JSON.stringify(fixture.handle), JSON.stringify(prepared.ready), stage], { timeout: 15000 }))
    .rejects.toMatchObject({ code: 77 });
  const reopened = connect(fixture.handle);
  expect(readSyntheticActivationState(reopened).state).toBe(stage === "before-switch-commit" || stage === "after-smoke-commit" ? "healthy" : "pending-smoke");
  if (stage === "before-switch-commit") {
    const pending = await activateSyntheticCatalog(reopened, prepared.ready);
    expect((await resolveSyntheticActivationSmoke(reopened, pending.expected)).outcome).toBe("healthy");
  } else if (stage !== "after-smoke-commit") {
    expect(() => reopened.exec("UPDATE inventory_lots SET quantity=9")).toThrow("gated");
    const expected = { reference: readReferenceToken(reopened), activation: readSyntheticActivationState(reopened) };
    expect((await resolveSyntheticActivationSmoke(reopened, expected)).outcome).toBe("healthy");
  } else {
    reopened.exec("INSERT INTO decks VALUES ('after-restart','today',0)");
    expect(readHealthySyntheticSelection(reopened).activation.activeGenerationId).toBe("candidate");
  }
});
it("retains earlier generations and exact price/art/profile closure across a second activation", async () => {
  const fixture = await setup();
  const first = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, first.ready);
  await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  const next = { ...fixture.candidate, generationId: "next", path: join(fixture.directory, "next.sqlite") };
  await copyFile(fixture.candidate.path, next.path);
  const inputs = { ...fixture.inputs, candidate: next };
  const preparing = startSyntheticActivationJob(fixture.db);
  await expect(prepareSyntheticActivation(fixture.db, preparing, inputs, join(fixture.directory, "dropped")))
    .rejects.toThrow("drops or relabels retained generation");
  const prepared = await prepareSyntheticActivation(fixture.db, preparing,
    { ...inputs, retained: [fixture.candidate], historicalFallbackOrder: ["candidate", "legacy-baseline"] }, join(fixture.directory, "next-set"));
  expect(prepared.prepared.dependencies.retainedGenerationIds).toEqual(["candidate", "legacy-baseline", "next"]);
  expect(prepared.prepared.dependencies.priceRetention).toHaveLength(3);
  const second = await activateSyntheticCatalog(fixture.db, prepared.ready);
  await corrupt(next.path);
  expect((await resolveSyntheticActivationSmoke(fixture.db, second.expected)).outcome).toBe("rolled-back");
  expect(readHealthySyntheticSelection(fixture.db).activation.activeSetId).toBe(first.prepared.setId);
});

it("blocks fallback when an old set lacks a newly referenced identity even without post-switch writes", async () => {
  const fixture = await setup();
  const enhanced = await createDependencyGenerationFixture(fixture.directory, "enhanced", records => [
    ...records, { ...records[0], id: "20000000-0000-4000-8000-000000000099" },
  ]);
  fixture.candidate = enhanced;
  fixture.inputs.candidate = enhanced;
  const first = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, first.ready);
  await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  fixture.db.prepare(`INSERT INTO catalog_printing_identities VALUES (?,?,'known',NULL)`)
    .run("20000000-0000-4000-8000-000000000099", "10000000-0000-4000-8000-000000000001");
  const next = { ...enhanced, generationId: "next", path: join(fixture.directory, "next.sqlite") };
  await copyFile(enhanced.path, next.path);
  const prepared = await prepareSyntheticActivation(fixture.db, startSyntheticActivationJob(fixture.db),
    { ...fixture.inputs, candidate: next, retained: [enhanced], historicalFallbackOrder: ["enhanced", "legacy-baseline"] },
    join(fixture.directory, "next-set"));
  const second = await activateSyntheticCatalog(fixture.db, prepared.ready);
  await corrupt(next.path);
  const result = await resolveSyntheticActivationSmoke(fixture.db, second.expected);
  expect(result.outcome).toBe("blocked");
  expect(result.expected.reference.referenceEpoch).toBe(second.expected.activation.switchedEpoch);
  expect(result.expected.activation.activeGenerationId).toBe("next");
});
it("treats repeated successful healthy smoke as a read-only check", async () => {
  const fixture = await setup();
  const prepared = await ready(fixture);
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  const healthy = await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  const again = await resolveSyntheticActivationSmoke(fixture.db, healthy.expected);
  expect(again).toEqual(healthy);
});
it("fails closed for an unavailable bootstrap legacy head after dependent writes", async () => {
  const fixture = await setup();
  const ownBundle = join(fixture.directory, "own-bundle");
  const manifest = await createSyntheticSplitBundle(join(root, "split"), ownBundle);
  const handle = await createSyntheticActivationStore(ownBundle, join(fixture.directory, "own-store"));
  const db = connect(handle);
  db.exec("UPDATE inventory_lots SET quantity=7");
  const expected = readHealthySyntheticSelection(db);
  await rm(join(ownBundle, ...manifest.catalogComponents[0]!.path.split("/")));
  expect((await resolveSyntheticActivationSmoke(db, expected)).outcome).toBe("blocked");
  expect(db.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 7 }, { quantity: 7 }]);
});
it.each(["missing trigger", "changed table", "unknown index", "gate mismatch"])("rejects %s on activation reopen", async failure => {
  const fixture = await setup();
  if (failure === "missing trigger") fixture.db.exec("DROP TRIGGER activation_v1_writer_gate");
  if (failure === "changed table") fixture.db.exec("ALTER TABLE catalog_activation_jobs ADD COLUMN unclassified TEXT");
  if (failure === "unknown index") fixture.db.exec("CREATE INDEX unclassified ON catalog_dependency_sets(generation_id)");
  if (failure === "gate mismatch") {
    fixture.db.exec("DROP TRIGGER epoch_v1_control_update; DROP TRIGGER activation_v1_writer_gate");
    fixture.db.exec("UPDATE catalog_reference_control SET gate_state='blocked'");
  }
  expect(() => openSyntheticActivationStore(fixture.handle)).toThrow();
});
it("rolls back registration on exhausted job revision and rejects overwrite/empty candidates", async () => {
  const fixture = await setup();
  const preparing = startSyntheticActivationJob(fixture.db);
  const guards = ["activation_v1_job_revision", "activation_v1_catalog_activation_jobs_update"].map(name =>
    fixture.db.prepare("SELECT name,sql FROM sqlite_master WHERE name=?").get(name) as { name: string; sql: string });
  for (const guard of guards) fixture.db.exec(`DROP TRIGGER ${guard.name}`);
  fixture.db.prepare("UPDATE catalog_activation_jobs SET revision=? WHERE job_id=?").run(maximumReferenceEpoch, preparing.jobId);
  for (const guard of guards) fixture.db.exec(guard.sql);
  preparing.revision = maximumReferenceEpoch.toString();
  await expect(prepareSyntheticActivation(fixture.db, preparing, fixture.inputs, join(fixture.directory, "prepared")))
    .rejects.toThrow("Invalid job revision");
  expect(fixture.db.prepare("SELECT count(*) AS n FROM catalog_dependency_sets").get()).toEqual({ n: 1 });
  await expect(prepareSyntheticActivation(fixture.db, preparing, { ...fixture.inputs, candidate: null }, join(fixture.directory, "empty")))
    .rejects.toThrow("requires a synthetic candidate");
  await expect(createSyntheticActivationStore(bundleDirectory, join(fixture.directory, "store"))).rejects.toMatchObject({ code: "EEXIST" });
});
it("reserves gate capacity for smoke/recovery and refuses a stale token from another store", async () => {
  const fixture = await setup();
  const before = readReferenceToken(fixture.db);
  const guards = ["epoch_v1_control_update", "activation_v1_writer_gate"].map(name =>
    fixture.db.prepare("SELECT name,sql FROM sqlite_master WHERE name=?").get(name) as { name: string; sql: string });
  for (const guard of guards) fixture.db.exec(`DROP TRIGGER ${guard.name}`);
  fixture.db.prepare("UPDATE catalog_reference_control SET gate_revision=?").run(maximumReferenceEpoch - 2n);
  for (const guard of guards) fixture.db.exec(guard.sql);
  const prepared = await ready(fixture);
  const state = readSyntheticActivationState(fixture.db);
  await expect(activateSyntheticCatalog(fixture.db, prepared.ready)).rejects.toThrow("Writer gate capacity exhausted");
  expect(readSyntheticActivationState(fixture.db)).toEqual(state);
  expect(readReferenceToken(fixture.db).referenceEpoch).toBe(before.referenceEpoch);
  const other = await setup();
  await expect(activateSyntheticCatalog(other.db, prepared.ready)).rejects.toThrow("Stale activation job token");
});
