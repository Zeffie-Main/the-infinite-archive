// Authored IA-85 1/2/5-component rename scaling profile. Uses the genuine
// production fixture, four independently sealed candidates, real activation and
// guarded reader/writer calls. No private data, live API/UI, provider or cache.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { type CatalogReadLease, prepareNamedCollectionRenameUserWrite } from "@mtg-tool/data";
import { canonicalNamedCollectionNameKey } from "@mtg-tool/shared";
import { readProductionApplicationHandle } from "../../../packages/data/scripts/catalog-production-application.js";
import {
  closeProductionStores,
  createNamedCollectionFixture,
  type NamedCollectionFixture,
  namedCollectionFixtureSnapshotOf,
  namedCollectionFixtureSourceStateOf,
} from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { openDatabase } from "../../../packages/data/src/database.js";
import { openImmutableCatalog } from "../../../packages/data/src/catalog-verified-files.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
} from "../../../packages/data/src/catalog-production-composition-read-store.js";
import { buildCompositionProfile, type ActivatedScenario, type ScalingScenario } from "./rename-scaling-composition.js";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const fixtureBudgetBytes = 64 * 1024 ** 2;
const summaryBudgetBytes = 32 * 1024;
const logBudgetBytes = 512 * 1024;
const workdirBudgetBytes = 8 * 1024 ** 2;
const requestedCandidatePrintings = Number(process.env.IA85_CANDIDATE_PRINTINGS ?? "100");
assert(
  Number.isInteger(requestedCandidatePrintings) && [100, 500].includes(requestedCandidatePrintings),
  "IA85_CANDIDATE_PRINTINGS must be 100 or 500",
);
const runLabel = process.env.IA85_RUN_LABEL;
if (runLabel !== undefined) {
  assert(
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runLabel),
    "IA85_RUN_LABEL must be a safe basename: 1-64 letters, digits, underscores or hyphens, starting with a letter or digit",
  );
}
// Opt-in complete-path mode lives in its own helper so the verified r2/r3
// default output, method and paths stay unchanged.
const completePathMode = process.env.IA85_COMPLETE_PATH === "1";
if (completePathMode) {
  assert(runLabel !== undefined, "IA85_COMPLETE_PATH requires IA85_RUN_LABEL for fresh output paths");
  assert(
    requestedCandidatePrintings === 100,
    "IA85_COMPLETE_PATH uses the 100-candidate authored larger-holdings profile",
  );
}
const profileSuffix = [
  requestedCandidatePrintings === 100 ? "" : `-${requestedCandidatePrintings}`,
  runLabel === undefined ? "" : `-${runLabel}`,
].join("");
const summaryPath = join(projectRoot, `.local/workers/phase1-20261018/rename-scaling${profileSuffix}-summary.json`);
const sampleLogPath = join(projectRoot, `.local/workers/phase1-20261018/rename-scaling${profileSuffix}-samples.jsonl`);
const sourceLabels = [
  ["collectionA", "nsA"],
  ["collectionB", "nsB"],
  ["manual", "manualNamespace"],
  ["originalImport", "originalImportNamespace"],
] as const;
const stageNames = [
  "write-preparation",
  "write-reference-pins",
  "write-mapping-resolver",
  "write-transaction",
  "write-postcheck",
] as const;
type StageName = (typeof stageNames)[number];
type StageValues = Partial<Record<StageName, number[]>>;
const readerStageNames = ["components", "reference-capture", "reference-mapping", "projection"] as const;
type ReaderStageName = (typeof readerStageNames)[number];
type ReaderStageValues = Partial<Record<ReaderStageName, number[]>>;
interface AcquireObservation {
  totalMs: number;
  cache: "hit" | "miss";
  validationDelta: number;
  stages: Record<ReaderStageName, number | null>;
  referenceEpoch: string;
  generations: number;
}
interface AcquireMeasurement {
  lease: CatalogReadLease;
  observation: AcquireObservation;
}
interface Sample {
  scenario: string;
  members: number;
  activeSetId: string | null;
  kind: string;
  warm: boolean;
  target: string;
  expected: string;
  result: string;
  totalMs: number;
  httpLike: {
    beforeAcquire: AcquireObservation;
    beforeQueryMs: number;
    applyAcquire: AcquireObservation;
    writerApplyMs: number;
    afterAcquire: AcquireObservation;
    afterQueryMs: number;
    totalMs: number;
  };
  stages: Record<string, number | null>;
  compositionMembers: number;
  compositionPins: number;
  referenceOrigins: number;
  changedTables: string[];
  referenceEpochDelta: bigint;
  displayName: string;
  updatedAt: string;
  sourceStateUnchanged: boolean;
  rowUnchanged: boolean;
}

interface ArtifactLifecycle {
  readonly projectRoot: string;
  beginArtifact(input: {
    root: string;
    path: string;
    kind: string;
    group: string;
    gates: string[];
    adoptEmpty: boolean;
    lifecycle: {
      ownerTicket: string;
      producer: string;
      purpose: string;
      byteBudget: number;
      releaseWhen: "producer-closed";
    };
  }): Promise<{ id: string }>;
  finishArtifact(
    root: string,
    id: string,
    status: "passed" | "failed",
  ): Promise<{ state?: string; status?: string; bytes?: number; path?: string }>;
  maintainArtifacts(root: string): Promise<{
    error?: string;
    trash?: string;
    batch?: string;
    results?: Array<{ id?: string; action?: string; destination?: string; bytes?: number; reason?: string }>;
  }>;
  artifactStatus(root: string): Promise<{
    entries: Array<{
      id: string;
      state?: string;
      status?: string;
      bytes?: number;
      path?: string;
      destination?: string;
      batch?: string;
    }>;
  }>;
}

