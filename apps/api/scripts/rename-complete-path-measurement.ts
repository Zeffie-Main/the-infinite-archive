// Authored IA-85 complete-path rename measurement. Opt-in through the existing
// benchmark entry point (IA85_COMPLETE_PATH=1). It reuses the genuine production
// fixture, four independently sealed candidates and 1/2/5 real activation, then
// measures the boundaries the earlier r2/r3 profile excluded: production
// startup/native admission, discarded rename-plan preparation, a real Fastify
// PATCH over loopback (admission + guarded writer + complete response body), a
// fresh-reader full validation after writes, and the browser click-to-response
// to visible-title path plus the return to the overview.
//
// No production source is changed. Benchmarks add only owned wrappers/hooks for
// observation; the same store/writer/lease authority is forwarded unchanged.
// No private data, provider, live API, normal 4310/4313 listener or cache.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  type CatalogReadLease,
  type CatalogReadStore,
  type CatalogWriteStore,
  prepareNamedCollectionRenameUserWrite,
} from "@mtg-tool/data";
import { canonicalNamedCollectionNameKey } from "@mtg-tool/shared";
import { openDatabase } from "../../../packages/data/src/database.js";
import { openImmutableCatalog } from "../../../packages/data/src/catalog-verified-files.js";
import { openProductionCompositionReadStore } from "../../../packages/data/src/catalog-production-composition-read-store.js";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import {
  closeProductionStores,
  createNamedCollectionFixture,
  type NamedCollectionFixture,
  namedCollectionFixtureSnapshotOf,
  namedCollectionFixtureSourceStateOf,
} from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { buildApp } from "../src/app.js";
import { buildCompositionProfile, type ActivatedScenario, type ScalingScenario } from "./rename-scaling-composition.js";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const ownerDirectory = join(projectRoot, ".local/workers/ia85-20261022");
const fixtureBudgetBytes = 64 * 1024 ** 2;
const summaryBudgetBytes = 32 * 1024;
const sampleLogBudgetBytes = 512 * 1024;
const ownerDirectoryBudgetBytes = 8 * 1024 ** 2;
const comparisonPrintings = 500;
const knownAuthoredLots = 1000;
const candidatePrintings = 100;
const maxTimingObservations = 60;
const sourceLabels = [
  ["collectionA", "nsA"],
  ["collectionB", "nsB"],
  ["manual", "manualNamespace"],
  ["originalImport", "originalImportNamespace"],
] as const;
const realRenameTables = ["catalog_reference_control", "named_collections"] as const;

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
      members?: number;
      seal?: string;
      retirementPreparation?: Record<string, unknown>;
      custody?: Record<string, unknown>;
      disposition?: Record<string, unknown>;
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
  holdings: { inventoryLots: number; snapshotLotMembers: number };
  destinations: Array<{ id: string; display_name: string; name_key: string; source_kind: string }>;
}

interface TimingObservation {
  label: string;
  scenario: string;
  n?: number;
  ms: number;
  boundary: string;
  cache?: string;
  warm?: string;
  first?: boolean;
}

interface HttpResult {
  status: number;
  cacheControl: string | null;
  bodyText: string;
  body: unknown;
  ms: number;
}

interface BrowserTiming {
  clickToResponseMs: number[];
  responseToTitleMs: number[];
  clickToTitleMs: number[];
  overviewReturnMs: number;
  finalDisplayName: string;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize = (value: string) => value.trim().normalize("NFC");
const epoch = (value: string) => BigInt(value);
const round = (value: number) => Number(value.toFixed(3));

function compactStats(values: Array<number | null | undefined>): string | null {
  const finite = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((left, right) => left - right);
  const median =
    sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) / 2]!
      : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  return [sorted.length, round(median), round(sorted[0]!), round(sorted.at(-1)!)].join("/");
}

