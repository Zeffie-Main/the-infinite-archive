// Issue #574: repeatable action-latency measurement on a public full-size catalog.
// Builds an isolated production composition store from a downloaded public Scryfall
// all-cards JSONL archive, seeds authored binders, then measures the real Fastify
// request path over an isolated loopback port (never 4310/4311, never the live store).
//
// Usage:
//   pnpm build                                                        # built packages are measured
//   pnpm benchmark:latency -- --archive=<all-cards.jsonl.gz>            # build + measure
//   pnpm benchmark:latency -- --archive=<...> --reuse                   # measure, reuse store
//   pnpm benchmark:latency -- --archive=<...> --reuse --label=after --samples=8 --compare=<before.json>
// The fixture stays in .local/managed-artifacts/latency-budget-574; retire it
// through the storage lifecycle when the evidence is recorded.

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { neutralSocialPolicy } from "@mtg-tool/shared";
import { assertAuthoredStoreRoot } from "../../../packages/data/scripts/backup-timing-path-guard.js";
import {
  activateInitialProductionComposition,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import { initializeProductionCatalogStore } from "../../../packages/data/scripts/catalog-production-bootstrap.js";
import { buildProductionCandidate, createProductionCandidateCache } from "../../../packages/data/scripts/catalog-production-candidate.js";
import { createProductionCompositionBackup, restoreProductionCompositionBackup } from "../../../packages/data/scripts/catalog-production-composition-backup.js";
import { convertVerifiedCatalogBackup } from "../../../packages/data/scripts/catalog-production-conversion.js";
import type { ProductionMappingComponent } from "../../../packages/data/scripts/catalog-production-mapping.js";
import { addRegisteredDeckFixtureFacet } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { createVerifiedBackup, sha256File } from "../../../packages/data/src/backup.js";
import { createLegacyCatalogCache } from "../../../packages/data/src/catalog-legacy-component.js";
import {
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  switchProductionActivation,
} from "../../../packages/data/src/catalog-production-activation.js";
import { openProductionCompositionReadStore, openProductionCompositionWriteStore } from "../../../packages/data/src/catalog-production-composition-read-store.js";
import type { CatalogReadStore } from "../../../packages/data/src/catalog-read-store.js";
import { validateCatalogReferenceControl } from "../../../packages/data/src/catalog-reference-control.js";
import { stageScryfallCatalog } from "../../../packages/data/src/catalog-staging.js";
import { openImmutableCatalog } from "../../../packages/data/src/catalog-verified-files.js";
import type { DatabaseConnection } from "../../../packages/data/src/database.js";
import { openDatabase } from "../../../packages/data/src/database.js";
import { buildApp } from "../src/app.js";
import { assertStoredFixtureHandle, resolveManagedOutput } from "./latency-budget-paths.mjs";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const ownerRoot = join(projectRoot, ".local/managed-artifacts/latency-budget-574");
const args = process.argv.slice(2);
const flag = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const archive = flag("archive");
const reuse = args.includes("--reuse");
const label = flag("label") ?? "run";
const samples = Number(flag("samples") ?? 6);
const minPrintings = Number(flag("min-printings") ?? 100_000);
const first = flag("first") ?? "cardNameSearch";
const compare = flag("compare");
const out = resolveManagedOutput(projectRoot, flag("out"), label);
assert(archive && /\.jsonl\.gz$/iu.test(archive), "Expected --archive=<public all-cards.jsonl.gz>");
assert(!/(\\|\/)(user|live|backup|store-7)[^\\/]*(\\|\/|$)/iu.test(archive), "Refusing a live/user/backup path as catalog input");
assert(Number.isSafeInteger(samples) && samples >= 3 && samples <= 30, "--samples must be 3..30");
assert(Number.isSafeInteger(minPrintings) && minPrintings >= 1000, "--min-printings must be >= 1000");

const startedAt = performance.now();
const log = (step: string, extra = "") =>
  process.stderr.write(`[latency-574] ${Math.round(performance.now() - startedAt)} ms ${step} ${extra}\n`);
const metaPath = join(ownerRoot, "fixture.json");
const statePath = join(ownerRoot, "state.json");
const archivePath = resolve(archive);

interface FixtureMeta {
  format: "latency-budget-fixture-v1";
  archive: string;
  archiveSha256: string;
  handle: { root: string; checkpoint: string; pin: string };
  printings: number;
  oracles: number;
  components: number;
  exportCollectionId: string;
  largeCollectionId: string;
  bytes: number;
}
interface FixtureState {
  importedDeckId?: string;
}
interface Sample {
  milliseconds: number;
  bytes: number;
  status?: number;
}
interface Summary {
  samples: number;
  first: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  warmSamples: number;
  warmMedian: number;
  warmP95: number;
  bytes: number;
}
interface BinderSummary {
  collectionId: string;
  displayName: string;
  activeSnapshotId: string | null;
}

const run = async () => {
  let meta: FixtureMeta;
  if (reuse) {
    meta = JSON.parse(await readFile(metaPath, "utf8")) as FixtureMeta;
    assert.equal(meta.archiveSha256, await sha256File(archivePath), "Public archive changed since the fixture build");
    // A stored handle is untrusted input: prove the root is still an authored
    // store under .local/managed-artifacts and its checkpoint and pin are inside.
    assertAuthoredStoreRoot(meta.handle.root);
    assertStoredFixtureHandle(projectRoot, meta.handle);
    assert(existsSync(meta.handle.checkpoint), "Fixture store is missing");
    log("reusing fixture", meta.archiveSha256.slice(0, 12));
  } else {
    meta = await buildFixture();
  }
  const handle = await readProductionApplicationHandle(meta.handle.checkpoint, meta.handle.pin);
  const state: FixtureState = existsSync(statePath)
    ? (JSON.parse(await readFile(statePath, "utf8")) as FixtureState)
    : {};

  // Per-request admission timing, attributed to the scenario currently running.
  const stageSamples = new Map<string, number[]>();
  let activeScenario: string | undefined;
  const reader = await openProductionCompositionReadStore({
    ...handle,
    onPerformanceStage: (stage, milliseconds) => {
      const key = `${activeScenario ?? "untimed"}:${stage}`;
      const values = stageSamples.get(key) ?? [];
      values.push(milliseconds);
      stageSamples.set(key, values);
    },
  });
  const writer = openProductionCompositionWriteStore(handle);
  const instrumented: CatalogReadStore = {
    ...reader,
    async acquire() {
      const started = performance.now();
      try {
        return await reader.acquire();
      } finally {
        const key = `${activeScenario ?? "untimed"}:acquire-total`;
        const values = stageSamples.get(key) ?? [];
        values.push(performance.now() - started);
        stageSamples.set(key, values);
      }
    },
  };
  const app = await buildApp({
    catalogReadStore: instrumented,
    catalogWriteStore: writer,
    catalogDatabasePath: false,
    imageCacheDirectory: false,
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert(address && typeof address === "object", "Loopback listener has no port");
    const base = `http://127.0.0.1:${address.port}`;
    log("listening", `${base} (isolated port)`);

    const results = new Map<string, Sample[]>();
    const text = (body: ArrayBuffer) => new TextDecoder().decode(body);
    let writeToken = "";
    const fetchBody = async (path: string, init?: RequestInit) => {
      const started = performance.now();
      const response = await fetch(`${base}${path}`, init);
      const body = await response.arrayBuffer();
      return { milliseconds: performance.now() - started, response, body };
    };
    const expectOk = (name: string, response: Response, body: ArrayBuffer) => {
      if (!response.ok) throw new Error(`${name}: ${response.status} ${text(body).slice(0, 500)}`);
    };
    const timed = async (name: string, path: string) => {
      const result = await fetchBody(path);
      expectOk(name, result.response, result.body);
      return { milliseconds: result.milliseconds, bytes: result.body.byteLength, status: result.response.status };
    };
    const writeJson = async (name: string, path: string, payload: unknown, method = "POST") => {
      const result = await fetchBody(path, {
        method,
        headers: { origin: base, "content-type": "application/json", "x-mtg-tool-write-token": writeToken },
        body: JSON.stringify(payload),
      });
      expectOk(name, result.response, result.body);
      return {
        milliseconds: result.milliseconds,
        bytes: result.body.byteLength,
        status: result.response.status,
        json: JSON.parse(text(result.body)) as Record<string, any>,
      };
    };
    const untimed = async (name: string, action: () => Promise<{ milliseconds: number; body: ArrayBuffer }>) => {
      const result = await action();
      log(name, `${result.milliseconds.toFixed(1)} ms setup`);
      return result.body;
    };

    // The first request after listener start is acceptance evidence on its own.
    const preSetup = new Set([
      "cardNameSearch",
      "cardNameSearchCollection",
      "cardDirectory",
      "imageSearchDefault",
      "imageSearchVersions",
      "binderList",
      "deckList",
    ]);
    const firstImmediately = preSetup.has(first);
    let firstSample: Sample | undefined;
    if (firstImmediately) {
      activeScenario = first;
      try {
        firstSample = await timed(first, preSetupPath(first));
      } finally {
        activeScenario = undefined;
      }
    }
    const health = await fetchBody("/api/health");
    expectOk("health", health.response, health.body);
    writeToken = (JSON.parse(text(health.body)) as { writeToken: string }).writeToken;

    // Setup (untimed): seed the set-less deck once and cache the export CSV.
    const collections = JSON.parse(
      text(await untimed("seed-binders", () => fetchBody("/api/collection/named/collections"))),
    ) as { state: string; collections: BinderSummary[] };
    assert.equal(collections.state, "available", "Seeded binders are unavailable");
    const knownCsv = text(
      await untimed("seed-export-csv", async () => {
        const result = await fetchBody(
          `/api/collection/named/collections/${meta.exportCollectionId}/export.csv?format=manabox-collection-csv`,
        );
        expectOk("seed-export-csv", result.response, result.body);
        return result;
      }),
    );
    assert(knownCsv.startsWith("Name,"), "Authored export CSV header missing");
    const names = await (async () => {
      const lease = await reader.acquire();
      try {
        return authoredDeckNames(lease.connection);
      } finally {
        lease.release();
      }
    })();
    const deckText = `// COMMANDER\n1 ${names[0]}\n\n${names
      .slice(1)
      .map((name) => `1 ${name}`)
      .join("\n")}\n`;
    let deckId: string | undefined = state.importedDeckId;
    if (!deckId || (await fetch(`${base}/api/decks/${deckId}`)).status !== 200) {
      const preview = await writeJson("seed-deck-preview", "/api/decks/import/file/preview", {
        content: deckText,
        format: "manabox-deck-text-v1",
      });
      const applied = await writeJson("seed-deck-apply", "/api/decks/import/file/apply", {
        content: deckText,
        format: "manabox-deck-text-v1",
        sourceContentSha256: preview.json.sourceContentSha256,
        expectedCatalogSnapshotId: preview.json.expectedCatalogSnapshotId,
        ...(preview.json.expectedCatalogReview ? { expectedCatalogReview: preview.json.expectedCatalogReview } : {}),
        title: "Latency imported deck",
        notes: "",
        preferences: unknownDeckPreferences(),
        choices: [],
      });
      deckId = (applied.json as { document: { deckId: string } }).document.deckId;
      state.importedDeckId = deckId;
      await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
      log("set-less deck imported", deckId);
    } else {
      log("set-less deck reused", deckId);
    }

    const lifecycle = async (collectionId: string): Promise<{ displayName: string; activeSnapshotId: string | null; relocatedCopies: number }> => {
      const result = JSON.parse(
        text(await untimed("cleanup-lifecycle", () => fetchBody(`/api/collection/named/collections/${collectionId}/lifecycle`))),
      ) as { displayName: string; activeSnapshotId: string | null; deletion: { relocatedCopies: number } };
      return {
        displayName: result.displayName,
        activeSnapshotId: result.activeSnapshotId,
        relocatedCopies: result.deletion.relocatedCopies,
      };
    };
    const deleteBinder = async (collectionId: string, reviewed: Awaited<ReturnType<typeof lifecycle>>) =>
      writeJson("binderDelete", `/api/collection/named/collections/${collectionId}/delete`, {
        expectedDisplayName: reviewed.displayName,
        expectedActiveSnapshotId: reviewed.activeSnapshotId,
        expectedRelocatedCopies: reviewed.relocatedCopies,
      });
    const unknownCsv = [
      "Name,Quantity",
      ...Array.from({ length: 300 }, (_, index) => `Zz Unknown Latency Card ${index + 1},1`),
    ].join("\n");
    const importPreview = (csv: string, name: string) =>
      writeJson("binderImportPreview", "/api/collection/named/import/preview", {
        csv,
        format: "auto",
        corrections: [],
        destination: { kind: "new", name },
      });
    const applyImport = async (csv: string, review: Record<string, any>) => {
      const applied = await writeJson("binderImportApply", "/api/collection/named/import/apply", {
        csv,
        format: "auto",
        contentSha256: review.preview.contentSha256,
        sourceContentSha256: review.preview.sourceContentSha256,
        destinationReviewFingerprint: review.destinationReviewFingerprint,
        expectedActiveSnapshotId: review.expectedActiveSnapshotId,
        expectedCatalogReview: review.expectedCatalogReview,
        destination: review.destination,
        acknowledgeWarnings: true,
        corrections: [],
      });
      const collectionId = (applied.json as { collectionId?: string }).collectionId;
      assert(collectionId, "Applied binder id missing");
      return { applied, collectionId };
    };

    const scenarios: Record<string, () => Promise<{ milliseconds: number; bytes: number; status?: number }>> = {
      cardNameSearch: () => timed("cardNameSearch", "/api/cards/search?q=sol&limit=10"),
      cardNameSearchCollection: () => timed("cardNameSearchCollection", "/api/cards/search?q=sol&limit=10&collectionOnly=1"),
      cardDirectory: () => timed("cardDirectory", "/api/cards/directory?q=sol&limit=24&groupPrintings=0"),
      imageSearchDefault: () => timed("imageSearchDefault", "/api/cards/search?q=arc&limit=24"),
      imageSearchVersions: () => timed("imageSearchVersions", "/api/cards/directory?q=arc&limit=24&groupPrintings=0"),
      binderList: () => timed("binderList", "/api/collection/named/collections"),
      binderExportCsv: () => timed("binderExportCsv", `/api/collection/named/collections/${meta.exportCollectionId}/export.csv?format=manabox-collection-csv`),
      binderImportPreviewKnown: () => importPreview(knownCsv, `Perf known ${randomUUID().slice(0, 8)}`),
      binderImportPreviewUnknown: () => importPreview(unknownCsv, `Perf unknown ${randomUUID().slice(0, 8)}`),
      binderImportValidate: () =>
        writeJson("binderImportValidate", "/api/collection/import/validate", {
          csv: knownCsv,
          format: "auto",
          corrections: [],
        }),
      deckList: () => timed("deckList", "/api/decks"),
      deckOpen: () => timed("deckOpen", `/api/decks/${deckId}`),
      deckValidation: () => timed("deckValidation", `/api/decks/${deckId}/validation`),
      deckLegality: () => timed("deckLegality", `/api/decks/${deckId}/legality`),
    };
    const order = Object.keys(scenarios);
    assert(order.includes(first), `--first must be one of ${order.join(", ")}`);
    order.splice(order.indexOf(first), 1);
    order.unshift(first);

    const measure = async (name: string, count: number) => {
      const values: Sample[] = [];
      for (let index = 0; index < count; index++) {
        activeScenario = name;
        try {
          values.push(await scenarios[name]!());
        } finally {
          activeScenario = undefined;
        }
      }
      results.set(name, [...(results.get(name) ?? []), ...values]);
    };
    if (firstSample) results.set(first, [firstSample]);
    for (const name of order) await measure(name, name === first && firstSample ? samples - 1 : samples);

    // Create/delete are paired per sample: create is timed, then the reviewed
    // binder is deleted outside the create sample.
    const created: { id: string; reviewed: Awaited<ReturnType<typeof lifecycle>> }[] = [];
    const createValues: Sample[] = [];
    for (let index = 0; index < samples; index++) {
      activeScenario = "binderCreate";
      let createdResult: Awaited<ReturnType<typeof writeJson>>;
      try {
        createdResult = await writeJson("binderCreate", "/api/collection/named/collections", {
          displayName: `Perf probe ${randomUUID().slice(0, 8)}`,
        });
      } finally {
        activeScenario = undefined;
      }
      const id = (createdResult.json as { collectionId: string }).collectionId;
      created.push({ id, reviewed: await lifecycle(id) });
      createValues.push({ milliseconds: createdResult.milliseconds, bytes: createdResult.bytes, status: createdResult.status });
    }
    results.set("binderCreate", createValues);
    const deleteValues: Sample[] = [];
    for (const binder of created) {
      activeScenario = "binderDelete";
      try {
        const deleted = await deleteBinder(binder.id, binder.reviewed);
        deleteValues.push({ milliseconds: deleted.milliseconds, bytes: deleted.bytes, status: deleted.status });
      } finally {
        activeScenario = undefined;
      }
    }
    results.set("binderDelete", deleteValues);

    // Apply runs preview + apply and cleans the created binder afterwards.
    const applyValues: Sample[] = [];
    for (let index = 0; index < samples; index++) {
      activeScenario = "binderImportApplyKnown";
      let preview: Awaited<ReturnType<typeof importPreview>>;
      let applied: Awaited<ReturnType<typeof writeJson>>;
      let collectionId: string;
      try {
        preview = await importPreview(knownCsv, `Perf apply ${randomUUID().slice(0, 8)}`);
        const result = await applyImport(knownCsv, preview.json);
        applied = result.applied;
        collectionId = result.collectionId;
        applyValues.push({
          milliseconds: preview.milliseconds + applied.milliseconds,
          bytes: applied.bytes,
          status: applied.status,
        });
      } finally {
        activeScenario = undefined;
      }
      await deleteBinder(collectionId, await lifecycle(collectionId));
    }
    results.set("binderImportApplyKnown", applyValues);

    const report: Record<string, any> = {
      format: "mtg-tool-latency-budget-v1",
      ownerTicket: 574,
      label,
      measuredAt: new Date().toISOString(),
      method:
        "Serial complete loopback HTTP requests against an isolated production composition store built from the public Scryfall all-cards archive; warm OS cache; the first request after listener start is recorded separately.",
      runtime: await runtimeFacts(),
      calibration: calibration(),
      fixture: meta,
      samples,
      firstScenario: first,
      firstRequestAfterListenerStart: firstImmediately,
      scenarios: Object.fromEntries(
        [...results].map(([name, values]) => [name, summarize(values, name === first && Boolean(firstSample))]),
      ),
      acquireStages: Object.fromEntries(
        [...new Set([...stageSamples.keys()].map((key) => key.split(":")[0]!))].map((scenario) => [
          scenario,
          Object.fromEntries(
            [...stageSamples]
              .filter(([key]) => key.startsWith(`${scenario}:`))
              .map(([key, values]) => [key.slice(scenario.length + 1), summarizeValues(values)]),
          ),
        ]),
      ),
      limits:
        "Warm OS cache; one machine; authored binder/deck rows over public card data; seven components (one legacy public-catalog component plus six authored refresh components); no browser render or web polling measured.",
    };
    const target = (name: string) => report.scenarios[name]?.warmP95 ?? Number.NaN;
    report.acceptance = {
      binderListUnder100: target("binderList") < 100,
      binderCreateUnder100: target("binderCreate") < 100,
      binderDeleteUnder100: target("binderDelete") < 100,
      deckListUnder100: target("deckList") < 100,
      nameSuggestionsUnder150: target("cardNameSearch") < 150,
      exportUnder1000: target("binderExportCsv") < 1000,
      unknownImportPreviewUnder1000: target("binderImportPreviewUnknown") < 1000,
      importValidateUnder1000: target("binderImportValidate") < 1000,
      deckOpenUnder500: target("deckOpen") + target("deckValidation") + target("deckLegality") < 500,
      firstRequestUnder1000: (report.scenarios[first]?.first ?? Number.NaN) < 1000,
    };
    await mkdir(ownerRoot, { recursive: true });
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    if (compare) await writeComparison(resolve(compare), report, out);
    console.log(JSON.stringify({ label, report: out, acceptance: report.acceptance, scenarios: report.scenarios }, null, 2));
  } finally {
    await app.close();
    writer.close();
    reader.close();
  }
};

function preSetupPath(name: string): string {
  switch (name) {
    case "cardNameSearch":
      return "/api/cards/search?q=sol&limit=10";
    case "cardNameSearchCollection":
      return "/api/cards/search?q=sol&limit=10&collectionOnly=1";
    case "cardDirectory":
      return "/api/cards/directory?q=sol&limit=24&groupPrintings=0";
    case "imageSearchDefault":
      return "/api/cards/search?q=arc&limit=24";
    case "imageSearchVersions":
      return "/api/cards/directory?q=arc&limit=24&groupPrintings=0";
    case "binderList":
      return "/api/collection/named/collections";
    case "deckList":
      return "/api/decks";
    default:
      throw new Error(`No pre-setup path for ${name}`);
  }
}

// ---- fixture build ----

async function buildFixture(): Promise<FixtureMeta> {
  await mkdir(join(projectRoot, ".local/managed-artifacts"), { recursive: true });
  assertAuthoredStoreRoot(ownerRoot);
  if (existsSync(ownerRoot)) throw new Error(`Refusing to overwrite ${ownerRoot}; pass --reuse or retire the authored fixture`);
  await mkdir(ownerRoot, { recursive: true });
  log("staging public archive", archivePath);
  const archiveSha256 = await sha256File(archivePath);
  const archiveStat = await stat(archivePath);
  const source = join(ownerRoot, "fixture.sqlite");
  const staged = await stageScryfallCatalog({
    historicalSchema15Fixture: true,
    compressedFilePath: archivePath,
    compressedSha256: archiveSha256,
    stagingDatabasePath: source,
    minimumRecords: minPrintings,
    batchSize: 1000,
    retrievedAt: "2026-11-10T00:00:00.000Z",
    bulkItem: {
      id: "40000000-0000-4000-8000-000000000574",
      type: "all_cards",
      name: "Public Scryfall all cards (#574 latency fixture)",
      updated_at: "2026-11-10T00:00:00.000Z",
      compressed_size: archiveStat.size,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-latency-574.gz",
    },
  });
  assert(staged.printings >= minPrintings, `Public archive held only ${staged.printings} printings`);
  log("staged", `${staged.printings} printings`);
  const lots = seedUserData(source, staged.snapshotId);
  log("seeded binders", `${lots} lots`);

  const original = openDatabase(source);
  try {
    await createVerifiedBackup(original, join(ownerRoot, "verified.sqlite"));
  } finally {
    original.close();
  }
  log("verified backup");
  const converted = join(ownerRoot, "converted");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: join(ownerRoot, "verified.sqlite"), destinationDirectory: converted });
  log("converted");
  const initial = join(ownerRoot, "store");
  await initializeProductionCatalogStore({
    conversionDirectory: converted,
    destinationDirectory: initial,
    composition: true,
    commanderFacts: true,
  });
  log("initialized composition");
  const initialCheckpoint = join(initial, "initialization.json");
  const initialHandle = await readProductionApplicationHandle(initialCheckpoint, await sha256File(initialCheckpoint));
  await activateInitialProductionComposition(initialHandle);
  log("activated");
  // Issue #574: the live store acquires a legacy and six refresh components per
  // request. The refresh components are authored and small so the fixture keeps
  // only the admission shape; the legacy component carries the public catalog.
  const refresh = await buildAuthoredRefreshComponents(initial);
  const legacyCache = createLegacyCatalogCache(initialHandle.legacy);
  const legacyLease = await legacyCache.acquire(initialHandle.legacy.identity);
  try {
    const components: ProductionMappingComponent[] = [
      ...refresh.components,
      { kind: "legacy", generationId: "legacy-baseline", receipt: initialHandle.legacy, lease: legacyLease },
    ];
    // The public catalog stays current so search, deck import and names remain
    // the full authored shapes; the refresh components add admission depth.
    const catalog = openImmutableCatalog(legacyLease);
    let legacySourceSnapshotId: string;
    try {
      legacySourceSnapshotId = catalog.sqlite
        .prepare("SELECT source_snapshot_id FROM legacy_catalog_heads WHERE provider='scryfall' AND feed='all_cards'")
        .pluck()
        .get() as string;
    } finally {
      catalog.close();
    }
    const composition = {
      components,
      currentGenerationId: "legacy-baseline",
      legacySourceSnapshotId,
      historicalFallbackOrder: [
        "refresh-6",
        "refresh-5",
        "refresh-4",
        "refresh-3",
        "refresh-2",
        "refresh-1",
      ],
    };
    const user = openDatabase(initialHandle.userPath);
    try {
      validateCatalogReferenceControl(user.sqlite, initialHandle.controls, productionCompositionExtensionFor(user.sqlite));
      const prepared = prepareProductionCompositionActivation(user.sqlite, composition);
      const pending = switchProductionActivation(user.sqlite, prepared);
      completeProductionCompositionSmoke(user.sqlite, pending, composition);
    } finally {
      user.close();
    }
  } finally {
    legacyLease.release();
    legacyCache.close();
    refresh.close();
  }
  log("seven-component composition activated");
  const backup = join(ownerRoot, "backup");
  await createProductionCompositionBackup({ ...initialHandle, destinationDirectory: backup });
  const named = join(ownerRoot, "named");
  await restoreProductionCompositionBackup({
    ...initialHandle,
    backupDirectory: backup,
    destinationDirectory: named,
    namedCollectionsUpgrade: { backupManifestSha256: await sha256File(join(backup, "backup.json")) },
  });
  log("named-collection upgrade");
  const namedCheckpoint = join(named, "restoration.json");
  const namedHandle = await readProductionApplicationHandle(namedCheckpoint, await sha256File(namedCheckpoint));
  const facet = await addRegisteredDeckFixtureFacet(namedCheckpoint, namedHandle.controls);
  log("registered-deck facet");
  const handle = await readProductionApplicationHandle(namedCheckpoint, facet.pin);
  const exportCollectionId = collectionIdByNamespace(handle.userPath, "perf-export-300");
  const largeCollectionId = collectionIdByNamespace(handle.userPath, "perf-large-20000");
  const components = count(handle.userPath, "SELECT count(*) FROM catalog_store_components");
  assert.equal(components, 7, "Authored fixture must hold seven components");
  const meta: FixtureMeta = {
    format: "latency-budget-fixture-v1",
    archive: archivePath,
    archiveSha256,
    handle: { root: named, checkpoint: namedCheckpoint, pin: facet.pin },
    printings: count(handle.userPath, "SELECT count(*) FROM catalog_printing_identities"),
    oracles: count(handle.userPath, "SELECT count(*) FROM catalog_oracle_identities"),
    components,
    exportCollectionId,
    largeCollectionId,
    bytes: await directoryBytes(ownerRoot),
  };
  await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  log("fixture complete", `${(meta.bytes / 1024 ** 3).toFixed(2)} GB`);
  return meta;
}