interface NamedRow {
  id: string;
  source_namespace: string;
  display_name: string;
  name_key: string;
  created_at: string;
  updated_at: string;
  source_kind: string;
}

interface Inspection {
  snapshot: ReturnType<typeof namedCollectionFixtureSnapshotOf>;
  row: NamedRow;
  sources: Record<string, { head: string | null; batches: number; snapshots: number; lots: number; digest: string }>;
  compositionMembers: number;
  compositionPins: number;
  referenceOrigins: number;
}

let fixture: NamedCollectionFixture | undefined;
let artifact: { id: string } | undefined;
let reader: Awaited<ReturnType<typeof openProductionCompositionReadStore>> | undefined;
let writer: ReturnType<typeof openProductionCompositionWriteStore> | undefined;
let activationDb: ReturnType<typeof openDatabase> | undefined;
let composition: Awaited<ReturnType<typeof buildCompositionProfile>> | undefined;
let fixtureStoresClosed = false;
let activeStages: StageValues | undefined;
let activeReaderStages: ReaderStageValues | undefined;
let inventoryValidations = 0;
let activeScenario: ScalingScenario | undefined;
let scenarioActivation: ActivatedScenario | undefined;
let nowMillis = Date.parse("2026-10-18T12:00:00.000Z");
let profilePassed = false;
let lifecyclePassed = true;
let failure: Error | undefined;
let acquisitions = 0;
let releases = 0;
const heldLeases = new Set<CatalogReadLease>();
const sampleLog: Sample[] = [];
const lifecycle = (await import("../../../scripts/artifacts.mjs" as string)) as ArtifactLifecycle;
const report: Record<string, unknown> = {
  format: "ia85-authored-rename-scaling-profile-v1",
  generatedAt: new Date().toISOString(),
  ownerTicket: "IA-85",
  currentNeed: "Separate 1/2/5-component composition and reader-acquisition cost from the rename metadata write path",
  smallestForm: "This compact summary plus a bounded sample log; authored fixture handed to managed quarantine",
  byteBudget: {
    fixture: fixtureBudgetBytes,
    summary: summaryBudgetBytes,
    logs: logBudgetBytes,
    workdir: workdirBudgetBytes,
  },
  releaseEvent: "producer-closed; managed quarantine after Main consumes the compact summary",
  logPurpose: "Bounded IA-85 profile observations for Main review; release after compact summary is consumed.",
  summaryPath: relative(projectRoot, summaryPath).replaceAll("\\", "/"),
  sampleLogPath: relative(projectRoot, sampleLogPath).replaceAll("\\", "/"),
  priorSummary: ".local/workers/phase1-20261018/rename-stage-summary.json",
  priorOverbudgetSummary: ".local/workers/phase1-20261018/rename-stage-overbudget-summary.json",
  candidatePrintings: requestedCandidatePrintings,
  runLabel: runLabel ?? null,
  pinPolicy:
    "Composition reference pins/origins remain zero because no new candidate-only user reference is introduced; no fabricated pins.",
  setup: {
    description:
      "Authored fixture, four sealed candidates, legacy receipt, real activation prepare/switch/smoke, observed store opening and warm-up are outside timed spans.",
    timed: false,
  },
};
const samples: Sample[] = [];
const hashFile = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
async function assertAbsent(path: string) {
  try {
    await lstat(path);
    throw new Error(`Refusing to overwrite prior evidence: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
if (!completePathMode) {
  await mkdir(dirname(summaryPath), { recursive: true });
  await assertAbsent(summaryPath);
  await assertAbsent(sampleLogPath);
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize = (value: string) => value.trim().normalize("NFC");
const epoch = (value: string) => BigInt(value);

function observeStage(stage: StageName, milliseconds: number) {
  if (!activeStages) return;
  (activeStages[stage] ??= []).push(milliseconds);
}

function observeReaderStage(stage: ReaderStageName, milliseconds: number) {
  if (!activeReaderStages) return;
  (activeReaderStages[stage] ??= []).push(milliseconds);
}

function stageValue(stages: StageValues | undefined, name: StageName): number | null {
  const value = stages?.[name]?.[0];
  return value === undefined ? null : Number(value.toFixed(3));
}

function readerStageValue(stages: ReaderStageValues | undefined, name: ReaderStageName): number | null {
  const value = stages?.[name]?.[0];
  return value === undefined ? null : Number(value.toFixed(3));
}

async function acquire(): Promise<CatalogReadLease> {
  const lease = await reader!.acquire();
  acquisitions += 1;
  heldLeases.add(lease);
  const original = lease.release.bind(lease);
  let released = false;
  lease.release = () => {
    if (released) return;
    released = true;
    releases += 1;
    heldLeases.delete(lease);
    original();
  };
  return lease;
}

async function acquireMeasured(): Promise<AcquireMeasurement> {
  const validationsBefore = inventoryValidations;
  activeReaderStages = {};
  const started = performance.now();
  let lease: CatalogReadLease | undefined;
  let observation: AcquireObservation | undefined;
  try {
    lease = await acquire();
  } finally {
    const totalMs = performance.now() - started;
    const stages = activeReaderStages;
    activeReaderStages = undefined;
    const validationDelta = inventoryValidations - validationsBefore;
    if (lease) {
      observation = {
        totalMs: Number(totalMs.toFixed(3)),
        cache: validationDelta > 0 ? "miss" : "hit",
        validationDelta,
        stages: Object.fromEntries(
          readerStageNames.map((name) => [name, readerStageValue(stages, name)]),
        ) as AcquireObservation["stages"],
        referenceEpoch: lease.referenceEpoch,
        generations: lease.retainedGenerationIds?.length ?? 1,
      };
    }
  }
  assert(lease, "Measured reader acquisition returned no lease");
  assert(observation, "Measured reader acquisition produced no observation");
  return { lease, observation };
}

function readDestinations(connection: CatalogReadLease["connection"]) {
  return connection.sqlite
    .prepare(
      `SELECT n.id,n.display_name,n.name_key,s.source_kind
         FROM named_collections n JOIN collection_sources s ON s.namespace=n.source_namespace
        ORDER BY n.id`,
    )
    .all() as Array<{ id: string; display_name: string; name_key: string; source_kind: string }>;
}

async function inspect(connection: CatalogReadLease["connection"]): Promise<Inspection> {
  const active = fixture!;
  const snapshot = namedCollectionFixtureSnapshotOf(connection);
  const row = connection.sqlite
    .prepare(
      `SELECT n.id,n.source_namespace,n.display_name,n.name_key,n.created_at,n.updated_at,s.source_kind
         FROM named_collections n JOIN collection_sources s ON s.namespace=n.source_namespace
        WHERE n.id=?`,
    )
    .get(active.ids.idA) as NamedRow;
  const activeSetId = connection.sqlite
    .prepare("SELECT active_set_id FROM catalog_activation_control WHERE id=1")
    .pluck()
    .get() as string;
  const compositionJson = connection.sqlite
    .prepare("SELECT composition_json FROM catalog_set_compositions WHERE set_id=?")
    .pluck()
    .get(activeSetId) as string;
  const composition = JSON.parse(compositionJson) as {
    members: unknown[];
    referencePins: unknown[];
  };
  const referenceOrigins = connection.sqlite
    .prepare("SELECT count(*) FROM catalog_reference_origins")
    .pluck()
    .get() as number;
  const sources: Inspection["sources"] = {};
  for (const [label, key] of sourceLabels) {
    const state = namedCollectionFixtureSourceStateOf(connection, active.ids[key]);
    sources[label] = {
      head: state.head,
      batches: state.batches.length,
      snapshots: state.snapshots.length,
      lots: state.lots.length,
      digest: digest(state),
    };
  }
  return {
    snapshot,
    row,
    sources,
    compositionMembers: composition.members.length,
    compositionPins: composition.referencePins.length,
    referenceOrigins,
  };
}

function changedTables(before: Inspection, after: Inspection): string[] {
  const names = new Set([...Object.keys(before.snapshot.digests), ...Object.keys(after.snapshot.digests)]);
  return [...names]
    .filter((name) => JSON.stringify(before.snapshot.digests[name]) !== JSON.stringify(after.snapshot.digests[name]))
    .sort();
}

function assertSourcePreservation(before: Inspection, after: Inspection) {
  assert.deepEqual(after.sources, before.sources, "Collection source holdings/head/lot/history changed");
  assert.equal(after.snapshot.sequences, before.snapshot.sequences, "User sequences changed");
  assert.deepEqual(after.snapshot.activation.head, before.snapshot.activation.head, "Activation head changed");
  assert.equal(after.snapshot.reference.gateRevision, before.snapshot.reference.gateRevision, "Gate revision changed");
}

function assertRealRename(before: Inspection, after: Inspection, target: string, updatedAt: string, tables: string[]) {
  assert.deepEqual(tables, ["catalog_reference_control", "named_collections"], "Unexpected real-rename tables");
  assert.equal(
    epoch(after.snapshot.reference.referenceEpoch) - epoch(before.snapshot.reference.referenceEpoch),
    1n,
    "Real rename must advance the reference epoch once",
  );
  assert.equal(after.row.id, before.row.id);
  assert.equal(after.row.source_namespace, before.row.source_namespace);
  assert.equal(after.row.created_at, before.row.created_at);
  assert.equal(after.row.source_kind, before.row.source_kind);
  assert.equal(after.row.display_name, target);
  assert.equal(after.row.name_key, canonicalNamedCollectionNameKey(target));
  assert.equal(after.row.updated_at, updatedAt);
  assertSourcePreservation(before, after);
}

function assertUnchanged(before: Inspection, after: Inspection) {
  assert.deepEqual(after.snapshot, before.snapshot, "No-op/refusal changed user or control state");
  assert.deepEqual(after.row, before.row, "No-op/refusal changed the collection row");
  assertSourcePreservation(before, after);
}

// Compact grouped statistics: count/median/min/max as one string, so the
// pretty-printed summary stays within its 32 KiB budget without dropping groups.
function compactStats(values: Array<number | null | undefined>): string | null {
  const finite = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((left, right) => left - right);
  const median =
    sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) / 2]!
      : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  return [
    sorted.length,
    Number(median.toFixed(3)),
    Number(sorted[0]!.toFixed(3)),
    Number(sorted.at(-1)!.toFixed(3)),
  ].join("/");
}

async function run(kind: string, warm: boolean, target: string, expected: string, writes: boolean) {
  const active = fixture!;
  const scenario = activeScenario!;
  nowMillis += 1000;
  const updatedAt = new Date(nowMillis).toISOString();
  const beforeAcquisition = await acquireMeasured();
  assert.equal(beforeAcquisition.observation.generations, scenario.members, "Before lease generation count changed");
  const beforeQueryStarted = performance.now();
  const beforeDestinations = readDestinations(beforeAcquisition.lease.connection);
  const beforeQueryMs = performance.now() - beforeQueryStarted;
  const before = await inspect(beforeAcquisition.lease.connection);
  beforeAcquisition.lease.release();
  assert.equal(before.compositionMembers, scenario.members, `${scenario.name}: before member count changed`);
  const applyAcquisition = await acquireMeasured();
  const plan = prepareNamedCollectionRenameUserWrite(applyAcquisition.lease.connection, {
    collectionId: active.ids.idA,
    displayName: target,
    expectedDisplayName: expected,
    renamedAt: updatedAt,
  });
  activeStages = {};
  const started = performance.now();
  let applied: { state?: string } | undefined;
  let writeError: unknown;
  try {
    applied = (await writer!.apply(applyAcquisition.lease, plan)) as { state?: string };
  } catch (error) {
    writeError = error;
  } finally {
    const totalMs = performance.now() - started;
    const stages = activeStages;
    activeStages = undefined;
    applyAcquisition.lease.release();
    const afterAcquisition = await acquireMeasured();
    const afterQueryStarted = performance.now();
    const afterDestinations = readDestinations(afterAcquisition.lease.connection);
    const afterQueryMs = performance.now() - afterQueryStarted;
    const after = await inspect(afterAcquisition.lease.connection);
    afterAcquisition.lease.release();
    const tables = changedTables(before, after);
    if (writes) {
      assert.equal(writeError, undefined, `${kind}: ${String(writeError)}`);
      assert.equal(applied?.state, "renamed");
      assertRealRename(before, after, normalize(target), updatedAt, tables);
    } else if (kind === "no-op") {
      assert.equal(writeError, undefined, `${kind}: ${String(writeError)}`);
      assert.equal(applied?.state, "no-op");
      assertUnchanged(before, after);
    } else {
      const refusal = writeError as { status?: number; code?: string } | undefined;
      const expectedCode = kind === "collision" ? "named-collection-name-collision" : "named-collection-name-stale";
      assert(
        refusal?.status === 409 || refusal?.code === expectedCode,
        `${kind} expected ${expectedCode}; got ${JSON.stringify(refusal)}`,
      );
      assertUnchanged(before, after);
    }
    assert.equal(after.compositionMembers, scenario.members, `${scenario.name}: after member count changed`);
    assert.equal(after.compositionPins, before.compositionPins);
    assert.equal(after.referenceOrigins, before.referenceOrigins);
    if (writes) {
      assert.equal(afterDestinations.length, beforeDestinations.length);
      const changed = afterDestinations.filter(
        (row, index) => JSON.stringify(row) !== JSON.stringify(beforeDestinations[index]),
      );
      assert.equal(changed.length, 1, `${scenario.name}: expected one destination change`);
      assert.equal(changed[0]!.id, active.ids.idA);
    } else assert.deepEqual(afterDestinations, beforeDestinations, `${kind}: destinations changed`);
    const httpLike = {
      beforeAcquire: beforeAcquisition.observation,
      beforeQueryMs: Number(beforeQueryMs.toFixed(3)),
      applyAcquire: applyAcquisition.observation,
      writerApplyMs: Number(totalMs.toFixed(3)),
      afterAcquire: afterAcquisition.observation,
      afterQueryMs: Number(afterQueryMs.toFixed(3)),
      totalMs: Number(
        (
          beforeAcquisition.observation.totalMs +
          beforeQueryMs +
          applyAcquisition.observation.totalMs +
          totalMs +
          afterAcquisition.observation.totalMs +
          afterQueryMs
        ).toFixed(3),
      ),
    };
    const sample = {
      scenario: scenario.name,
      members: scenario.members,
      activeSetId: scenarioActivation?.setId ?? null,
      kind,
      warm,
      target,
      expected,
      result:
        kind === "no-op"
          ? "no-op"
          : kind === "stale-name"
            ? "stale-name"
            : kind === "collision"
              ? "collision"
              : "renamed",
      totalMs: Number(totalMs.toFixed(3)),
      httpLike,
      stages: Object.fromEntries(stageNames.map((name) => [name, stageValue(stages, name)])),
      compositionMembers: before.compositionMembers,
      compositionPins: before.compositionPins,
      referenceOrigins: before.referenceOrigins,
      changedTables: tables,
      referenceEpochDelta:
        epoch(after.snapshot.reference.referenceEpoch) - epoch(before.snapshot.reference.referenceEpoch),
      displayName: after.row.display_name,
      updatedAt: after.row.updated_at,
      sourceStateUnchanged: true,
      rowUnchanged: !writes,
    };
    samples.push(sample);
    sampleLog.push(sample);
  }
}

async function runDefaultScalingProfile() {
  try {
    fixture = await createNamedCollectionFixture({
      comparisonPrintings: 500,
      onCreated: async (root) => {
        artifact = await lifecycle.beginArtifact({
          root: projectRoot,
          path: root,
          kind: "runtime-proof",
          group: `IA85-rename-scaling-${requestedCandidatePrintings}${runLabel === undefined ? "" : `-${runLabel}`}`,
          gates: [],
          adoptEmpty: true,
          lifecycle: {
            ownerTicket: "IA-85",
            producer: "apps/api/scripts/rename-profile-benchmark.ts",
            purpose: "Measure authored 1/2/5-component rename and reader-acquisition scaling",
            byteBudget: fixtureBudgetBytes,
            releaseWhen: "producer-closed",
          },
        });
      },
    });
    closeProductionStores(fixture.stores);
    fixtureStoresClosed = true;
    const handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    const options = {
      ...handle,
      onPerformanceStage: (stage: string, milliseconds: number) => {
        if ((stageNames as readonly string[]).includes(stage)) observeStage(stage as StageName, milliseconds);
        if ((readerStageNames as readonly string[]).includes(stage))
          observeReaderStage(stage as ReaderStageName, milliseconds);
      },
      onInventoryValidation: () => {
        inventoryValidations += 1;
      },
    };
    activationDb = openDatabase(handle.userPath, { fileMustExist: true });
    composition = await buildCompositionProfile({
      fixtureRoot: fixture.root,
      userRoot: dirname(handle.userPath),
      handle,
      activation: activationDb.sqlite,
      candidatePrintings: requestedCandidatePrintings,
      readLegacySourceSnapshotId: (legacyLease) => {
        const catalog = openImmutableCatalog(legacyLease);
        try {
          return String(
            catalog.sqlite
              .prepare(
                "SELECT source_snapshot_id FROM legacy_catalog_heads WHERE provider='scryfall' AND feed='all_cards'",
              )
              .pluck()
              .get(),
          );
        } finally {
          catalog.close();
        }
      },
    });
    report.fixture = { artifactId: artifact?.id ?? null, budgetBytes: fixtureBudgetBytes };
    report.compositionPlan = {
      candidatePrintings: composition.candidatePrintings,
      candidates: composition.candidates.map((candidate) => ({
        generationId: candidate.generationId,
        sourceSnapshotId: candidate.build.manifest.source.snapshotId,
        archiveBytes: candidate.archiveBytes,
        sealedBytes: candidate.build.manifest.sizeBytes,
        directoryBytes: candidate.directoryBytes,
        manifestSha256: candidate.build.manifest.sha256,
      })),
      legacy: {
        sourceSnapshotId: composition.legacy.sourceSnapshotId,
        bytes: composition.legacy.receipt.identity.sizeBytes,
        sha256: composition.legacy.receipt.identity.sha256,
      },
    };

    const profile = composition;
    assert(profile, "Composition profile was not built");
    const scenarioResults: Array<Record<string, unknown>> = [];
    for (const scenario of profile.scenarios) {
      const acquisitionsBefore = acquisitions;
      const releasesBefore = releases;
      activeScenario = scenario;
      activeStages = undefined;
      activeReaderStages = undefined;
      inventoryValidations = 0;
      const activated = profile.activate(scenario);
      scenarioActivation = activated;
      reader = await openProductionCompositionReadStore(options);
      writer = openProductionCompositionWriteStore(options);
      inventoryValidations = 0;
      const scenarioBaselineLease = await acquire();
      const scenarioBaseline = await inspect(scenarioBaselineLease.connection);
      scenarioBaselineLease.release();
      const baselineReferenceEpoch = scenarioBaseline.snapshot.reference.referenceEpoch;
      assert.equal(scenarioBaseline.compositionMembers, scenario.members);
      assert.equal(scenarioBaseline.compositionPins, 0, "Composition pins must remain genuinely zero");
      assert.equal(scenarioBaseline.referenceOrigins, 0, "Reference origins must remain genuinely zero");
      let current = scenarioBaseline.row.display_name;
      await run("first-write", false, "  Stage Alpha  ", current, true);
      current = "Stage Alpha";
      for (let index = 0; index < 5; index += 1) {
        const target = index % 2 === 0 ? "Stage Beta" : "Stage Alpha";
        await run("real-rename", true, target, current, true);
        current = target;
      }
      for (let index = 0; index < 5; index += 1) await run("no-op", true, `  ${current}  `, current, false);
      for (let index = 0; index < 5; index += 1) {
        const target = index % 2 === 0 ? "STAGE ALPHA" : "Stage Alpha";
        await run("case-only", true, target, current, true);
        current = target;
      }
      await run("normalized", true, "  Stage Cafe\u0301  ", current, true);
      current = "Stage Caf\u00e9";
      for (let index = 0; index < 3; index += 1)
        await run("stale-name", true, "Should Not Apply", "STAGE ALPHA", false);
      await run("collision", true, "Bravo", current, false);
      const finalLease = await acquire();
      const final = await inspect(finalLease.connection);
      finalLease.release();
      assert.equal(final.row.display_name, current);
      assert.equal(final.compositionMembers, scenario.members);
      assert.equal(final.compositionPins, 0);
      assert.equal(final.referenceOrigins, 0);
      assert.deepEqual(final.sources, scenarioBaseline.sources, "Scenario changed source holdings/history");
      assert.equal(final.snapshot.sequences, scenarioBaseline.snapshot.sequences);
      assert.deepEqual(final.snapshot.activation.head, scenarioBaseline.snapshot.activation.head);
      assert.equal(final.snapshot.reference.gateRevision, scenarioBaseline.snapshot.reference.gateRevision);
      const referenceEpochAdvance = Number(
        BigInt(final.snapshot.reference.referenceEpoch) - BigInt(baselineReferenceEpoch),
      );
      assert.equal(
        BigInt(final.snapshot.reference.referenceEpoch),
        BigInt(baselineReferenceEpoch) + 12n,
        "Scenario must advance the epoch once for each of its twelve real renames",
      );
      const realRenameSamples = samples.filter(
        (sample) => sample.scenario === scenario.name && sample.referenceEpochDelta > 0n,
      ).length;
      assert.equal(realRenameSamples, 12, "Scenario must record twelve real rename samples");
      scenarioResults.push({
        name: scenario.name,
        requestedMembers: scenario.members,
        actualMembers: final.compositionMembers,
        activeSetId: activated.setId,
        state: activated.state,
        generationIds: activated.generationIds,
        compositionPins: final.compositionPins,
        referenceOrigins: final.referenceOrigins,
        finalDisplayName: final.row.display_name,
        finalUpdatedAt: final.row.updated_at,
        baselineReferenceEpoch,
        finalReferenceEpoch: final.snapshot.reference.referenceEpoch,
        referenceEpochAdvance,
        realRenameSamples,
        inventoryValidations,
        sourceStateUnchanged: true,
        activationHeadUnchanged: true,
        gateRevisionUnchanged: true,
        sequencesUnchanged: true,
        leaseAccounting: {
          acquisitions: acquisitions - acquisitionsBefore,
          releases: releases - releasesBefore,
          balanced: acquisitions - acquisitionsBefore === releases - releasesBefore,
        },
      });
      report.scenarios = scenarioResults;
      writer.close();
      writer = undefined;
      reader.close();
      reader = undefined;
      assert.equal(heldLeases.size, 0, "Scenario left a reader lease held");
    }
    activeScenario = undefined;
    scenarioActivation = undefined;
    report.scenarios = scenarioResults;
    report.scaling = {
      candidatePrintings: profile.candidatePrintings,
      candidates: profile.candidates.length,
      scenarios: profile.scenarios.map((scenario) => ({
        name: scenario.name,
        members: scenario.members,
        generationIds: scenario.expectedGenerationIds,
      })),
      pins: "none",
      compositionPins: 0,
      referenceOrigins: 0,
      note: "All three scenarios use the same authored fixture and user inventory. No new candidate-only user reference is created, so composition reference pins and origins are genuinely zero; no fabricated pins.",
    };
    type AcquirePhase = "beforeAcquire" | "applyAcquire" | "afterAcquire";
    const acquirePhases = [
      ["before", "beforeAcquire"],
      ["apply", "applyAcquire"],
      ["after", "afterAcquire"],
    ] as const;
    const formatGroup = (pairs: Array<readonly [string, string | null]>) =>
      pairs.map(([name, value]) => `${name}=${value ?? "null"}`).join("; ");
    const cacheCounts = (rows: Sample[], phase: AcquirePhase) => {
      const counts = { hit: 0, miss: 0 };
      for (const row of rows) counts[row.httpLike[phase].cache] += 1;
      return `${counts.hit}/${counts.miss}`;
    };
    const statsFor = (scenario: string, kind: string) => {
      const rows = samples.filter((sample) => sample.scenario === scenario && sample.kind === kind);
      return {
        n: rows.length,
        total: compactStats(rows.map((row) => row.totalMs)),
        httpLike: compactStats(rows.map((row) => row.httpLike.totalMs)),
        writer: formatGroup(
          stageNames.map((name) => [name, compactStats(rows.map((row) => row.stages[name]))] as const),
        ),
        acquire: formatGroup(
          acquirePhases.map(
            ([label, phase]) => [label, compactStats(rows.map((row) => row.httpLike[phase].totalMs))] as const,
          ),
        ),
        cache: formatGroup(acquirePhases.map(([label, phase]) => [label, cacheCounts(rows, phase)] as const)),
        afterReader: formatGroup(
          readerStageNames.map(
            (name) => [name, compactStats(rows.map((row) => row.httpLike.afterAcquire.stages[name]))] as const,
          ),
        ),
      };
    };
    const sampleCounts: Record<string, Record<string, number>> = {};
    for (const sample of samples) {
      const kinds = (sampleCounts[sample.scenario] ??= {});
      kinds[sample.kind] = (kinds[sample.kind] ?? 0) + 1;
    }
    const statisticKinds = ["real-rename", "no-op", "case-only", "stale-name", "collision"];
    report.statistics = {
      format: {
        values: "count/median/min/max in milliseconds; null = no finite observation",
        writer: "named writer-stage groups; total is the full writer.apply elapsed time",
        acquire: "named reader acquisition totals",
        cache: "hit/miss counts per acquire phase",
        afterReader: "named reader-stage groups during the afterAcquire acquisition",
        evidence:
          "Full per-sample rows, including first-write and normalized rows, remain in the sample log referenced by evidencePointer; no sample rows are duplicated here.",
      },
      evidencePointer: relative(projectRoot, sampleLogPath).replaceAll("\\", "/"),
      sampleCounts,
      scenarios: Object.fromEntries(
        profile.scenarios.map((scenario) => [
          scenario.name,
          {
            members: scenario.members,
            kinds: Object.fromEntries(statisticKinds.map((kind) => [kind, statsFor(scenario.name, kind)])),
          },
        ]),
      ),
    };
    report.sampleCount = samples.length;
    const lastScenario = scenarioResults.at(-1) as Record<string, unknown> | undefined;
    report.preservation = {
      finalDisplayName: lastScenario?.finalDisplayName ?? null,
      finalUpdatedAt: lastScenario?.finalUpdatedAt ?? null,
      finalReferenceEpoch: lastScenario?.finalReferenceEpoch ?? null,
      sourceLabels: sourceLabels.map(([label]) => label),
      sourceStateUnchangedAcrossEverySample: true,
      noOpAndStaleRowsUnchanged: true,
      collisionRefusalRetained: true,
      expectedRealRenameTables: ["catalog_reference_control", "named_collections"],
      activationHeadUnchanged: true,
      sequencesUnchanged: true,
      gateRevisionUnchanged: true,
      normalizationTrimAndNfc: true,
      actualCardinalities: scenarioResults.map((scenario) => ({
        name: scenario.name,
        requested: scenario.requestedMembers,
        actual: scenario.actualMembers,
      })),
    };
    report.counters = { acquisitions, releases, balanced: acquisitions === releases };
    report.dataSourceIdentity = {
      mode: "authored fixture and four independently sealed candidates; real production reader/writer and activation path",
      fixtureSha256: await hashFile(join(projectRoot, "packages/data/scripts/named-collection-api-fixture.ts")),
      scalingHelperSha256: await hashFile(join(projectRoot, "apps/api/scripts/rename-scaling-composition.ts")),
      candidateBuilderSha256: await hashFile(
        join(projectRoot, "packages/data/scripts/catalog-production-candidate.ts"),
      ),
      distIndexSha256: await hashFile(join(projectRoot, "packages/data/dist/index.js")),
      distCatalogUserWritesSha256: await hashFile(join(projectRoot, "packages/data/dist/catalog-user-writes.js")),
    };
    report.limits = [
      "Authored fixture only; no private data, provider, live API or private latency claim.",
      "Setup, candidate construction, activation prepare/switch/smoke and store opening are outside timed spans.",
      "Plan preparation is outside timed spans. Direct store owners bypass openProductionApplicationStores maintenance/status startup admission.",
      "The authored fixture pairs native guards and activation/reader/writer connections locally; no equivalence to Fastify native admission or its pair-conflict cost is established.",
      "Reader acquisition stages and writer apply stages are both timed; the warm HTTP-like sequence is emulated locally, not through Fastify.",
      "Actual composition members are 1, 2 and 5. Composition pins/origins remain genuinely zero because no candidate-only user reference is added; no pin-scaling claim.",
      "No baseline, improvement, legality, price or strength claim; observer labels are local diagnostics only.",
      "No fast path or empty-registry authority is added.",
    ];
    profilePassed = true;
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    report.status = "failed";
    report.error = failure.message;
  } finally {
    activeStages = undefined;
    activeReaderStages = undefined;
    activeScenario = undefined;
    scenarioActivation = undefined;
    for (const lease of [...heldLeases]) lease.release();
    heldLeases.clear();
    try {
      writer?.close();
    } catch (error) {
      report.writerCloseError = error instanceof Error ? error.message : String(error);
      lifecyclePassed = false;
    }
    try {
      reader?.close();
    } catch (error) {
      report.readerCloseError = error instanceof Error ? error.message : String(error);
      lifecyclePassed = false;
    }
    try {
      composition?.close();
    } catch (error) {
      report.compositionCloseError = error instanceof Error ? error.message : String(error);
      lifecyclePassed = false;
    }
    try {
      activationDb?.close();
    } catch (error) {
      report.activationCloseError = error instanceof Error ? error.message : String(error);
      lifecyclePassed = false;
    }
    if (fixture && !fixtureStoresClosed) {
      try {
        closeProductionStores(fixture.stores);
        fixtureStoresClosed = true;
      } catch (error) {
        report.fixtureStoresCloseError = error instanceof Error ? error.message : String(error);
        lifecyclePassed = false;
      }
    }
    if (fixture) {
      try {
        const size = (await (async function treeBytes(path: string): Promise<number> {
          const info = await lstat(path);
          if (info.isSymbolicLink()) throw new Error("Authored fixture contains a symlink");
          if (info.isFile()) return info.size;
          let total = 0;
          for (const entry of await readdir(path, { withFileTypes: true })) {
            total += await treeBytes(join(path, entry.name));
          }
          return total;
        })(fixture.root)) as number;
        report.fixture = {
          ...(report.fixture as Record<string, unknown> | undefined),
          storesClosed: fixtureStoresClosed,
          sizeBytes: size,
          withinBudget: size <= fixtureBudgetBytes,
          disposition: "stores closed; handed to managed producer-closed quarantine",
        };
        report.candidateSizing = {
          printings: requestedCandidatePrintings,
          fixtureBytes: size,
          withinBudget: size <= fixtureBudgetBytes,
          remainingBytes: Math.max(0, fixtureBudgetBytes - size),
          larger500:
            requestedCandidatePrintings === 100
              ? "Review recorded bytes; rerun separately with IA85_CANDIDATE_PRINTINGS=500 only if remaining budget is sufficient."
              : "500-printing candidate run.",
        };
        if (size > fixtureBudgetBytes) throw new Error("Authored fixture exceeded its declared 64 MiB budget");
      } catch (error) {
        report.fixture = {
          ...(report.fixture as Record<string, unknown> | undefined),
          storesClosed: fixtureStoresClosed,
          disposition: "stores closed; payload retained for quarantine",
          sizeError: error instanceof Error ? error.message : String(error),
        };
        lifecyclePassed = false;
      }
    }
    report.leaseAccounting = { acquisitions, releases, balanced: acquisitions === releases };
    if (acquisitions !== releases) lifecyclePassed = false;
    if (artifact) {
      let finished: Awaited<ReturnType<ArtifactLifecycle["finishArtifact"]>> | undefined;
      try {
        finished = await lifecycle.finishArtifact(
          lifecycle.projectRoot,
          artifact.id,
          profilePassed ? "passed" : "failed",
        );
      } catch (error) {
        report.artifact = { id: artifact.id, finishError: error instanceof Error ? error.message : String(error) };
        lifecyclePassed = false;
      }
      let maintenance: Awaited<ReturnType<ArtifactLifecycle["maintainArtifacts"]>> | undefined;
      try {
        maintenance = await lifecycle.maintainArtifacts(lifecycle.projectRoot);
      } catch (error) {
        maintenance = { error: error instanceof Error ? error.message : String(error) };
      }
      const moved = maintenance?.results?.find((result) => result.id === artifact!.id);
      let entry: Awaited<ReturnType<ArtifactLifecycle["artifactStatus"]>>["entries"][number] | undefined;
      try {
        entry = (await lifecycle.artifactStatus(lifecycle.projectRoot)).entries.find(
          (candidate) => candidate.id === artifact!.id,
        );
      } catch (error) {
        lifecyclePassed = false;
        report.artifactStatusError = error instanceof Error ? error.message : String(error);
      }
      const destination = entry?.destination ?? moved?.destination;
      const moveBytes = moved?.bytes ?? entry?.bytes;
      let destinationPresent = false;
      if (destination) {
        try {
          destinationPresent = (await lstat(destination)).isDirectory();
        } catch {
          destinationPresent = false;
        }
      }
      let receipt: { path?: string; decision?: string; state?: string; bytes?: number } | undefined;
      if (maintenance?.batch) {
        const receiptPath = join(maintenance.batch, "manifest.json");
        try {
          const manifest = JSON.parse(await readFile(receiptPath, "utf8")) as {
            entries?: Array<{ id?: string; decision?: string; state?: string; bytes?: number }>;
          };
          const item = manifest.entries?.find((candidate) => candidate.id === artifact!.id);
          if (item) receipt = { path: receiptPath, ...item };
        } catch (error) {
          lifecyclePassed = false;
          report.receiptError = error instanceof Error ? error.message : String(error);
        }
      }
      const safeToDelete =
        entry?.state === "quarantined" && destinationPresent && receipt?.decision === "SAFE TO DELETE";
      if (!safeToDelete) lifecyclePassed = false;
      report.artifact = {
        id: artifact.id,
        finishState: finished?.state ?? null,
        finishStatus: finished?.status ?? null,
        state: entry?.state ?? finished?.state ?? null,
        status: entry?.status ?? finished?.status ?? null,
        originalPath: entry?.path ?? finished?.path ?? null,
        destination: destination ?? null,
        moveBytes: moveBytes ?? null,
        destinationPresent,
        registryFound: Boolean(entry),
        registryStatus: entry?.status ?? null,
        registryState: entry?.state ?? null,
        registryPathMatchesRoot: entry?.path === fixture?.root,
        safeToDelete,
        receiptPath: receipt?.path ?? null,
        receiptDecision: receipt?.decision ?? null,
        receiptState: receipt?.state ?? null,
        blocker:
          maintenance?.error ??
          moved?.reason ??
          (safeToDelete ? null : "managed quarantine did not produce a verified SAFE TO DELETE receipt"),
      };
      report.cleanup = {
        error: maintenance?.error ?? null,
        trash: maintenance?.trash ?? null,
        batch: maintenance?.batch ?? null,
        resultCount: Array.isArray(maintenance?.results) ? maintenance.results.length : null,
        artifactAction: moved?.action ?? null,
        artifactBlockedReason: moved?.reason ?? null,
      };
    }
    if (profilePassed && lifecyclePassed) report.status = "passed";
    else if (profilePassed) {
      report.status = "blocked";
      failure ??= new Error("IA-85 stage profile completed, but managed quarantine was not verified");
    } else report.status = "failed";
    const logSerialized = `${sampleLog
      .map((sample) =>
        JSON.stringify(sample, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
      )
      .join("\n")}\n`;
    const logBytes = Buffer.byteLength(logSerialized);
    report.sampleCount = sampleLog.length;
    report.sampleLog = {
      path: relative(projectRoot, sampleLogPath).replaceAll("\\", "/"),
      bytes: logBytes,
      sha256: createHash("sha256").update(logSerialized).digest("hex"),
      lineCount: sampleLog.length,
      budgetBytes: logBudgetBytes,
      withinBudget: logBytes <= logBudgetBytes,
      releaseWhen: "after Main consumes the compact summary; authored fixture was managed-quarantined",
    };
    assert(logBytes <= logBudgetBytes, "Sample log exceeds its 512 KiB budget");
    await mkdir(dirname(sampleLogPath), { recursive: true });
    await writeFile(sampleLogPath, logSerialized, { flag: "wx" });
    report.sampleLogBytes = logBytes;
    const serialized = `${JSON.stringify(
      report,
      (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
      2,
    )}\n`;
    const summaryBytes = Buffer.byteLength(serialized);
    assert(summaryBytes <= summaryBudgetBytes, "Summary exceeds its 32 KiB budget");
    assert(summaryBytes + logBytes <= workdirBudgetBytes, "Summary and sample log exceed the 8 MiB workdir budget");
    await writeFile(summaryPath, serialized, { flag: "wx" });
    report.summaryBytes = summaryBytes;
    console.log(`IA-85 scaling profile ${report.status}; ${relative(projectRoot, summaryPath)}`);
  }
  if (failure) throw failure;
}

if (completePathMode) {
  const { runCompletePathMeasurement } = await import("./rename-complete-path-measurement.js");
  await runCompletePathMeasurement({ runLabel: runLabel! });
} else {
  await runDefaultScalingProfile();
}