async function assertAbsent(path: string) {
  try {
    await lstat(path);
    throw new Error(`Refusing to overwrite prior evidence: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function treeBytes(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error("Authored fixture contains a symlink");
  if (info.isFile()) return info.size;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Authored fixture contains a symlink");
    total += await treeBytes(join(path, entry.name));
  }
  return total;
}

async function pathAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function readDestinations(connection: CatalogReadLease["connection"]): Inspection["destinations"] {
  return connection.sqlite
    .prepare(
      `SELECT n.id,n.display_name,n.name_key,s.source_kind
         FROM named_collections n JOIN collection_sources s ON s.namespace=n.source_namespace
        ORDER BY n.id`,
    )
    .all() as Inspection["destinations"];
}

function inspect(connection: CatalogReadLease["connection"], active: NamedCollectionFixture): Inspection {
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
  const composition = JSON.parse(compositionJson) as { members: unknown[]; referencePins: unknown[] };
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
    holdings: {
      inventoryLots: connection.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get() as number,
      snapshotLotMembers: connection.sqlite
        .prepare("SELECT count(*) FROM collection_snapshot_lots")
        .pluck()
        .get() as number,
    },
    destinations: readDestinations(connection),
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
  assert.equal(after.holdings.inventoryLots, before.holdings.inventoryLots, "Inventory lot count changed");
  assert.equal(after.holdings.snapshotLotMembers, before.holdings.snapshotLotMembers, "Snapshot lot members changed");
}

function assertRealRename(before: Inspection, after: Inspection, target: string, tables: string[]) {
  assert.deepEqual(tables, [...realRenameTables], "Unexpected real-rename tables");
  assert.equal(
    epoch(after.snapshot.reference.referenceEpoch) - epoch(before.snapshot.reference.referenceEpoch),
    1n,
    "Real rename must advance the reference epoch once",
  );
  assert.equal(after.row.id, before.row.id);
  assert.equal(after.row.source_namespace, before.row.source_namespace);
  assert.equal(after.row.created_at, before.row.created_at);
  assert.equal(after.row.source_kind, before.row.source_kind);
  assert.equal(after.row.display_name, normalize(target));
  assert.equal(after.row.name_key, canonicalNamedCollectionNameKey(target));
  assert.notEqual(after.row.updated_at, before.row.updated_at, "Real rename must update updated_at once");
  assert(Number.isFinite(Date.parse(after.row.updated_at)), "Rename updated_at must be an ISO timestamp");
  assertSourcePreservation(before, after);
  assert.equal(after.destinations.length, before.destinations.length);
  const changed = after.destinations.filter(
    (row, index) => JSON.stringify(row) !== JSON.stringify(before.destinations[index]),
  );
  assert.equal(changed.length, 1, "Expected exactly one destination label change");
  assert.equal(changed[0]!.id, before.row.id);
}

function assertUnchanged(before: Inspection, after: Inspection, context: string) {
  assert.deepEqual(after.snapshot, before.snapshot, `${context}: no-op/refusal changed user or control state`);
  assert.deepEqual(after.row, before.row, `${context}: no-op/refusal changed the collection row`);
  assert.deepEqual(after.destinations, before.destinations, `${context}: destinations changed`);
  assertSourcePreservation(before, after);
}

function createCountedReader(inner: CatalogReadStore) {
  const held = new Set<CatalogReadLease>();
  let acquisitions = 0;
  let releases = 0;
  const reader: CatalogReadStore = {
    async acquire() {
      const lease = await inner.acquire();
      acquisitions += 1;
      held.add(lease);
      const original = lease.release.bind(lease);
      let released = false;
      lease.release = () => {
        if (released) return;
        released = true;
        releases += 1;
        held.delete(lease);
        original();
      };
      return lease;
    },
  };
  return {
    reader,
    counts: () => ({ acquisitions, releases, held: held.size, balanced: acquisitions === releases && held.size === 0 }),
  };
}

function createTimedWriter(inner: CatalogWriteStore) {
  let lastApplyMs: number | null = null;
  const writer: CatalogWriteStore = {
    async apply(lease, plan) {
      const started = performance.now();
      try {
        return await inner.apply(lease, plan);
      } finally {
        lastApplyMs = performance.now() - started;
      }
    },
  };
  return {
    writer,
    takeLastApplyMs(): number | null {
      const value = lastApplyMs;
      lastApplyMs = null;
      return value;
    },
  };
}

interface Context {
  fixture: NamedCollectionFixture;
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>;
  profile: Awaited<ReturnType<typeof buildCompositionProfile>>;
  timings: TimingObservation[];
  samples: Array<Record<string, unknown>>;
  report: Record<string, unknown>;
}

function pushTiming(context: Context, observation: TimingObservation) {
  assert(context.timings.length < maxTimingObservations, "Timing observation budget exceeded");
  context.timings.push({ ...observation, ms: round(observation.ms) });
  context.samples.push({ kind: "timing", ...observation, ms: round(observation.ms) });
}

async function inspectWith(context: Context, reader: CatalogReadStore): Promise<Inspection> {
  const lease = await reader.acquire();
  try {
    return inspect(lease.connection, context.fixture);
  } finally {
    lease.release();
  }
}

async function getWriteToken(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/health`);
  const text = await response.text();
  assert.equal(response.status, 200, `Health request failed: ${text}`);
  assert.equal(response.headers.get("cache-control"), "no-store", "Health response lost no-store");
  const body = JSON.parse(text) as { writeToken?: unknown };
  assert(
    typeof body.writeToken === "string" && body.writeToken.length > 0,
    "Health response omitted the local write token",
  );
  return body.writeToken;
}

async function patch(
  baseUrl: string,
  origin: string,
  writeToken: string,
  collectionId: string,
  body: Record<string, string>,
): Promise<HttpResult> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/api/collection/named/collections/${collectionId}`, {
    method: "PATCH",
    headers: {
      origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": writeToken,
    },
    body: JSON.stringify(body),
  });
  const bodyText = await response.text();
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    bodyText,
    body: JSON.parse(bodyText) as unknown,
    ms: performance.now() - started,
  };
}

function assertAcknowledged(result: HttpResult, collectionId: string, target: string) {
  assert.equal(result.status, 200, `Rename failed: ${result.bodyText}`);
  assert.equal(result.cacheControl, "no-store", "PATCH response lost no-store");
  const body = result.body as { collectionId?: unknown; displayName?: unknown };
  assert.equal(body.collectionId, collectionId, "PATCH acknowledged a different collection");
  assert.equal(body.displayName, normalize(target), "PATCH acknowledged a different display name");
}

function deniedCode(result: HttpResult, expected: string) {
  assert.equal(result.status, 409, `Expected 409 ${expected}; got ${result.status}: ${result.bodyText}`);
  assert.equal(result.cacheControl, "no-store", "Refused PATCH response lost no-store");
  const body = result.body as { code?: unknown };
  assert.equal(body.code, expected, `Expected refusal code ${expected}; got ${JSON.stringify(result.body)}`);
}

async function runBrowserMeasurement(input: {
  baseUrl: string;
  collectionId: string;
  startingName: string;
  saveCount: number;
}): Promise<BrowserTiming> {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const clickToResponseMs: number[] = [];
  const responseToTitleMs: number[] = [];
  const clickToTitleMs: number[] = [];
  let overviewReturnMs = Number.NaN;
  let finalDisplayName = input.startingName;
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const externalRequests: string[] = [];
    const expectedPort = new URL(input.baseUrl).port;
    await context.route(
      (url) => url.hostname !== "127.0.0.1" || url.port !== expectedPort,
      async (route) => {
        externalRequests.push(route.request().url());
        await route.abort();
      },
    );
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`${input.baseUrl}/#collection/named/${input.collectionId}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      (expected) => document.querySelector(".collection-detail-title")?.textContent?.trim() === expected,
      input.startingName,
      { polling: "raf" },
    );
    await page.waitForFunction(
      () => {
        const button = document.querySelector("button.collection-rename-trigger");
        return button instanceof HTMLButtonElement && !button.disabled;
      },
      undefined,
      { polling: "raf" },
    );

    let current = input.startingName;
    for (let index = 0; index < input.saveCount; index += 1) {
      const target = index % 2 === 0 ? "Browser Alpha" : "Browser Beta";
      await page.locator("button.collection-rename-trigger").click();
      const inputField = page.locator('input[aria-label="Collection name"]');
      await inputField.waitFor({ state: "visible" });
      await inputField.fill(target);
      const clickStarted = performance.now();
      const responsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          response.url().includes(`/api/collection/named/collections/${input.collectionId}`),
      );
      await page.locator('form.collection-rename-form button[type="submit"]').click();
      const response = await responsePromise;
      const failure = await response.finished();
      const responseAt = performance.now();
      assert.equal(failure, null, "Browser rename response did not complete");
      assert.equal(response.status(), 200, "Browser rename returned a non-200 response");
      assert.equal(response.headers()["cache-control"], "no-store", "Browser rename lost no-store");
      const body = (await response.json()) as { collectionId?: unknown; displayName?: unknown };
      assert.equal(body.collectionId, input.collectionId, "Browser acknowledged a different collection");
      assert.equal(body.displayName, normalize(target), "Browser acknowledged a different display name");
      await page.waitForFunction(
        (expected) => document.querySelector(".collection-detail-title")?.textContent?.trim() === expected,
        normalize(target),
        { polling: "raf" },
      );
      const titleAt = performance.now();
      clickToResponseMs.push(round(responseAt - clickStarted));
      responseToTitleMs.push(round(titleAt - responseAt));
      clickToTitleMs.push(round(titleAt - clickStarted));
      assert.equal(
        await page.locator("form.collection-rename-form").count(),
        0,
        "Rename form stayed open after acknowledged success",
      );
      current = normalize(target);
      finalDisplayName = current;
    }
    const overviewStarted = performance.now();
    await page.locator("button.back-to-directory").click();
    await page.waitForFunction(
      ({ id, name }) => {
        if (window.location.hash !== "#collection") return false;
        const row = document.getElementById(`collection-overview-name-${id}`);
        if (!row || row.textContent?.trim() !== name) return false;
        const rect = row.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      },
      { id: input.collectionId, name: current },
      { polling: "raf" },
    );
    overviewReturnMs = performance.now() - overviewStarted;
    assert.deepEqual(externalRequests, [], "Browser requested a non-loopback URL");
  } finally {
    await browser.close();
  }
  return {
    clickToResponseMs,
    responseToTitleMs,
    clickToTitleMs,
    overviewReturnMs: round(overviewReturnMs),
    finalDisplayName,
  };
}