const REFRESH_COMPONENTS = 6;
const REFRESH_ROWS = 60;

/** Deterministic UUIDs so a rebuild produces the same authored identities. */
function authoredPrintingId(component: number, row: number): string {
  const digest = createHash("sha256").update(`latency-refresh-${component}-${row}`).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** Six small, authored refresh components beside the legacy public-catalog component. */
async function buildAuthoredRefreshComponents(
  destinationDirectory: string,
): Promise<{ components: ProductionMappingComponent[]; close(): void }> {
  const records = (await readFile(join(projectRoot, "data/fixtures/scryfall-bulk/all-cards.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const base = records[1];
  assert(base, "Authored Scryfall fixture row missing");
  const components: ProductionMappingComponent[] = [];
  const caches: { close(): void }[] = [];
  const close = () => {
    for (const component of components) component.lease.release();
    for (const cache of caches) cache.close();
  };
  try {
    for (let index = 0; index < REFRESH_COMPONENTS; index++) {
      const generationId = `refresh-${index + 1}`;
      const rows = Array.from({ length: REFRESH_ROWS }, (_, row) => ({
        ...base,
        id: authoredPrintingId(index + 1, row),
        name: `Authored Refresh ${index + 1}`,
        set: `rf${index + 1}`,
        set_name: `Authored Refresh ${index + 1}`,
        collector_number: String(row + 1),
      }));
      const archive = join(ownerRoot, `${generationId}.jsonl.gz`);
      const bytes = gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      await writeFile(archive, bytes, { flag: "wx" });
      const built = await buildProductionCandidate({
        kind: "authored-offline-archive",
        directory: join(destinationDirectory, "components", generationId),
        generationId,
        compressedFilePath: archive,
        compressedSha256: await sha256File(archive),
        batchSize: 20,
        minimumRecords: 1,
        retrievedAt: "2026-11-27T00:00:00.000Z",
        bulkItem: {
          id: `40000000-0000-4000-8000-00000000057${index + 1}`,
          type: "all_cards",
          name: `Authored refresh ${index + 1} (#574 latency fixture)`,
          updated_at: "2026-11-27T00:00:00.000Z",
          compressed_size: bytes.length,
          jsonl_download_uri: `https://data.scryfall.io/never-requested-latency-refresh-${index + 1}.gz`,
        },
      });
      const cache = createProductionCandidateCache(built.manifest);
      caches.push(cache);
      components.push({
        kind: "candidate",
        generationId,
        manifest: built.manifest,
        lease: await cache.acquire(built.identity),
      });
    }
    return { components, close };
  } catch (error) {
    close();
    throw error;
  }
}

function seedUserData(source: string, snapshotId: string): number {
  const db = openDatabase(source).sqlite;
  db.pragma("foreign_keys = OFF"); // keep the raw-handle seeding behaviour
  const at = "2026-11-10T00:00:00.000Z";
  try {
    db.pragma("journal_mode=DELETE");
    db.pragma("synchronous=OFF");
    db.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(snapshotId);
    const cards = db
      .prepare(
        `SELECT printing.printing_id, printing.oracle_id, finish.finish, printing.name, printing.set_name, printing.rarity
         FROM printings printing
         JOIN printing_finishes finish ON finish.printing_id = printing.printing_id
         WHERE printing.oracle_id IS NOT NULL AND printing.language = 'en'
           AND instr(printing.games_json, '"paper"') > 0
         ORDER BY printing.printing_id, finish.finish`,
      )
      .all() as {
      printing_id: string;
      oracle_id: string;
      finish: string;
      name: string | null;
      set_name: string | null;
      rarity: string | null;
    }[];
    assert(cards.length >= 500, "Public catalog is too small to seed binders");
    // A real installed profile carries at least one banned card; keep the
    // legality route on its normal sourced-profile path.
    const bannedOracleId = cards[0]!.oracle_id;
    const bannedName = cards[0]!.name ?? "Unknown card";
    db.prepare(
      `INSERT INTO commander_rules_profiles(profile_id,schema_version,format,effective_date,artifact_sha256,
         catalog_source_snapshot_id,source_artifact_json,installed_artifact_json,installed_at)
       VALUES ('latency-profile',1,'commander-paper-multiplayer','2026-11-10',?,?,?,?,?)`,
    ).run(
      "e".repeat(64),
      snapshotId,
      JSON.stringify({ schemaVersion: 1, profileId: "latency-profile", format: "commander-paper-multiplayer" }),
      JSON.stringify({
        schemaVersion: 1,
        artifactSha256: "e".repeat(64),
        catalogSourceSnapshotId: snapshotId,
        installedAt: at,
        profile: {
          schemaVersion: 1,
          profileId: "latency-profile",
          format: "commander-paper-multiplayer",
          effectiveDate: "2026-11-10",
          updatePolicy: "new-profile-on-source-change",
          sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map(
            (kind, index) => ({
              kind,
              url: `https://rules.example.test/${kind}`,
              retrievedAt: at,
              declaredEffectiveDate: "2026-11-10",
              contentSha256: String(index + 1).repeat(64),
            }),
          ),
          bannedOracleIds: { state: "known", value: [bannedOracleId] },
          companionBannedOracleIds: { state: "known", value: [] },
        },
        bannedCards: [{ englishName: bannedName, oracleId: bannedOracleId }],
        conditionalRestrictions: [],
      }),
      at,
    );
    db.prepare("INSERT INTO commander_rules_profile_heads VALUES ('commander-paper-multiplayer','latency-profile',?)").run(at);
    const binders = [
      { namespace: "perf-export-300", lots: 300, imported: true },
      { namespace: "perf-large-20000", lots: 20_000, imported: true },
      { namespace: "perf-small-a", lots: 50, imported: false },
      { namespace: "perf-small-b", lots: 50, imported: false },
      { namespace: "perf-small-c", lots: 50, imported: false },
    ];
    const batchFor: Record<string, string> = {
      "perf-export-300": "latency-export-batch",
      "perf-large-20000": "latency-large-batch",
    };
    const insertSource = db.prepare("INSERT INTO collection_sources VALUES(?,?,?,?)");
    const insertSnapshot = db.prepare("INSERT INTO collection_snapshots VALUES(?,?,NULL,?,?,?)");
    const insertHead = db.prepare("INSERT INTO collection_source_heads VALUES(?,?)");
    const insertLot = db.prepare(
      `INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,
         source_namespace,import_batch_id,import_row_ordinal,acquired_at,created_at)
       VALUES(?,?,?,?,'near-mint','en',?,?,?,?,?,?,?)`,
    );
    const insertMember = db.prepare("INSERT INTO collection_snapshot_lots VALUES(?,?)");
    // Imported binders keep their raw row values, which the CSV exporter
    // requires; manual binders deliberately have no import row.
    const insertBatch = db.prepare(
      `INSERT INTO import_batches(id,source_namespace,content_sha256,source_content_sha256,adapter_version,status,created_at,applied_at)
       VALUES (?,?,?,?,'manabox-export-v2','applied',?,?)`,
    );
    for (const binder of binders)
      if (binder.imported)
        insertBatch.run(batchFor[binder.namespace], binder.namespace, "c".repeat(64), "d".repeat(64), at, at);
    const insertRow = db.prepare(
      "INSERT INTO import_rows(batch_id,row_ordinal,raw_values_json,resolution_state,resolution_json,resolved_oracle_id,resolved_printing_id) VALUES(?,?,?,?,?,?,?)",
    );
    let total = 0;
    db.transaction(() => {
      for (const binder of binders) {
        const snapshot = `latency-snapshot-${binder.namespace}`;
        const batch = batchFor[binder.namespace] ?? null;
        insertSource.run(binder.namespace, binder.imported ? "import" : "manual", at, at);
        insertSnapshot.run(
          snapshot,
          binder.namespace,
          batch,
          binder.imported ? "import-replace" : "manual-edit",
          at,
        );
        insertHead.run(binder.namespace, snapshot);
        for (let index = 0; index < binder.lots; index++) {
          const card = cards[(index * 7_919 + binder.namespace.length) % cards.length]!;
          const id = randomUUID();
          if (binder.imported && batch) {
            const ordinal = index + 1;
            insertRow.run(
              batch,
              ordinal,
              JSON.stringify({
                quantity: String(1 + (index % 4)),
                set_name: card.set_name ?? "Unknown set",
                rarity: card.rarity ?? "common",
                manabox_id: String(900_000 + ordinal),
                misprint: "false",
                altered: "false",
                purchase_currency: "USD",
              }),
              "matched",
              '{"method":"printing-id"}',
              card.oracle_id,
              card.printing_id,
            );
            insertLot.run(id, card.oracle_id, card.printing_id, card.finish, 1 + (index % 4), "import", binder.namespace, batch, ordinal, at, at);
          } else {
            insertLot.run(id, card.oracle_id, card.printing_id, card.finish, 1 + (index % 4), "manual", binder.namespace, null, null, at, at);
          }
          insertMember.run(snapshot, id);
          total++;
        }
      }
    })();
    return total;
  } finally {
    db.close();
  }
}

function authoredDeckNames(connection: DatabaseConnection): string[] {
  const names = connection.sqlite
    .prepare(
      `SELECT DISTINCT name FROM oracle_cards
         WHERE length(name) BETWEEN 3 AND 48
           AND name NOT LIKE '%,%' AND name NOT LIKE '%"%' AND name NOT LIKE '%//%'
         ORDER BY name`,
    )
    .pluck()
    .all() as string[];
  assert(names.length >= 120, "Public catalog primary names are too few for an authored deck");
  const step = Math.max(1, Math.floor(names.length / 99));
  return names.filter((_, index) => index % step === 0).slice(0, 99);
}

function count(userPath: string, sql: string): number {
  const db = openDatabase(userPath, { readonly: true, fileMustExist: true }).sqlite;
  try {
    return db.prepare(sql).pluck().get() as number;
  } finally {
    db.close();
  }
}

function collectionIdByNamespace(userPath: string, namespace: string): string {
  const db = openDatabase(userPath, { readonly: true, fileMustExist: true }).sqlite;
  try {
    const id = db.prepare("SELECT id FROM named_collections WHERE source_namespace=?").pluck().get(namespace) as
      | string
      | undefined;
    assert(id, `Seeded binder namespace ${namespace} has no identity`);
    return id;
  } finally {
    db.close();
  }
}

async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    total += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size;
  }
  return total;
}

// ---- report helpers ----

async function writeComparison(baselinePath: string, report: Record<string, any>, reportPath: string) {
  const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as Record<string, any>;
  const scenarios = new Set([...Object.keys(baseline.scenarios ?? {}), ...Object.keys(report.scenarios ?? {})]);
  const rows = [...scenarios].map((name) => {
    const before = baseline.scenarios?.[name]?.warmP95;
    const after = report.scenarios?.[name]?.warmP95;
    const change = typeof before === "number" && typeof after === "number" && before > 0
      ? `${(((after - before) / before) * 100).toFixed(0)}%`
      : "";
    return `| ${name} | ${formatMilliseconds(before)} | ${formatMilliseconds(after)} | ${change} |`;
  });
  const table = [
    `## ${baseline.label ?? "before"} → ${report.label ?? "after"} (p95 ms, complete loopback request)`,
    "",
    "| Scenario | Before | After | Change |",
    "| --- | ---: | ---: | ---: |",
    ...rows,
    "",
    `Before report: \`${baselinePath}\``,
    `After report: \`${reportPath}\``,
    "",
  ].join("\n");
  const comparisonPath = reportPath.replace(/\.json$/u, "-compare.md");
  await writeFile(comparisonPath, table);
  process.stderr.write(table);
}
function formatMilliseconds(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : "—";
}

/** Same-process CPU control, so an externally loaded PC is visible next to the timings. */
function calibration() {
  const buffer = Buffer.alloc(32 * 1024 * 1024, 7);
  const values: number[] = [];
  for (let index = 0; index < 3; index++) {
    const started = performance.now();
    createHash("sha256").update(buffer).digest("hex");
    values.push(performance.now() - started);
  }
  return { sha256_32mb_ms: summarizeValues(values) };
}

async function runtimeFacts() {
  const probe = openDatabase(":memory:").sqlite;
  try {
    return {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      os: release(),
      cpu: cpus()[0]?.model,
      ramBytes: totalmem(),
      sqlite: probe.prepare("SELECT sqlite_version()").pluck().get(),
    };
  } finally {
    probe.close();
  }
}
function summarizeValues(values: number[]): { samples: number; median: number; p95: number; min: number; max: number } {
  const sorted = values.toSorted((left, right) => left - right);
  return {
    samples: sorted.length,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0,
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
  };
}
function summarize(values: Sample[], coldFirst = false): Summary {
  const all = summarizeValues(values.map((value) => value.milliseconds));
  const warm = summarizeValues((coldFirst ? values.slice(1) : values).map((value) => value.milliseconds));
  return {
    ...all,
    warmSamples: coldFirst ? Math.max(0, values.length - 1) : values.length,
    warmMedian: warm.median,
    warmP95: warm.p95,
    first: values[0]?.milliseconds ?? 0,
    bytes: values[0]?.bytes ?? 0,
  };
}

function unknownDeckPreferences() {
  const unknown = { state: "unknown", reason: "not-provided" };
  return {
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
  };
}

await run();