async function buildIdentityEvidence(): Promise<{
  defensible: boolean;
  reason: string;
  indexSha256: string | null;
  indexMtimeMs: number | null;
  newestSourceMtimeMs: number | null;
  assetFiles: string[];
}> {
  const distRoot = join(projectRoot, "apps/web/dist");
  const srcRoot = join(projectRoot, "apps/web/src");
  try {
    const indexInfo = await lstat(join(distRoot, "index.html"));
    const indexSha256 = createHash("sha256")
      .update(await readFile(join(distRoot, "index.html")))
      .digest("hex");
    let newestSourceMtimeMs = 0;
    const walk = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(path);
        } else if (entry.isFile()) {
          newestSourceMtimeMs = Math.max(newestSourceMtimeMs, (await lstat(path)).mtimeMs);
        }
      }
    };
    await walk(srcRoot);
    const assetFiles = (await readdir(join(distRoot, "assets"))).sort();
    const defensible = indexInfo.mtimeMs > newestSourceMtimeMs;
    return {
      defensible,
      reason: defensible
        ? "mtime/hash heuristic only: built dist index is newer than every apps/web/src file; producer does not inspect git tracked status"
        : "built dist is not newer than apps/web/src; browser measurement would require an incidental normal asset rebuild",
      indexSha256,
      indexMtimeMs: indexInfo.mtimeMs,
      newestSourceMtimeMs,
      assetFiles,
    };
  } catch (error) {
    return {
      defensible: false,
      reason: `built web assets are unavailable: ${error instanceof Error ? error.message : String(error)}`,
      indexSha256: null,
      indexMtimeMs: null,
      newestSourceMtimeMs: null,
      assetFiles: [],
    };
  }
}

export async function runCompletePathMeasurement(input: { runLabel: string }): Promise<void> {
  assert(
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.runLabel),
    "IA85_RUN_LABEL must be a safe basename for complete-path outputs",
  );
  const summaryPath = join(ownerDirectory, `rename-complete-path-${input.runLabel}-summary.json`);
  const sampleLogPath = join(ownerDirectory, `rename-complete-path-${input.runLabel}-samples.jsonl`);
  await mkdir(ownerDirectory, { recursive: true });
  await assertAbsent(summaryPath);
  await assertAbsent(sampleLogPath);

  const lifecycle = (await import("../../../scripts/artifacts.mjs" as string)) as ArtifactLifecycle;
  const report: Record<string, unknown> = {
    format: "ia85-authored-rename-complete-path-v1",
    generatedAt: new Date().toISOString(),
    ownerTicket: "IA-85",
    runLabel: input.runLabel,
    mode: "complete-path",
    currentNeed:
      "Measure the excluded rename boundaries: production startup/native admission, plan preparation, true Fastify PATCH, fresh-reader validation and browser ack-to-render on a larger authored holdings fixture",
    smallestForm:
      "One compact summary plus a bounded sample log; authored fixture handed to managed producer-closed quarantine",
    byteBudget: {
      fixture: fixtureBudgetBytes,
      summary: summaryBudgetBytes,
      sampleLog: sampleLogBudgetBytes,
      ownerDirectory: ownerDirectoryBudgetBytes,
    },
    releaseEvent: "producer-closed; managed quarantine after Main consumes the compact summary",
    candidatePrintings,
    comparisonPrintings,
    knownAuthoredLots,
    summaryPath: relative(projectRoot, summaryPath).replaceAll("\\", "/"),
    sampleLogPath: relative(projectRoot, sampleLogPath).replaceAll("\\", "/"),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? "unknown",
      cpuCount: cpus().length,
      totalMemoryBytes: totalmem(),
      browser: "Playwright 1.63.0 Chromium (headless, existing dependency)",
    },
  };
  report.webBuildIdentity = await buildIdentityEvidence();
  report.limits = [
    "Authored fixture only: 1002 inventory lots (1000 authored known lots) and 100 candidate printings over a 500-printing base; not private holdings scale.",
    "Composition pins/origins are genuinely zero; no pin-scaling claim.",
    "Warm same-process runs; OS file cache uncontrolled after authored setup; no cold-disk, cold-start or process-launch claim.",
    "Startup label is openProductionApplicationStores from closed stores in the same process, not application process startup.",
    "HTTP save label is client request start to complete response body and excludes the post-write validation query; the first save includes connection setup.",
    "Fresh reader includes its initial full reference scan after another reader's writes; it is not a user-perceived page/open time.",
    "Browser click timing starts in the host before Playwright locator.click (actionability/protocol included); title/overview timings are RAF-polled DOM text observations, not paint or exact React commit proof.",
    "Five HTTP and five browser samples per scenario: median/min/max only; no p95, baseline, improvement or speedup claim.",
    "No private 3-second cause attribution; this authored run does not reproduce a seconds-scale rename.",
    "No normal 4310/4313 listener, private store, provider, network or user source is used.",
  ];

  let fixture: NamedCollectionFixture | undefined;
  let handle: Awaited<ReturnType<typeof readProductionApplicationHandle>> | undefined;
  let activationDb: ReturnType<typeof openDatabase> | undefined;
  let profile: Awaited<ReturnType<typeof buildCompositionProfile>> | undefined;
  let artifact: { id: string } | undefined;
  let artifactRoot: string | undefined;
  let fixtureStoresClosed = false;
  let passed = false;
  let lifecyclePassed = true;
  let failure: Error | undefined;
  let scenarioResults: Array<Record<string, unknown>> = [];
  const timings: TimingObservation[] = [];
  const samples: Array<Record<string, unknown>> = [];

  try {
    fixture = await createNamedCollectionFixture({
      comparisonPrintings,
      comparisonKnownLots: knownAuthoredLots,
      onCreated: async (root) => {
        artifactRoot = root;
        artifact = await lifecycle.beginArtifact({
          root: projectRoot,
          path: root,
          kind: "runtime-proof",
          group: "IA85-rename-complete-path",
          gates: [],
          adoptEmpty: true,
          lifecycle: {
            ownerTicket: "IA-85",
            producer: "apps/api/scripts/rename-profile-benchmark.ts",
            purpose:
              "Measure authored larger-holdings complete rename path (startup, plan, HTTP, fresh reader, browser)",
            byteBudget: fixtureBudgetBytes,
            releaseWhen: "producer-closed",
          },
        });
      },
    });
    closeProductionStores(fixture.stores);
    fixtureStoresClosed = true;
    handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    const initialBytes = await treeBytes(fixture.root);
    report.fixture = {
      artifactId: artifact?.id ?? null,
      budgetBytes: fixtureBudgetBytes,
      initialBytes,
      withinBudget: initialBytes <= fixtureBudgetBytes,
      comparisonPrintings,
      knownAuthoredLots,
      candidatePrintings,
      note: "One fresh authored larger-holdings fixture; no private data and no reused 4313 fixture.",
    };
    assert(initialBytes <= fixtureBudgetBytes, "Authored fixture exceeded its declared 64 MiB budget");

    activationDb = openDatabase(handle.userPath, { fileMustExist: true });
    profile = await buildCompositionProfile({
      fixtureRoot: fixture.root,
      userRoot: dirname(handle.userPath),
      handle,
      activation: activationDb.sqlite,
      candidatePrintings,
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
    report.compositionPlan = {
      candidatePrintings: profile.candidatePrintings,
      candidates: profile.candidates.map((candidate) => ({
        generationId: candidate.generationId,
        archiveBytes: candidate.archiveBytes,
        directoryBytes: candidate.directoryBytes,
        manifestSha256: candidate.build.manifest.sha256,
      })),
      legacySourceSnapshotId: profile.legacy.sourceSnapshotId,
      legacyBytes: profile.legacy.receipt.identity.sizeBytes,
    };
    const compositionBytes = await treeBytes(fixture.root);
    report.fixture = {
      ...(report.fixture as Record<string, unknown> | undefined),
      compositionBytes,
      compositionWithinBudget: compositionBytes <= fixtureBudgetBytes,
    };
    assert(compositionBytes <= fixtureBudgetBytes, "Authored fixture exceeded its budget after composition build");

    const context: Context = { fixture, handle, profile, timings, samples, report };
    scenarioResults = [];
    for (const scenario of profile.scenarios) {
      scenarioResults.push(await runScenario(context, scenario));
      report.scenarios = scenarioResults;
    }
    report.timingObservationCount = timings.length;
    report.timingObservationBudget = maxTimingObservations;
    assert(timings.length <= maxTimingObservations, "Timing observation budget exceeded");
    report.leaseAccounting = {
      note: "Per-scenario wrapped reader counts are in each scenario; startup's internal read is outside the wrapper.",
      wrappedAcquisitions: scenarioResults.reduce(
        (total, scenario) =>
          total + ((scenario.leaseAccounting as { acquisitions?: number } | undefined)?.acquisitions ?? 0),
        0,
      ),
      balanced: scenarioResults.every(
        (scenario) => (scenario.leaseAccounting as { balanced?: boolean } | undefined)?.balanced === true,
      ),
    };
    passed = true;
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    report.error = failure.message;
  } finally {
    if (fixture && !fixtureStoresClosed) {
      try {
        closeProductionStores(fixture.stores);
        fixtureStoresClosed = true;
      } catch (error) {
        report.fixtureStoresCloseError = error instanceof Error ? error.message : String(error);
        lifecyclePassed = false;
      }
    }
    try {
      profile?.close();
    } catch (error) {
      report.profileCloseError = error instanceof Error ? error.message : String(error);
      lifecyclePassed = false;
    }
    try {
      activationDb?.close();
    } catch (error) {
      report.activationCloseError = error instanceof Error ? error.message : String(error);
      lifecyclePassed = false;
    }

    if (fixture) {
      try {
        const size = await treeBytes(fixture.root);
        report.fixture = {
          ...(report.fixture as Record<string, unknown> | undefined),
          storesClosed: fixtureStoresClosed,
          sizeBytes: size,
          withinBudget: size <= fixtureBudgetBytes,
          remainingBytes: Math.max(0, fixtureBudgetBytes - size),
        };
        if (size > fixtureBudgetBytes) {
          report.fixtureBudgetExceeded = true;
          lifecyclePassed = false;
        }
      } catch (error) {
        report.fixtureSizeError = error instanceof Error ? error.message : String(error);
        lifecyclePassed = false;
      }
    } else if (artifactRoot) {
      try {
        const size = await treeBytes(artifactRoot);
        report.fixture = {
          ...(report.fixture as Record<string, unknown> | undefined),
          storesClosed: fixtureStoresClosed,
          sizeBytes: size,
          withinBudget: size <= fixtureBudgetBytes,
          creationIncomplete: true,
        };
      } catch (error) {
        report.fixtureSizeError = error instanceof Error ? error.message : String(error);
      }
    }

    if (artifact) {
      let finished: Awaited<ReturnType<ArtifactLifecycle["finishArtifact"]>> | undefined;
      try {
        finished = await lifecycle.finishArtifact(lifecycle.projectRoot, artifact.id, passed ? "passed" : "failed");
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
      const moved = maintenance?.results?.find((item) => item.id === artifact!.id);
      let entry: Awaited<ReturnType<ArtifactLifecycle["artifactStatus"]>>["entries"][number] | undefined;
      try {
        entry = (await lifecycle.artifactStatus(lifecycle.projectRoot)).entries.find(
          (item) => item.id === artifact!.id,
        );
      } catch (error) {
        lifecyclePassed = false;
        report.artifactStatusError = error instanceof Error ? error.message : String(error);
      }
      const movedMatches = moved?.action === "moved" && moved.id === artifact.id;
      const destination = entry?.destination ?? moved?.destination;
      const destinationMatches =
        Boolean(destination) && moved?.destination === destination && entry?.destination === destination;
      const moveBytes = moved?.bytes ?? entry?.bytes;
      let originalAbsent = false;
      const originalRoot = artifactRoot ?? fixture?.root;
      if (originalRoot) {
        try {
          originalAbsent = await pathAbsent(originalRoot);
        } catch {
          originalAbsent = false;
        }
      }
      const retirementPreparation = entry?.retirementPreparation;
      const safeToDelete =
        movedMatches &&
        entry?.state === "quarantined" &&
        destinationMatches &&
        originalAbsent &&
        retirementPreparation?.deleteAccessVerified === true;
      if (!safeToDelete) lifecyclePassed = false;
      const receiptPath = maintenance?.batch ? join(maintenance.batch, "manifest.json") : null;
      report.artifact = {
        id: artifact.id,
        finishState: finished?.state ?? null,
        finishStatus: finished?.status ?? null,
        state: entry?.state ?? finished?.state ?? null,
        status: entry?.status ?? finished?.status ?? null,
        originalPath: entry?.path ?? finished?.path ?? null,
        destination: destination ?? null,
        moveBytes: moveBytes ?? null,
        managedMoveVerified: movedMatches,
        destinationMatchesRegistry: destinationMatches,
        originalAbsent,
        registryFound: Boolean(entry),
        registryPathMatchesRoot: entry?.path === (artifactRoot ?? fixture?.root),
        registrySeal: entry?.seal ?? null,
        registryMembers: entry?.members ?? null,
        registryCustody: entry?.custody ?? null,
        registryDisposition: entry?.disposition ?? null,
        retirementPreparation: retirementPreparation ?? null,
        safeToDelete,
        receiptPath,
        receiptDecision: safeToDelete ? "SAFE TO DELETE" : null,
        receiptState: entry?.state ?? null,
        proofSource:
          "managed moved result matched by id + quarantined registry entry with matching destination + native nondeleting DELETE proof + original-path absence; no Trash payload or manifest reopen after SAFE",
        blocker:
          maintenance?.error ??
          moved?.reason ??
          (safeToDelete ? null : "managed quarantine did not produce a verified SAFE TO DELETE outcome"),
      };
      report.cleanup = {
        error: maintenance?.error ?? null,
        trash: maintenance?.trash ?? null,
        batch: maintenance?.batch ?? null,
        artifactAction: moved?.action ?? null,
        artifactBlockedReason: moved?.reason ?? null,
      };
    }

    report.browser = report.browser ?? {
      state: "not-run",
      reason: passed ? "browser measurement did not execute" : "profile failed before the browser measurement",
    };
    if (passed && lifecyclePassed) report.status = "passed";
    else if (passed) {
      report.status = "blocked";
      failure ??= new Error("IA-85 complete-path profile completed, but managed quarantine was not verified");
    } else report.status = "failed";

    const serializedSamples = `${samples
      .map((sample) =>
        JSON.stringify(sample, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
      )
      .join("\n")}\n`;
    const sampleBytes = Buffer.byteLength(serializedSamples);
    assert(sampleBytes <= sampleLogBudgetBytes, "Complete-path sample log exceeds its 512 KiB budget");
    await writeFile(sampleLogPath, serializedSamples, { flag: "wx" });
    report.sampleLog = {
      path: relative(projectRoot, sampleLogPath).replaceAll("\\", "/"),
      bytes: sampleBytes,
      sha256: createHash("sha256").update(serializedSamples).digest("hex"),
      lineCount: samples.length,
      budgetBytes: sampleLogBudgetBytes,
      withinBudget: sampleBytes <= sampleLogBudgetBytes,
    };
    const ownerBytesBeforeSummary = await treeBytes(ownerDirectory);
    report.ownerDirectory = {
      budgetBytes: ownerDirectoryBudgetBytes,
      bytesBeforeSummary: ownerBytesBeforeSummary,
      note: "Includes the current worker raw logs and existing compact evidence; the summary byte count is checked below.",
    };
    const serialized = `${JSON.stringify(
      report,
      (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
      2,
    )}\n`;
    const summaryBytes = Buffer.byteLength(serialized);
    assert(summaryBytes <= summaryBudgetBytes, "Complete-path summary exceeds its 32 KiB budget");
    assert(
      ownerBytesBeforeSummary + summaryBytes <= ownerDirectoryBudgetBytes,
      "Owner directory exceeds its 8 MiB summary/raw-log budget",
    );
    report.ownerDirectory = {
      ...(report.ownerDirectory as Record<string, unknown>),
      projectedBytes: ownerBytesBeforeSummary + summaryBytes,
      withinBudget: true,
    };
    await writeFile(summaryPath, serialized, { flag: "wx" });
    report.summaryBytes = summaryBytes;
    process.stdout.write(
      `IA-85 complete-path profile ${String(report.status)}; ${relative(projectRoot, summaryPath)}\n`,
    );
    if (!passed) throw failure;
    if (report.status !== "passed") throw new Error("IA-85 complete-path profile did not pass");
  }
}

async function runScenario(context: Context, scenario: ScalingScenario): Promise<Record<string, unknown>> {
  const { fixture, handle, profile } = context;
  const activated: ActivatedScenario = profile.activate(scenario);
  const scenarioName = scenario.name;
  const scenarioTimings: TimingObservation[] = [];
  const guardRows: Array<Record<string, unknown>> = [];
  const httpSaveRows: Array<Record<string, unknown>> = [];

  const startupStarted = performance.now();
  const stores = await openProductionApplicationStores(handle);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const startupMs = performance.now() - startupStarted;
    assert.equal(
      (await stores.maintenance.status()).availability,
      "healthy",
      "Startup/native admission did not reach healthy status",
    );
    const startupObservation: TimingObservation = {
      label: "startup-native-admission",
      scenario: scenarioName,
      ms: startupMs,
      boundary:
        "openProductionApplicationStores on closed authored stores: maintenance.recover + status connection + writer/reader open + initial validated acquire + healthy status; excludes Node process launch, fixture construction and buildApp",
      cache: "warm process; OS file cache uncontrolled after authored setup",
      warm: "closed authored stores reopened in the same process",
      first: true,
    };
    pushTiming(context, startupObservation);
    scenarioTimings.push(startupObservation);

    const counted = createCountedReader(stores.reader);
    const timedWriter = createTimedWriter(stores.writer);
    app = await buildApp({
      catalogReadStore: counted.reader,
      catalogWriteStore: timedWriter.writer,
      catalogMaintenanceStore: stores.runtimeMaintenance,
      backupDirectory: join(fixture.root, "authored-backups"),
      catalogDatabasePath: false,
      imageCacheDirectory: join(fixture.root, "authored-image-cache"),
      imageFetcher: async () => new Response("", { status: 404 }),
      serveWeb: true,
      webRoot: join(projectRoot, "apps/web/dist"),
    });
    const serverTimings: number[] = [];
    app.server.on("request", (request, response) => {
      if (request.method !== "PATCH" || !request.url?.startsWith("/api/collection/named/collections/")) return;
      const started = performance.now();
      response.once("finish", () => serverTimings.push(performance.now() - started));
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert(address && typeof address === "object", "Loopback listener address unavailable");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const origin = baseUrl;
    const writeToken = await getWriteToken(baseUrl);

    const baseline = await inspectWith(context, counted.reader);
    let previous: Inspection = baseline;
    let currentName = baseline.row.display_name;
    assert.equal(
      baseline.compositionMembers,
      scenario.members,
      `${scenarioName}: baseline composition members changed`,
    );
    assert.equal(baseline.compositionPins, 0, "Composition pins must remain genuinely zero");
    assert.equal(baseline.referenceOrigins, 0, "Reference origins must remain genuinely zero");
    const baselineEpoch = baseline.snapshot.reference.referenceEpoch;

    // Five discarded plan preparations. They acquire a real readonly lease,
    // build the same plan the route would build, and never apply it.
    const planLease = await counted.reader.acquire();
    let plansPrepared = 0;
    try {
      for (let index = 0; index < 5; index += 1) {
        const target = `Plan Probe ${index + 1}`;
        const started = performance.now();
        const plan = prepareNamedCollectionRenameUserWrite(planLease.connection, {
          collectionId: fixture.ids.idA,
          displayName: target,
          expectedDisplayName: currentName,
          renamedAt: new Date().toISOString(),
        });
        const ms = performance.now() - started;
        assert.deepEqual(
          Object.values(plan.registry).map((rows) => rows.length),
          [0, 0, 0, 0],
          "Rename plan introduced catalog references",
        );
        const observation: TimingObservation = {
          label: "rename-plan-preparation",
          scenario: scenarioName,
          ms,
          boundary:
            "prepareNamedCollectionRenameUserWrite on a verified readonly catalog lease; discarded plan, no writer apply and no response",
          cache: "warm reader lease; OS cache uncontrolled",
          warm: "warm store",
          first: false,
        };
        pushTiming(context, observation);
        scenarioTimings.push(observation);
        plansPrepared += 1;
      }
    } finally {
      planLease.release();
    }
    const afterPlans = await inspectWith(context, counted.reader);
    assertUnchanged(baseline, afterPlans, `${scenarioName}: discarded plan preparation`);
    context.samples.push({
      kind: "plan-preparation",
      scenario: scenarioName,
      plans: plansPrepared,
      stateUnchanged: true,
    });
    previous = afterPlans;

    for (let index = 0; index < 5; index += 1) {
      const target = index % 2 === 0 ? "Stage Alpha" : "Stage Beta";
      const before = previous;
      const serverBefore = serverTimings.length;
      const result = await patch(baseUrl, origin, writeToken, fixture.ids.idA, {
        displayName: target,
        expectedDisplayName: currentName,
      });
      assertAcknowledged(result, fixture.ids.idA, target);
      const after = await inspectWith(context, counted.reader);
      assertRealRename(before, after, target, changedTables(before, after));
      const observation: TimingObservation = {
        label: "true-http-save",
        scenario: scenarioName,
        ms: result.ms,
        boundary:
          "loopback Fastify PATCH from client request start through admission, route plan, guarded writer and complete response body; excludes the post-write validation query",
        cache: "warm app process; OS cache uncontrolled",
        warm: index === 0 ? "first HTTP save in this warm store" : "warm store",
        first: index === 0,
      };
      pushTiming(context, observation);
      scenarioTimings.push(observation);
      if (index === 0) {
        for (let wait = 0; wait < 50 && serverTimings.length === serverBefore; wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const serverMs = serverTimings[serverBefore];
        assert(serverMs !== undefined, "Server response-finish boundary was not observed");
        const serverObservation: TimingObservation = {
          label: "true-http-server-request-to-finish",
          scenario: scenarioName,
          ms: serverMs,
          boundary:
            "Node server request event to response finish for the first real PATCH; includes Fastify admission, route, plan, writer and response flush",
          cache: "warm app process; OS cache uncontrolled",
          warm: "first HTTP save in this warm store",
          first: true,
        };
        pushTiming(context, serverObservation);
        scenarioTimings.push(serverObservation);
        const writerMs = timedWriter.takeLastApplyMs();
        assert(writerMs !== null, "Writer apply boundary was not observed");
        const writerObservation: TimingObservation = {
          label: "guarded-writer-apply",
          scenario: scenarioName,
          ms: writerMs,
          boundary: "injected writer wrapper around the unchanged production writer.apply (same lease and plan)",
          cache: "warm app process; OS cache uncontrolled",
          warm: "first HTTP save in this warm store",
          first: true,
        };
        pushTiming(context, writerObservation);
        scenarioTimings.push(writerObservation);
      }
      httpSaveRows.push({
        scenario: scenarioName,
        index,
        target: normalize(target),
        acknowledgedDisplayName: normalize(target),
        cacheControl: result.cacheControl,
        referenceEpoch: after.snapshot.reference.referenceEpoch,
        preserved: true,
      });
      previous = after;
      currentName = normalize(target);
    }

    // Four distinct guard checks per scenario: exact-name no-op, case-only
    // normalized rename, stale expected name and collision. Only the case-only
    // rename is a real write.
    {
      const noOp = await patch(baseUrl, origin, writeToken, fixture.ids.idA, {
        displayName: currentName,
        expectedDisplayName: currentName,
      });
      assert.equal(noOp.status, 200, `Exact-name no-op failed: ${noOp.bodyText}`);
      assert.equal(noOp.cacheControl, "no-store");
      assert.equal((noOp.body as { displayName?: unknown }).displayName, currentName);
      const after = await inspectWith(context, counted.reader);
      assertUnchanged(previous, after, `${scenarioName}: exact-name no-op`);
      guardRows.push({ scenario: scenarioName, guard: "exact-name-no-op", status: noOp.status, state: "unchanged" });
      previous = after;

      const caseTarget = currentName.toUpperCase();
      assert.notEqual(caseTarget, currentName, "Case-only guard needs a different casing");
      const caseOnly = await patch(baseUrl, origin, writeToken, fixture.ids.idA, {
        displayName: caseTarget,
        expectedDisplayName: currentName,
      });
      assertAcknowledged(caseOnly, fixture.ids.idA, caseTarget);
      const afterCase = await inspectWith(context, counted.reader);
      assertRealRename(previous, afterCase, caseTarget, changedTables(previous, afterCase));
      guardRows.push({
        scenario: scenarioName,
        guard: "case-only-normalized",
        status: caseOnly.status,
        displayName: afterCase.row.display_name,
        referenceEpochDelta: 1,
      });
      previous = afterCase;
      currentName = normalize(caseTarget);

      const stale = await patch(baseUrl, origin, writeToken, fixture.ids.idA, {
        displayName: "Should Not Apply",
        expectedDisplayName: "Stage Alpha",
      });
      deniedCode(stale, "named-collection-name-stale");
      const afterStale = await inspectWith(context, counted.reader);
      assertUnchanged(previous, afterStale, `${scenarioName}: stale expected name`);
      guardRows.push({
        scenario: scenarioName,
        guard: "stale-expected-name",
        status: stale.status,
        code: "named-collection-name-stale",
      });
      previous = afterStale;

      const collision = await patch(baseUrl, origin, writeToken, fixture.ids.idA, {
        displayName: "Bravo",
        expectedDisplayName: currentName,
      });
      deniedCode(collision, "named-collection-name-collision");
      const afterCollision = await inspectWith(context, counted.reader);
      assertUnchanged(previous, afterCollision, `${scenarioName}: collision`);
      guardRows.push({
        scenario: scenarioName,
        guard: "name-collision",
        status: collision.status,
        code: "named-collection-name-collision",
      });
      previous = afterCollision;
    }
    context.samples.push({ kind: "guards", scenario: scenarioName, rows: guardRows });

    let browserResult: BrowserTiming | undefined;
    if (scenario.members === 5) {
      if (!(context.report.webBuildIdentity as { defensible?: boolean } | undefined)?.defensible) {
        context.report.browser = {
          state: "limited",
          reason:
            (context.report.webBuildIdentity as { reason?: string } | undefined)?.reason ??
            "web build identity unavailable",
        };
      } else {
        browserResult = await runBrowserMeasurement({
          baseUrl,
          collectionId: fixture.ids.idA,
          startingName: currentName,
          saveCount: 5,
        });
        for (let index = 0; index < browserResult.clickToResponseMs.length; index += 1) {
          pushTiming(context, {
            label: "browser-click-to-response",
            scenario: scenarioName,
            ms: browserResult.clickToResponseMs[index]!,
            boundary:
              "host-observed Playwright click invocation (includes actionability/protocol) to response observation after response.finished; not browser paint or React commit",
            cache: "warm browser and app process; OS cache uncontrolled",
            warm: index === 0 ? "first browser save in this app process" : "warm browser process",
            first: index === 0,
          });
          pushTiming(context, {
            label: "browser-response-to-visible-title",
            scenario: scenarioName,
            ms: browserResult.responseToTitleMs[index]!,
            boundary:
              "host response observation to collection title DOM text observed by requestAnimationFrame polling; the title may already have changed by the response observation and this is not paint proof",
            cache: "warm browser and app process; OS cache uncontrolled",
            warm: index === 0 ? "first browser save in this app process" : "warm browser process",
            first: index === 0,
          });
        }
        pushTiming(context, {
          label: "browser-return-to-overview-ready",
          scenario: scenarioName,
          ms: browserResult.overviewReturnMs,
          boundary:
            "host-observed Back to collections click to overview hash plus renamed row DOM text observed by requestAnimationFrame polling after the post-rename re-read; not paint proof",
          cache: "warm browser and app process; OS cache uncontrolled",
          warm: "warm browser process",
          first: false,
        });
        const afterBrowser = await inspectWith(context, counted.reader);
        const beforeBrowser = previous;
        assert.equal(
          epoch(afterBrowser.snapshot.reference.referenceEpoch) -
            epoch(beforeBrowser.snapshot.reference.referenceEpoch),
          5n,
          "Browser saves did not advance the reference epoch once each",
        );
        assert.deepEqual(
          changedTables(beforeBrowser, afterBrowser),
          [...realRenameTables],
          "Browser saves changed unexpected tables",
        );
        assertSourcePreservation(beforeBrowser, afterBrowser);
        assert.equal(afterBrowser.row.display_name, browserResult.finalDisplayName);
        context.samples.push({
          kind: "browser-saves",
          scenario: scenarioName,
          count: browserResult.clickToResponseMs.length,
          finalDisplayName: browserResult.finalDisplayName,
          clickToResponseMs: browserResult.clickToResponseMs,
          responseToTitleMs: browserResult.responseToTitleMs,
          clickToTitleMs: browserResult.clickToTitleMs,
          overviewReturnMs: browserResult.overviewReturnMs,
        });
        context.report.browser = {
          state: "measured",
          saves: browserResult.clickToResponseMs.length,
          clickToResponseStats: compactStats(browserResult.clickToResponseMs),
          responseToTitleStats: compactStats(browserResult.responseToTitleMs),
          clickToTitleStats: compactStats(browserResult.clickToTitleMs),
          overviewReturnMs: browserResult.overviewReturnMs,
          finalDisplayName: browserResult.finalDisplayName,
          firstSample: "first browser save in this warm app process",
          values: "count/median/min/max in milliseconds",
          polling: "requestAnimationFrame; DOM text observation only",
          paintProof: false,
          observationCaveat:
            "click timing starts in the host before Playwright locator.click (actionability/protocol included); response time is a host observation after response.finished; title/overview timings are DOM text observations by RAF polling, not paint or exact React commit",
          buildIdentitySha256:
            (context.report.webBuildIdentity as { indexSha256?: string | null } | undefined)?.indexSha256 ?? null,
        };
        previous = afterBrowser;
        currentName = browserResult.finalDisplayName;
      }
    }

    // Fresh reader after all writes: openProductionCompositionReadStore performs
    // its own first acquire, which must be a full reference scan (cache miss)
    // because this is a new in-memory reader after another reader's writes.
    let freshValidations = 0;
    const freshStarted = performance.now();
    const fresh = await openProductionCompositionReadStore({
      ...handle,
      onInventoryValidation: () => {
        freshValidations += 1;
      },
    });
    const freshMs = performance.now() - freshStarted;
    try {
      assert.equal(freshValidations, 1, "Fresh-reader acquisition did not perform the full reference validation");
      const freshLease = await fresh.acquire();
      let freshInspection: Inspection;
      try {
        freshInspection = inspect(freshLease.connection, fixture);
      } finally {
        freshLease.release();
      }
      const observation: TimingObservation = {
        label: "fresh-reader-open-and-initial-full-acquire",
        scenario: scenarioName,
        ms: freshMs,
        boundary:
          "openProductionCompositionReadStore after the scenario's writes, including its initial full reference capture/mapping; excludes the separate validation acquire",
        cache: "fresh in-memory reader/cache miss; OS cache uncontrolled",
        warm: "warm process after authored setup",
        first: false,
      };
      pushTiming(context, observation);
      scenarioTimings.push(observation);
      assert.equal(freshInspection.row.display_name, currentName, "Fresh reader returned a stale display name");
      assert.equal(freshInspection.compositionMembers, scenario.members);
      assert.deepEqual(freshInspection.sources, baseline.sources, "Fresh reader saw changed source holdings");
      context.samples.push({
        kind: "fresh-reader",
        scenario: scenarioName,
        cacheMisses: freshValidations,
        finalDisplayName: freshInspection.row.display_name,
        referenceEpoch: freshInspection.snapshot.reference.referenceEpoch,
        compositionMembers: freshInspection.compositionMembers,
      });
    } finally {
      fresh.close();
    }

    const final = await inspectWith(context, counted.reader);
    const expectedEpochAdvance = BigInt(5 + 1 + (browserResult ? 5 : 0));
    assert.equal(
      epoch(final.snapshot.reference.referenceEpoch) - epoch(baselineEpoch),
      expectedEpochAdvance,
      "Scenario reference epoch advance did not match its acknowledged real renames",
    );
    assert.equal(final.row.display_name, currentName);
    assert.equal(final.compositionMembers, scenario.members);
    assert.equal(final.compositionPins, 0);
    assert.equal(final.referenceOrigins, 0);
    assert.deepEqual(final.sources, baseline.sources, "Scenario changed source holdings/history");
    assert.equal(final.snapshot.sequences, baseline.snapshot.sequences);
    assert.deepEqual(final.snapshot.activation.head, baseline.snapshot.activation.head);
    assert.equal(final.snapshot.reference.gateRevision, baseline.snapshot.reference.gateRevision);

    const scenarioBytes = await treeBytes(fixture.root);
    assert(scenarioBytes <= fixtureBudgetBytes, "Authored fixture exceeded its budget during a scenario");
    const counts = counted.counts();
    assert.equal(counts.held, 0, "Scenario left a reader lease held");
    assert.equal(counts.balanced, true, "Scenario reader leases were not balanced");
    const planTimings = scenarioTimings.filter((row) => row.label === "rename-plan-preparation");
    const httpTimings = scenarioTimings.filter((row) => row.label === "true-http-save");
    const firstHttp = httpTimings[0];
    const serverFirst = scenarioTimings.find((row) => row.label === "true-http-server-request-to-finish");
    const writerFirst = scenarioTimings.find((row) => row.label === "guarded-writer-apply");
    const freshTiming = scenarioTimings.find((row) => row.label === "fresh-reader-open-and-initial-full-acquire");
    return {
      name: scenarioName,
      requestedMembers: scenario.members,
      actualMembers: final.compositionMembers,
      activeSetId: activated.setId,
      generationIds: activated.generationIds,
      state: activated.state,
      compositionPins: final.compositionPins,
      referenceOrigins: final.referenceOrigins,
      holdings: final.holdings,
      baselineReferenceEpoch: baselineEpoch,
      finalReferenceEpoch: final.snapshot.reference.referenceEpoch,
      referenceEpochAdvance: Number(expectedEpochAdvance),
      actualAcknowledgedRealRenames: 5 + 1 + (browserResult ? 5 : 0),
      startup: {
        ms: round(startupMs),
        fullValidation: "openProductionApplicationStores internal initial acquire; not separately instrumented",
        healthyStatus: true,
        boundary: startupObservation.boundary,
      },
      planPreparation: {
        n: planTimings.length,
        stats: compactStats(planTimings.map((row) => row.ms)),
        stateUnchanged: true,
      },
      httpSaves: {
        n: httpTimings.length,
        stats: compactStats(httpTimings.map((row) => row.ms)),
        firstSave: firstHttp?.ms ?? null,
        serverRequestToFinishMs: serverFirst?.ms ?? null,
        guardedWriterApplyMs: writerFirst?.ms ?? null,
        allAcknowledged: true,
        noStore: true,
        rows: httpSaveRows,
      },
      guards: guardRows,
      freshReader: {
        ms: freshTiming?.ms ?? round(freshMs),
        cacheMisses: freshValidations,
        finalDisplayName: final.row.display_name,
        boundary: freshTiming?.boundary ?? null,
      },
      browser: browserResult
        ? {
            saves: browserResult.clickToResponseMs.length,
            clickToResponseStats: compactStats(browserResult.clickToResponseMs),
            responseToTitleStats: compactStats(browserResult.responseToTitleMs),
            clickToTitleStats: compactStats(browserResult.clickToTitleMs),
            overviewReturnMs: browserResult.overviewReturnMs,
            finalDisplayName: browserResult.finalDisplayName,
            firstSample: "first browser save in this warm app process",
          }
        : ((context.report.browser as Record<string, unknown> | undefined) ?? { state: "not-run" }),
      sourceStateUnchanged: true,
      activationHeadUnchanged: true,
      gateRevisionUnchanged: true,
      sequencesUnchanged: true,
      fixtureBytes: scenarioBytes,
      leaseAccounting: counts,
    };
  } finally {
    let appCloseError: unknown;
    try {
      await app?.close();
    } catch (error) {
      appCloseError = error;
      context.report.appCloseError = error instanceof Error ? error.message : String(error);
    }
    try {
      stores.close();
    } catch (error) {
      context.report.storesCloseError = error instanceof Error ? error.message : String(error);
      throw error;
    }
    if (appCloseError) throw appCloseError;
  }
}
