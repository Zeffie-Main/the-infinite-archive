// Authored production HTTP fixture. URI mode is isolated in a Node child.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CatalogReadStore,
  CatalogReviewBinding,
  CatalogWriteStore,
  CollectionImportResolution,
} from "@mtg-tool/data";
import { CatalogUserWriteError, getBinderPresentation, parseGenericCollectionCsv } from "@mtg-tool/data";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { ProductionStores } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { reviewedImportResolutionCache } from "./routes/named-collections.js";

const childFlag = "--authored-named-api-child";
const expected = {
  privateInputUsed: false,
  selectable: false,
  realProductionUpgrade: true,
  readOnlyReviews: true,
  publicDestinationAuthority: true,
  equalNullHeadsBound: true,
  distinctPhysicalHoldings: true,
  replacementPreservesOtherHistory: true,
  identicalReimportAdds: true,
  warningsRequireAcknowledgement: true,
  strictReviewEcho: true,
  staleHeadAndWriterAuthority: true,
  reviewedPreviewReuse: true,
  cacheLifecycle: true,
  unavailableStates: true,
  securityAndNoStore: true,
  abortReleasedAcquiredLease: true,
  reopenExact: true,
  originalRowsAndComponentPins: true,
  freshCorruptVerifier503: true,
  balancedLeases: true,
  scopedOverviewTotals: true,
  scopedDetailIsolation: true,
  scopedCardGrouping: true,
  scopedLotIsolation: true,
  scopedHistory: true,
  scopedSets: true,
  scopedUnknownAndMalformed: true,
  scopedProtectedReads: true,
  mainCompatibility: true,
  renameImportedAndManual: true,
  renamePreservation: true,
  renameNoOp: true,
  renameGuards: true,
  binderPresentation: true,
  renameUnavailable: true,
  exportScopedIsolation: true,
  exportFailsClosed: true,
  mediaNamedTargetPin: true,
  mediaTerminalPins: true,
  mediaConcurrentReservation: true,
  mediaShutdownDuringAcquire: true,
};

async function runChild() {
  const data = await import("../../../packages/data/scripts/named-collection-api-fixture.js");
  const { buildApp } = await import("./app.js");
  const { MAX_COLLECTION_BYTES } = await import("./routes/shared.js");
  const fixture = await data.createNamedCollectionFixture();
  const results: Partial<typeof expected> = { privateInputUsed: false, selectable: false };
  const apps = new Set<FastifyInstance>();
  const separateStores = new Set<ProductionStores>();
  let succeeded = false;
  let nowMillis = Date.parse("2026-10-10T12:00:00.000Z");
  let beforeApply: (() => Promise<void>) | undefined;
  let afterAcquire: (() => Promise<void>) | undefined;
  const counts = fixture.counted.counters;
  const sourceRowsBefore = await fixture.originalRows();
  const componentPinsBefore = await fixture.componentHashes();
  const reader: CatalogReadStore = {
    async acquire() {
      const lease = await fixture.counted.reader.acquire();
      const hook = afterAcquire;
      afterAcquire = undefined;
      if (hook) await hook();
      return lease; // Preserve the core-issued WeakMap identity.
    },
  };
  const writer: CatalogWriteStore = {
    async apply(lease, plan) {
      const hook = beforeApply;
      beforeApply = undefined;
      if (hook) await hook();
      try {
        return await fixture.counted.writer.apply(lease, plan);
      } catch (error) {
        // The authored fixture loads source modules while the route loads the
        // built package in this worktree; preserve the route-visible class.
        if (
          error instanceof Error &&
          error.name === "CatalogUserWriteError" &&
          (error as { status?: unknown }).status !== undefined
        ) {
          const status = (error as { status: 400 | 409 | 503 }).status;
          throw new CatalogUserWriteError(error.message, status, { cause: error });
        }
        throw error;
      }
    },
  };
  const baseOptions = {
    catalogReadStore: reader,
    catalogWriteStore: writer,
    serveWeb: false as const,
    imageCacheDirectory: false as const,
    catalogDatabasePath: false as const,
    now: () => new Date(nowMillis),
  };
  const listUrl = "/api/collection/named/destinations";
  const previewUrl = "/api/collection/named/import/preview";
  const applyUrl = "/api/collection/named/import/apply";
  const existing = (collectionId: string) => ({ kind: "existing" as const, collectionId });
  const a = existing(fixture.ids.idA),
    b = existing(fixture.ids.idB);

  async function request(app: FastifyInstance, options: InjectOptions, status: number) {
    const response = await app.inject(options);
    assert.equal(response.statusCode, status, `${options.method ?? "GET"} ${String(options.url)}: ${response.body}`);
    assert.equal(response.headers["cache-control"], "no-store");
    return response;
  }
  async function openApp(options: Parameters<typeof buildApp>[0] = baseOptions) {
    const app = await buildApp(options);
    apps.add(app);
    const health = await request(app, { url: "/api/health" }, 200);
    const token = health.json().writeToken as string;
    assert.equal(typeof token, "string");
    return {
      app,
      token,
      headers: {
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
      },
    };
  }
  type Owner = Awaited<ReturnType<typeof openApp>>;
  async function preview(owner: Owner, csv: string, destination: object, extras: Record<string, unknown> = {}) {
    const before = await fixture.takeSnapshot();
    const importId = randomUUID();
    const response = await request(
      owner.app,
      {
        method: "POST",
        url: previewUrl,
        headers: { ...owner.headers, "x-mtg-tool-import-id": importId },
        payload: { csv, destination, ...extras },
      },
      200,
    );
    const progress = (await request(owner.app, { url: `/api/collection/import/progress/${importId}` }, 200)).json() as {
      phase: string;
      percent: number;
      done: boolean;
    };
    assert.equal(progress.phase, "matching");
    assert.equal(progress.done, false);
    assert(progress.percent >= 5 && progress.percent <= 55);
    assert.deepEqual(await fixture.takeSnapshot(), before, "Preview must preserve every user table/control/sequence");
    const result = response.json();
    assert.equal(result.preview.sourceContentSha256.length, 64);
    assert.equal(result.preview.contentSha256.length, 64);
    const serial = JSON.stringify(result);
    assert(!serial.includes("sourceNamespace"));
    for (const namespace of [fixture.ids.nsA, fixture.ids.nsB, fixture.ids.manualNamespace])
      assert(!serial.includes(namespace));
    return result;
  }
  function applyBody(csv: string, reviewed: Awaited<ReturnType<typeof preview>>, extras: Record<string, unknown> = {}) {
    return {
      csv,
      destination: reviewed.destination,
      contentSha256: reviewed.preview.contentSha256,
      sourceContentSha256: reviewed.preview.sourceContentSha256,
      destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
      expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
      expectedCatalogReview: reviewed.expectedCatalogReview,
      ...extras,
    };
  }
  async function refuse(owner: Owner, payload: object, status: number, code?: string) {
    const before = await fixture.takeSnapshot();
    const response = await request(
      owner.app,
      { method: "POST", url: applyUrl, headers: owner.headers, payload },
      status,
    );
    if (code) assert.equal(response.json().code, code);
    assert.deepEqual(await fixture.takeSnapshot(), before, "Refusal must preserve all rows, sequences and authority");
    return response;
  }
  async function apply(
    owner: Owner,
    csv: string,
    reviewed: Awaited<ReturnType<typeof preview>>,
    extras: Record<string, unknown> = {},
  ) {
    const importId = randomUUID();
    const response = await request(
      owner.app,
      {
        method: "POST",
        url: applyUrl,
        headers: { ...owner.headers, "x-mtg-tool-import-id": importId },
        payload: applyBody(csv, reviewed, extras),
      },
      200,
    );
    const progress = (await request(owner.app, { url: `/api/collection/import/progress/${importId}` }, 200)).json() as {
      phase: string;
      percent: number;
      done: boolean;
    };
    assert.equal(progress.phase, "saving");
    assert.equal(progress.percent, 100);
    assert.equal(progress.done, true);
    return response.json();
  }
  const renameUrl = (id: string) => `/api/collection/named/collections/${id}`;
  async function rename(owner: Owner, id: string, payload: object, status = 200) {
    const response = await request(
      owner.app,
      { method: "PATCH", url: renameUrl(id), headers: owner.headers, payload },
      status,
    );
    return response.json();
  }
  async function refuseRename(owner: Owner, id: string, payload: object, status: number, code?: string) {
    const before = await fixture.takeSnapshot();
    const response = await request(
      owner.app,
      { method: "PATCH", url: renameUrl(id), headers: owner.headers, payload },
      status,
    );
    if (code) assert.equal(response.json().code, code);
    assert.deepEqual(
      await fixture.takeSnapshot(),
      before,
      "Rename refusal must preserve every row, sequence and authority",
    );
    return response;
  }
  const qty = (state: Awaited<ReturnType<typeof fixture.sourceState>>) =>
    state.lots.reduce((sum, row) => sum + Number(row.quantity), 0);
  async function epochWrite(timestamp: string) {
    await fixture.withLease(async (lease) =>
      fixture.stores.writer.apply(lease, {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply(user) {
          user.sqlite
            .prepare("UPDATE collection_sources SET updated_at=? WHERE namespace=?")
            .run(timestamp, fixture.ids.nsA);
        },
      }),
    );
  }
  // Polls a condition with a real (non-weakened) failure deadline; used only to
  // await asynchronous terminal job state, never to relax an assertion.
  async function waitUntil(condition: () => boolean | Promise<boolean>, message: string, timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(await condition(), message);
  }

  try {
    const primary = await openApp();
    results.realProductionUpgrade = true;
    const start = await fixture.takeSnapshot();
    const listed = (await request(primary.app, { url: listUrl }, 200)).json();
    assert.equal(listed.state, "available");
    assert(
      listed.destinations.some(
        (row: { collectionId: string; kind: string }) =>
          row.collectionId === fixture.ids.manualId && row.kind === "manual",
      ),
    );
    assert(!JSON.stringify(listed).includes("sourceNamespace"));
    for (const ns of [fixture.ids.nsA, fixture.ids.nsB, fixture.ids.manualNamespace])
      assert(!JSON.stringify(listed).includes(ns));
    await request(primary.app, { url: `${listUrl}?sourceNamespace=private` }, 400);
    const pa = await preview(primary, fixture.csvA, a),
      pb = await preview(primary, fixture.csvA, b);
    assert.equal(pa.expectedActiveSnapshotId, null);
    assert.equal(pb.expectedActiveSnapshotId, null);
    assert.equal(pa.preview.contentSha256, pb.preview.contentSha256);
    assert.notEqual(pa.destinationReviewFingerprint, pb.destinationReviewFingerprint);
    await refuse(primary, { ...applyBody(fixture.csvA, pa), destination: b }, 409);
    assert.deepEqual(await fixture.takeSnapshot(), start);
    // The header-driven tracker is terminal after a refused apply and never
    // reports 100, so a failed import cannot look finished to the poller.
    const failedImportId = randomUUID();
    await request(
      primary.app,
      {
        method: "POST",
        url: applyUrl,
        headers: { ...primary.headers, "x-mtg-tool-import-id": failedImportId },
        payload: { ...applyBody(fixture.csvA, pa), destination: b },
      },
      409,
    );
    const failedProgress = (
      await request(primary.app, { url: `/api/collection/import/progress/${failedImportId}` }, 200)
    ).json() as { phase: string; percent: number; done: boolean };
    assert.equal(failedProgress.done, true);
    assert.equal(failedProgress.phase, "preparing");
    assert(failedProgress.percent < 100, "A failed import must never report 100");
    assert.deepEqual(await fixture.takeSnapshot(), start);
    results.equalNullHeadsBound = results.readOnlyReviews = true;

    // New server proposal uses distinct content so it does not change A/B's acknowledgement scenario.
    const proposalCsv = fixture.csvA.replace(",2,foil", ",7,foil");
    const proposal = await preview(primary, proposalCsv, { kind: "new", name: "Server Proposed" });
    await refuse(
      primary,
      {
        ...applyBody(proposalCsv, proposal),
        destination: { ...proposal.destination, proposedSourceNamespace: fixture.ids.nsB },
      },
      400,
    );
    const proposedReport = await apply(primary, proposalCsv, proposal);
    assert.equal(proposedReport.collectionId, proposal.destination.proposedCollectionId);
    await fixture.withLease((lease) => {
      const row = lease.connection.sqlite
        .prepare("SELECT id,source_namespace,display_name FROM named_collections WHERE id=?")
        .get(proposedReport.collectionId) as { id: string; source_namespace: string; display_name: string };
      assert.equal(row.display_name, "Server Proposed");
      assert.match(row.source_namespace, /^collection-[0-9a-f-]{36}$/u);
      assert.notEqual(row.id, row.source_namespace.slice("collection-".length));
    });
    results.publicDestinationAuthority = true;

    const appliedA = await apply(primary, fixture.csvA, await preview(primary, fixture.csvA, a));
    assert.equal(appliedA.state, "applied");
    assert.equal(appliedA.quantity, 2);
    assert.equal(appliedA.rows, 1);
    const reviewedB = await preview(primary, fixture.csvA, b);
    assert.equal(
      Object.hasOwn(reviewedB, "warnings"),
      false,
      "The same CSV must import into another binder without a duplicate-holdings warning",
    );
    const appliedB = await apply(primary, fixture.csvA, reviewedB);
    assert.equal(appliedB.state, "applied");
    assert.equal(appliedB.collectionId, fixture.ids.idB);
    const stateA = await fixture.sourceState(fixture.ids.nsA),
      stateB = await fixture.sourceState(fixture.ids.nsB);
    assert.equal(qty(stateA), 2);
    assert.equal(qty(stateB), 2);
    assert.equal(qty(stateA) + qty(stateB), 4);
    assert.equal(stateA.lots.length, 1);
    assert.equal(stateB.lots.length, 1);
    assert.notEqual(stateA.lots[0]!.id, stateB.lots[0]!.id);
    assert.notEqual(stateA.head, stateB.head);
    results.distinctPhysicalHoldings = true;
    await apply(primary, fixture.csvB, await preview(primary, fixture.csvB, a));
    assert.equal(qty(await fixture.sourceState(fixture.ids.nsA)), 7);
    assert.deepEqual(await fixture.sourceState(fixture.ids.nsB), stateB);
    assert.deepEqual(await fixture.originalRows(), sourceRowsBefore);
    results.replacementPreservesOtherHistory = true;

    // Scoped overview/detail/history reads over the real split store: A=7 (2+5)
    // and B=2 are independent, same-printing, physically distinct lots.
    const namedBase = "/api/collection/named/collections";
    const historyStateA = await fixture.sourceState(fixture.ids.nsA);
    const historyStateB = await fixture.sourceState(fixture.ids.nsB);
    const overview = (await request(primary.app, { url: namedBase }, 200)).json();
    assert.equal(overview.state, "available");
    const overviewSerial = JSON.stringify(overview);
    assert(!overviewSerial.includes("collection-"), "Overview must not leak generated namespaces");
    assert(!overviewSerial.includes("primary-collection"));
    assert(!overviewSerial.includes(fixture.ids.manualNamespace));
    assert(!overviewSerial.includes("sourceNamespace"));
    const overviewSummary = (collectionId: string) => {
      const row = overview.collections.find((item: { collectionId: string }) => item.collectionId === collectionId);
      assert(row, `Overview must include ${collectionId}`);
      return row;
    };
    const summaryA = overviewSummary(fixture.ids.idA);
    const summaryB = overviewSummary(fixture.ids.idB);
    const mainSummary = overview.collections.find(
      (item: { displayName: string }) => item.displayName === "Main collection",
    );
    assert(mainSummary, "Main collection must appear in the overview");
    assert.deepEqual(
      { totalLots: summaryA.totalLots, totalQuantity: summaryA.totalQuantity, kind: summaryA.kind },
      { totalLots: 2, totalQuantity: 7, kind: "import" },
    );
    assert.deepEqual(
      { totalLots: summaryB.totalLots, totalQuantity: summaryB.totalQuantity, kind: summaryB.kind },
      { totalLots: 1, totalQuantity: 2, kind: "import" },
    );
    // The fixture catalog carries a known foil observation; the same printing
    // must value A and B independently, while a lot-less collection stays unknown.
    assert.equal(summaryA.currentValue.state, "known");
    assert.equal(summaryB.currentValue.state, "known");
    assert.equal(summaryA.currentValue.pricedLots, 2);
    assert.equal(summaryA.currentValue.pricedQuantity, 7);
    assert.equal(summaryB.currentValue.pricedLots, 1);
    assert.equal(summaryB.currentValue.pricedQuantity, 2);
    assert.notEqual(summaryA.currentValue.amount, summaryB.currentValue.amount);
    assert.deepEqual(mainSummary.currentValue, {
      state: "unknown",
      reason: "no-known-prices",
      pricedLots: 0,
      pricedQuantity: 0,
    });
    results.scopedOverviewTotals = true;

    const detailA = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}` }, 200)).json();
    const detailB = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idB}` }, 200)).json();
    assert.equal(detailA.collectionId, fixture.ids.idA);
    assert.equal(detailA.totalQuantity, 7);
    assert.equal(detailA.items.length, 2);
    assert.equal(detailA.items[0].collectionId, fixture.ids.idA);
    assert.equal(detailB.collectionId, fixture.ids.idB);
    assert.equal(detailB.totalQuantity, 2);
    assert.equal(detailB.items.length, 1);
    const lotA = detailA.items[0].lotId as string;
    const lotB = detailB.items[0].lotId as string;
    assert.notEqual(lotA, lotB);
    for (const detail of [detailA, detailB]) {
      const serial = JSON.stringify(detail);
      assert(!serial.includes("sourceNamespace"));
      assert(!serial.includes("collection-"));
      assert(!serial.includes("primary-collection"));
    }
    results.scopedDetailIsolation = true;

    // Grouped card pages and card= filtering share the scoped detail contract.
    assert.equal(Object.hasOwn(detailA, "matchingCards"), false);
    assert(detailA.items.every((item: Record<string, unknown>) => !Object.hasOwn(item, "group")));
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?group=printing` }, 400);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?card=not-a-uuid` }, 400);
    const groupedA = (
      await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?group=card&limit=300` }, 200)
    ).json();
    assert.equal(typeof groupedA.matchingCards, "number");
    assert(groupedA.matchingCards > 0);
    assert.equal(groupedA.matchingLots, detailA.matchingLots);
    assert.equal(groupedA.matchingQuantity, detailA.matchingQuantity);
    assert.equal(groupedA.totalLots, detailA.totalLots);
    assert.equal(groupedA.totalQuantity, detailA.totalQuantity);
    assert.deepEqual(groupedA.currentValue, detailA.currentValue);
    assert.equal(groupedA.items.length, groupedA.matchingCards);
    let groupedLots = 0;
    let groupedQuantity = 0;
    let groupedValue = 0;
    for (const item of groupedA.items as Array<{
      oracleId?: string;
      quantity: number;
      group?: { lots: number; versions: number; quantity: number; pricedQuantity: number; value: string | null };
    }>) {
      assert(item.group, "Grouped entries must carry group facts");
      assert(item.group.lots > 0 && item.group.quantity > 0);
      assert(item.group.pricedQuantity >= 0 && item.group.pricedQuantity <= item.group.quantity);
      groupedLots += item.group.lots;
      groupedQuantity += item.group.quantity;
      groupedValue += item.group.value === null ? 0 : Number(item.group.value);
    }
    assert.equal(groupedLots, groupedA.matchingLots);
    assert.equal(groupedQuantity, groupedA.matchingQuantity);
    if (groupedA.currentValue.state === "known") {
      assert(Math.abs(groupedValue - Number(groupedA.currentValue.amount)) <= 0.01);
    }
    const cardOracles = [
      ...new Set(
        (detailA.items as Array<{ oracleId?: string }>).flatMap((item) => (item.oracleId ? [item.oracleId] : [])),
      ),
    ];
    assert(cardOracles.length > 0, "Fixture lots must resolve an Oracle identity");
    const oracleId = cardOracles[0]!;
    const cardLots = (
      await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?card=${oracleId}` }, 200)
    ).json();
    assert.equal(Object.hasOwn(cardLots, "matchingCards"), false);
    assert(cardLots.items.length > 0);
    assert(cardLots.items.every((item: { oracleId?: string }) => item.oracleId === oracleId));
    const groupedCard = (
      await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?group=card&card=${oracleId}` }, 200)
    ).json();
    assert.equal(groupedCard.matchingCards, 1);
    assert.equal(groupedCard.items.length, 1);
    assert.equal(groupedCard.items[0].oracleId, oracleId);
    assert.equal(groupedCard.items[0].group.lots, cardLots.items.length);
    assert.equal(
      groupedCard.items[0].group.quantity,
      cardLots.items.reduce((sum: number, item: { quantity: number }) => sum + item.quantity, 0),
    );
    assert.equal(groupedCard.matchingLots, cardLots.matchingLots);
    assert.equal(groupedCard.matchingQuantity, cardLots.matchingQuantity);
    results.scopedCardGrouping = true;

    // Filters/paging stay on the selected collection and malformed filters are refused.
    const encodeFilters = (filters: unknown) => encodeURIComponent(JSON.stringify(filters));
    const filteredA = (
      await request(
        primary.app,
        {
          url: `${namedBase}/${fixture.ids.idA}?filters=${encodeFilters([
            { kind: "quantity", operator: "eq", value: 5 },
          ])}`,
        },
        200,
      )
    ).json();
    assert.equal(filteredA.matchingLots, 1);
    assert.equal(filteredA.matchingQuantity, 5);
    const excludedA = (
      await request(
        primary.app,
        {
          url: `${namedBase}/${fixture.ids.idA}?filters=${encodeFilters([{ kind: "finish", value: "nonfoil" }])}`,
        },
        200,
      )
    ).json();
    assert.equal(excludedA.matchingLots, 0);
    const pagedA = (
      await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?limit=1&offset=0` }, 200)
    ).json();
    assert.deepEqual(
      { limit: pagedA.limit, offset: pagedA.offset, items: pagedA.items.length },
      { limit: 1, offset: 0, items: 1 },
    );
    await request(
      primary.app,
      {
        url: `${namedBase}/${fixture.ids.idA}?filters=${encodeFilters([{ kind: "language", value: "unknown" }])}`,
      },
      400,
    );

    const ownLot = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idB}/lots/${lotB}` }, 200)).json();
    assert.equal(ownLot.collectionId, fixture.ids.idB);
    assert.equal(ownLot.item.lotId, lotB);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/lots/${lotB}` }, 404);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idB}/lots/${lotA}` }, 404);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/lots/not-a-uuid` }, 400);
    results.scopedLotIsolation = true;

    const historyA = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/history` }, 200)).json();
    const historyB = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idB}/history` }, 200)).json();
    assert.equal(historyA.collectionId, fixture.ids.idA);
    assert.equal(historyA.total, historyStateA.snapshots.length);
    assert(historyA.entries.some((entry: { isActive: boolean }) => entry.isActive));
    assert.equal(historyB.collectionId, fixture.ids.idB);
    assert.equal(historyB.total, historyStateB.snapshots.length);
    assert(!JSON.stringify(historyA).includes("collection-"));
    results.scopedHistory = true;

    const setsA = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/sets?q=tst` }, 200)).json();
    const setsB = (await request(primary.app, { url: `${namedBase}/${fixture.ids.idB}/sets?q=tst` }, 200)).json();
    assert.equal(setsA.collectionId, fixture.ids.idA);
    assert.equal(setsA.totalSets, 1);
    assert.equal(setsA.sets[0].setCode, "tst");
    assert.equal(setsA.sets[0].totalCards, 1);
    // A/B hold the Japanese fixture printing, so the English tst position shows 0.
    assert.equal(setsA.sets[0].ownedCards, 0);
    assert.equal(setsB.collectionId, fixture.ids.idB);
    assert.equal(setsB.sets[0].ownedCards, 0);
    assert.equal(
      (await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/sets?q=tst&hideUnowned=1` }, 200)).json()
        .totalSets,
      0,
    );
    // An English-based collection owns the same-set position and must not inherit
    // Main's or A/B's holdings.
    const englishCsv = "scryfall_id,quantity,finish\n20000000-0000-4000-8000-000000000002,3,nonfoil\n";
    const englishReview = await preview(primary, englishCsv, { kind: "new", name: "English holdings" });
    const englishApplied = await apply(primary, englishCsv, englishReview);
    const setsEnglish = (
      await request(primary.app, { url: `${namedBase}/${englishApplied.collectionId}/sets?q=tst&hideUnowned=1` }, 200)
    ).json();
    assert.equal(setsEnglish.collectionId, englishApplied.collectionId);
    assert.equal(setsEnglish.totalSets, 1);
    assert.equal(setsEnglish.sets[0].setCode, "tst");
    assert.equal(setsEnglish.sets[0].ownedCards, 1);
    assert(!JSON.stringify(setsEnglish).includes("collection-"));
    assert(!JSON.stringify(setsEnglish).includes("sourceNamespace"));
    const setsManualAll = (
      await request(primary.app, { url: `${namedBase}/${fixture.ids.manualId}/sets?q=tst` }, 200)
    ).json();
    assert.equal(setsManualAll.sets[0].ownedCards, 0);
    assert.equal(
      (await request(primary.app, { url: `${namedBase}/${fixture.ids.manualId}/sets?q=tst&hideUnowned=1` }, 200)).json()
        .totalSets,
      0,
    );
    const setsMainAll = (
      await request(primary.app, { url: `${namedBase}/${mainSummary.collectionId}/sets?q=tst` }, 200)
    ).json();
    assert.equal(setsMainAll.sets[0].ownedCards, 0);
    assert.equal(
      (
        await request(primary.app, { url: `${namedBase}/${mainSummary.collectionId}/sets?q=tst&hideUnowned=1` }, 200)
      ).json().totalSets,
      0,
    );
    results.scopedSets = true;

    await request(primary.app, { url: `${namedBase}/${randomUUID()}` }, 404);
    await request(primary.app, { url: `${namedBase}/not-a-uuid` }, 400);
    await request(primary.app, { url: `${namedBase}?sourceNamespace=private` }, 400);
    // Strict query shapes and transport guards on the new reads.
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?sourceNamespace=private` }, 400);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/lots/${lotA}?x=1` }, 400);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/sets?sort=tst&unexpected=1` }, 400);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}?q=a&q=b` }, 400);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/sets?q=a&q=b` }, 400);
    await request(primary.app, { url: `${namedBase}/${fixture.ids.idA}/sets`, headers: { host: "evil.example" } }, 403);
    await request(
      primary.app,
      { url: `${namedBase}/${fixture.ids.idA}/history`, headers: { origin: "https://evil.example" } },
      403,
    );
    results.scopedUnknownAndMalformed = true;
    results.scopedProtectedReads = true;

    const mainPage = (await request(primary.app, { url: "/api/collection" }, 200)).json();
    assert.equal(mainPage.sourceNamespace, "primary-collection");
    assert.equal(mainPage.totalQuantity, 0);
    await request(primary.app, { url: namedBase, headers: { host: "evil.example" } }, 403);
    results.scopedProtectedReads = true;
    results.mainCompatibility = true;

    const repeatedB = await preview(primary, fixture.csvA, b);
    const repeatedBApplied = await apply(primary, fixture.csvA, repeatedB);
    assert.equal(repeatedBApplied.state, "applied");
    assert.notEqual(repeatedBApplied.snapshotId, stateB.head);
    assert.equal(qty(await fixture.sourceState(fixture.ids.nsB)), 4);
    results.identicalReimportAdds = true;

    // Guarded rename of an existing imported/manual collection: metadata only,
    // atomic expected-label compare, and a no-op for the same normalized label.
    const nsAStateBeforeRename = await fixture.sourceState(fixture.ids.nsA);
    const rowsBeforeRename = await fixture.originalRows();
    const snapshotBeforeRename = await fixture.takeSnapshot();
    assert.deepEqual(
      await rename(primary, fixture.ids.idA, {
        displayName: "  Cafe\u0301 Cube  ",
        expectedDisplayName: "Alpha",
      }),
      {
        collectionId: fixture.ids.idA,
        displayName: "Caf\u00e9 Cube",
        accentColor: null,
        coverImage: null,
      },
    );
    const afterRenameA = await fixture.takeSnapshot();
    // Only the identity metadata and the revision epoch may move.
    const changedDigests = Object.keys(afterRenameA.digests)
      .filter(
        (table) => JSON.stringify(afterRenameA.digests[table]) !== JSON.stringify(snapshotBeforeRename.digests[table]),
      )
      .sort();
    assert.deepEqual(changedDigests, ["catalog_reference_control", "named_collections"]);
    assert.equal(afterRenameA.sequences, snapshotBeforeRename.sequences);
    assert.equal(afterRenameA.schema, snapshotBeforeRename.schema);
    assert.deepEqual(afterRenameA.activation.head, snapshotBeforeRename.activation.head);
    assert.equal(afterRenameA.reference.gateRevision, snapshotBeforeRename.reference.gateRevision);
    assert.notEqual(afterRenameA.reference.referenceEpoch, snapshotBeforeRename.reference.referenceEpoch);
    assert.deepEqual(await fixture.sourceState(fixture.ids.nsA), nsAStateBeforeRename);
    assert.deepEqual(await fixture.originalRows(), rowsBeforeRename);
    await fixture.withLease((lease) => {
      const row = lease.connection.sqlite
        .prepare(
          `SELECT n.id,n.source_namespace,n.display_name,n.name_key,n.created_at,n.updated_at,s.source_kind
             FROM named_collections n JOIN collection_sources s ON s.namespace=n.source_namespace WHERE n.id=?`,
        )
        .get(fixture.ids.idA) as Record<string, string>;
      assert.equal(row.id, fixture.ids.idA);
      assert.equal(row.source_namespace, fixture.ids.nsA);
      assert.equal(row.display_name, "Caf\u00e9 Cube");
      assert.equal(row.name_key, "caf\u00e9 cube");
      assert.equal(row.source_kind, "import");
      assert.equal(row.created_at, "2026-10-10T00:00:00.000Z");
      assert.equal(row.updated_at, "2026-10-10T12:00:00.000Z");
    });
    results.renamePreservation = true;

    const noOpBaseline = await fixture.takeSnapshot();
    assert.deepEqual(
      await rename(primary, fixture.ids.idA, {
        displayName: "  Cafe\u0301 Cube  ",
        expectedDisplayName: "Caf\u00e9 Cube",
      }),
      {
        collectionId: fixture.ids.idA,
        displayName: "Caf\u00e9 Cube",
        accentColor: null,
        coverImage: null,
      },
    );
    assert.deepEqual(await fixture.takeSnapshot(), noOpBaseline, "Same-label rename must not write");
    results.renameNoOp = true;

    const manualName = await fixture.withLease(
      (lease) =>
        (
          lease.connection.sqlite
            .prepare("SELECT display_name FROM named_collections WHERE id=?")
            .get(fixture.ids.manualId) as { display_name: string }
        ).display_name,
    );
    const manualStateBefore = await fixture.sourceState(fixture.ids.manualNamespace);
    assert.deepEqual(
      await rename(primary, fixture.ids.manualId, {
        displayName: "Renamed Manual",
        expectedDisplayName: manualName,
      }),
      {
        collectionId: fixture.ids.manualId,
        displayName: "Renamed Manual",
        accentColor: null,
        coverImage: null,
      },
    );
    assert.deepEqual(await fixture.sourceState(fixture.ids.manualNamespace), manualStateBefore);
    await fixture.withLease((lease) => {
      const row = lease.connection.sqlite
        .prepare(
          `SELECT n.source_namespace,s.source_kind FROM named_collections n JOIN collection_sources s ON s.namespace=n.source_namespace WHERE n.id=?`,
        )
        .get(fixture.ids.manualId) as { source_namespace: string; source_kind: string };
      assert.equal(row.source_namespace, fixture.ids.manualNamespace);
      assert.equal(row.source_kind, "manual");
    });
    results.renameImportedAndManual = true;

    await refuseRename(
      primary,
      randomUUID(),
      { displayName: "Ghost", expectedDisplayName: "Ghost" },
      404,
      "named-collection-not-found",
    );
    await refuseRename(
      primary,
      fixture.ids.idA,
      { displayName: "Stale target", expectedDisplayName: "Not the current label" },
      409,
      "named-collection-name-stale",
    );
    await refuseRename(
      primary,
      fixture.ids.idA,
      { displayName: "Bravo", expectedDisplayName: "Caf\u00e9 Cube" },
      409,
      "named-collection-name-collision",
    );
    for (const payload of [
      {},
      { displayName: "Only a name" },
      { expectedDisplayName: "Caf\u00e9 Cube" },
      { displayName: "", expectedDisplayName: "Caf\u00e9 Cube" },
      { displayName: "a".repeat(101), expectedDisplayName: "Caf\u00e9 Cube" },
      { displayName: "bad\u0000label", expectedDisplayName: "Caf\u00e9 Cube" },
      { displayName: "Valid", expectedDisplayName: "Caf\u00e9 Cube", extra: true },
      { displayName: "Valid", expectedDisplayName: "Caf\u00e9 Cube", collectionId: fixture.ids.idA },
    ]) {
      await refuseRename(primary, fixture.ids.idA, payload, 400);
    }
    await refuseRename(primary, "not-a-uuid", { displayName: "Valid", expectedDisplayName: "Caf\u00e9 Cube" }, 400);
    results.renameGuards = true;

    // Accent and cover live on the binder. A guarded rename can set, keep or
    // clear them; an invalid palette entry, embedded bytes or oversize reference
    // is refused before any write plan exists.
    const paintedArt = await fixture.withLease(
      (lease) =>
        lease.connection.sqlite
          .prepare(
            "SELECT printing_id,face_index FROM catalog_image_identities ORDER BY printing_id,face_index LIMIT 1",
          )
          .get() as { printing_id: string; face_index: number },
    );
    const paintedCover = `/api/images/${paintedArt.printing_id}/${paintedArt.face_index}/normal`;
    assert.deepEqual(
      await rename(primary, fixture.ids.idA, {
        displayName: "Caf\u00e9 Cube",
        expectedDisplayName: "Caf\u00e9 Cube",
        accentColor: "#03A9F4",
        coverImage: paintedCover,
      }),
      {
        collectionId: fixture.ids.idA,
        displayName: "Caf\u00e9 Cube",
        accentColor: "#03A9F4",
        coverImage: paintedCover,
      },
    );
    await fixture.withLease((lease) => {
      assert.deepEqual(getBinderPresentation(lease.connection.sqlite, fixture.ids.idA), {
        accentColor: "#03A9F4",
        coverImage: paintedCover,
      });
    });
    // A name-only edit preserves the stored presentation.
    await rename(primary, fixture.ids.idA, {
      displayName: "Caf\u00e9 Cube",
      expectedDisplayName: "Caf\u00e9 Cube",
    });
    await fixture.withLease((lease) => {
      assert.deepEqual(getBinderPresentation(lease.connection.sqlite, fixture.ids.idA), {
        accentColor: "#03A9F4",
        coverImage: paintedCover,
      });
    });
    await refuseRename(
      primary,
      fixture.ids.idA,
      {
        displayName: "Caf\u00e9 Cube",
        expectedDisplayName: "Caf\u00e9 Cube",
        accentColor: "#4CAF50",
        expectedAccentColor: "#F44336",
        expectedCoverImage: paintedCover,
      },
      409,
      "binder-presentation-stale",
    );
    for (const [payload, status, code] of [
      [{ accentColor: "#123456" }, 400, "binder-accent-color-invalid"],
      [{ accentColor: "red" }, 400, "binder-accent-color-invalid"],
      [{ coverImage: "data:image/png;base64,AAAA" }, 400, "binder-cover-image-invalid"],
      [{ coverImage: `https://cards.scryfall.io/normal/${randomUUID()}.jpg` }, 400, "binder-cover-image-invalid"],
      [{ coverImage: `/api/images/${"a".repeat(300)}` }, 413, "binder-cover-image-too-large"],
    ] as const)
      await refuseRename(
        primary,
        fixture.ids.idA,
        { displayName: "Caf\u00e9 Cube", expectedDisplayName: "Caf\u00e9 Cube", ...payload },
        status,
        code,
      );
    assert.deepEqual(
      await rename(primary, fixture.ids.idA, {
        displayName: "Caf\u00e9 Cube",
        expectedDisplayName: "Caf\u00e9 Cube",
        accentColor: null,
        coverImage: null,
      }),
      {
        collectionId: fixture.ids.idA,
        displayName: "Caf\u00e9 Cube",
        accentColor: null,
        coverImage: null,
      },
    );
    await fixture.withLease((lease) => {
      assert.equal(
        lease.connection.sqlite
          .prepare("SELECT count(*) FROM named_collection_presentations WHERE collection_id=?")
          .pluck()
          .get(fixture.ids.idA),
        0,
      );
    });
    // Creation uses the same boundary; a refused presentation creates no binder.
    for (const [payload, status, code] of [
      [{ accentColor: "#123456" }, 400, "binder-accent-color-invalid"],
      [{ coverImage: "data:image/png;base64,AAAA" }, 400, "binder-cover-image-invalid"],
      [{ coverImage: `/api/images/${"a".repeat(300)}` }, 413, "binder-cover-image-too-large"],
    ] as const) {
      const before = await fixture.takeSnapshot();
      const response = await request(
        primary.app,
        {
          method: "POST",
          url: "/api/collection/named/collections",
          headers: primary.headers,
          payload: { displayName: "Invalid new binder", ...payload },
        },
        status,
      );
      assert.equal(response.json().code, code);
      if (code === "binder-accent-color-invalid") {
        assert.equal(response.json().error, "Binder color must be one of the supported palette colors");
      }
      assert.deepEqual(await fixture.takeSnapshot(), before, "Create refusal must not invent a binder");
    }
    results.binderPresentation = true;

    const corrections = [...fixture.correctionsForWarning];
    const warningReview = await preview(
      primary,
      fixture.csvCorrection,
      { kind: "new", name: "Corrected" },
      { corrections },
    );
    assert.equal(warningReview.preview.hasWarnings, true);
    await refuse(
      primary,
      applyBody(fixture.csvCorrection, warningReview, { corrections }),
      422,
      "preview-not-applicable",
    );
    await apply(primary, fixture.csvCorrection, warningReview, { corrections, acknowledgeWarnings: true });
    const warnedRepeat = await preview(
      primary,
      fixture.csvCorrection,
      existing(warningReview.destination.proposedCollectionId),
      { corrections },
    );
    await refuse(
      primary,
      applyBody(fixture.csvCorrection, warnedRepeat, { corrections }),
      422,
      "preview-not-applicable",
    );
    const beforeWarningReapply = await fixture.takeSnapshot();
    const repeatedWarning = await apply(primary, fixture.csvCorrection, warnedRepeat, {
      corrections,
      acknowledgeWarnings: true,
    });
    assert.equal(repeatedWarning.state, "applied");
    assert.notEqual(repeatedWarning.snapshotId, warnedRepeat.expectedActiveSnapshotId);
    assert.notDeepEqual(await fixture.takeSnapshot(), beforeWarningReapply);
    results.warningsRequireAcknowledgement = true;

    const reviewed = await preview(primary, fixture.csvB, a);
    const body = applyBody(fixture.csvB, reviewed);
    for (const field of [
      "expectedActiveSnapshotId",
      "expectedCatalogReview",
      "sourceContentSha256",
      "destinationReviewFingerprint",
    ]) {
      const missing: Record<string, unknown> = { ...body };
      delete missing[field];
      await refuse(primary, missing, 400);
    }
    for (const change of [
      { unexpected: true },
      { acknowledgeWarnings: "yes" },
      {
        corrections: [
          { rowNumber: 2, printingId: fixture.printingId },
          { rowNumber: 2, printingId: fixture.printingId },
        ],
      },
      { corrections: [{ rowNumber: 1, printingId: fixture.printingId }] },
    ])
      await refuse(primary, { ...body, ...change }, 400);
    for (const change of [
      { csv: fixture.csvB + "\n" },
      { contentSha256: "a".repeat(64) },
      { sourceContentSha256: "b".repeat(64) },
      { destinationReviewFingerprint: "c".repeat(64) },
      { expectedActiveSnapshotId: randomUUID() },
      { expectedCatalogReview: { ...reviewed.expectedCatalogReview, referenceEpoch: "999999" } },
      { format: "generic-collection-csv" },
      { corrections: [{ rowNumber: 2, printingId: fixture.printingId }] },
      { destination: b },
    ])
      await refuse(primary, { ...body, ...change }, 409);
    assert.match(reviewed.expectedActiveSnapshotId, /[a-f]/u);
    await refuse(primary, { ...body, expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId.toUpperCase() }, 409);
    const invalidReview = await preview(primary, fixture.csvCorrection, { kind: "new", name: "Unknown" });
    assert.equal(invalidReview.preview.state, "needs-review");
    assert.equal(invalidReview.preview.summary.matchedRows, 0);
    assert.equal(invalidReview.preview.reviewRows[0].state, "unresolved");
    await refuse(primary, applyBody(fixture.csvCorrection, invalidReview), 422, "preview-not-applicable");
    {
      const before = await fixture.takeSnapshot();
      const response = await request(
        primary.app,
        {
          method: "POST",
          url: previewUrl,
          headers: primary.headers,
          payload: { csv: fixture.csvA, destination: existing(randomUUID()) },
        },
        422,
      );
      assert.equal(response.json().code, "destination-absent");
      assert.deepEqual(await fixture.takeSnapshot(), before);
    }
    // A hand-made binder is offered and accepts the same reviewed import as an
    // imported binder; its empty source keeps its manual kind.
    const manualPreview = await preview(primary, fixture.csvA, existing(fixture.ids.manualId));
    assert.deepEqual(manualPreview.destination, { kind: "existing", collectionId: fixture.ids.manualId });
    assert.equal(manualPreview.expectedActiveSnapshotId, null);

    const createdManualResponse = await request(
      primary.app,
      {
        method: "POST",
        url: namedBase,
        headers: primary.headers,
        payload: { displayName: "Hand-made Import" },
      },
      200,
    );
    const createdManual = createdManualResponse.json() as { collectionId: string; displayName: string };
    assert.equal(createdManual.displayName, "Hand-made Import");
    const manualReview = await preview(primary, fixture.csvA, existing(createdManual.collectionId));
    const manualApplied = await apply(primary, fixture.csvA, manualReview);
    assert.equal(manualApplied.state, "applied");
    assert.equal(manualApplied.collectionId, createdManual.collectionId);
    assert.equal(manualApplied.destinationKind, "existing");
    const manualBinder = await fixture.withLease((lease) => {
      const namespace = lease.connection.sqlite
        .prepare(`SELECT n.source_namespace FROM named_collections n WHERE n.id=?`)
        .pluck()
        .get(createdManual.collectionId) as string;
      const kind = lease.connection.sqlite
        .prepare("SELECT source_kind FROM collection_sources WHERE namespace=?")
        .pluck()
        .get(namespace) as string;
      return { namespace, kind };
    });
    assert.equal(manualBinder.kind, "manual");
    const manualSource = await fixture.sourceState(manualBinder.namespace);
    assert.equal(manualSource.lots.length, 1);
    assert.equal(manualSource.lots[0]!.source_kind, "import");
    assert.equal(manualSource.lots[0]!.quantity, 2);
    const manualDetail = (
      await request(primary.app, { url: `${namedBase}/${createdManual.collectionId}?limit=60` }, 200)
    ).json();
    assert.equal(manualDetail.kind, "manual");
    assert.equal(manualDetail.totalQuantity, 2);
    results.strictReviewEcho = true;

    // A real head changes after preview. The refusal baseline follows the deliberate mutation.
    const stale = await preview(primary, fixture.csvB, a);
    const changedCsv = fixture.csvB.replace(",5,foil", ",6,foil");
    // Reviewed-preview reuse (#105): the same file reuses the reviewed preview and builds the identical review;
    // a different file, or no proof, runs the whole preview; a destination that moved after review is still refused.
    const reuseStore = await import("../../../packages/data/src/collection-store.js");
    const reuseOpts = (fingerprint: string) => ({
      destination: a,
      destinationReviewFingerprint: fingerprint,
      format: "auto" as const,
      corrections: [],
      acknowledgeWarnings: false,
      appliedAt: "2026-10-10T12:00:00.000Z",
    });
    const reuseReview = (csv: string) =>
      fixture.withLease((lease) =>
        reuseStore.reviewNamedCollectionImportProgressive(lease.connection, csv, { destination: a }),
      );
    const reusePrepare = (
      csv: string,
      fingerprint: string,
      reviewedPreview?: Awaited<ReturnType<typeof reuseReview>>["preview"],
    ) =>
      fixture.withLease((lease) =>
        reuseStore.prepareNamedCollectionImportForCatalogWriteProgressive(
          lease.connection,
          csv,
          reuseOpts(fingerprint),
          undefined,
          undefined,
          reviewedPreview,
        ),
      );
    const reuseB = await reuseReview(fixture.csvB);
    const reuseHit = await reusePrepare(fixture.csvB, reuseB.fingerprint, reuseB.preview);
    assert.strictEqual(reuseHit.review.preview, reuseB.preview, "Same file must reuse the reviewed preview");
    assert.deepEqual(reuseHit.review, (await reusePrepare(fixture.csvB, reuseB.fingerprint)).review);
    const reuseChanged = await reuseReview(changedCsv);
    const reuseMiss = await reusePrepare(changedCsv, reuseChanged.fingerprint, reuseB.preview);
    assert.notStrictEqual(reuseMiss.review.preview, reuseB.preview, "Another file must not reuse the preview");
    assert.equal(reuseMiss.review.preview.sourceContentSha256, reuseChanged.preview.sourceContentSha256);
    await apply(primary, changedCsv, await preview(primary, changedCsv, a));
    await assert.rejects(
      reusePrepare(fixture.csvB, reuseB.fingerprint, reuseB.preview),
      (error: unknown) => (error as { code?: string }).code === "destination-review-stale",
    );
    results.reviewedPreviewReuse = true;
    await refuse(primary, applyBody(fixture.csvB, stale), 409);
    const interleaved = await preview(primary, fixture.csvA, b);
    let afterInterleave: Awaited<ReturnType<typeof fixture.takeSnapshot>> | undefined;
    beforeApply = async () => {
      await epochWrite("2026-10-10T13:30:00.000Z");
      afterInterleave = await fixture.takeSnapshot();
    };
    await request(
      primary.app,
      { method: "POST", url: applyUrl, headers: primary.headers, payload: applyBody(fixture.csvA, interleaved) },
      409,
    );
    assert(afterInterleave, "Writer interleaving must execute after request acquisition");
    assert.deepEqual(await fixture.takeSnapshot(), afterInterleave);
    results.staleHeadAndWriterAuthority = true;

    const cacheOwner = await openApp();
    const expiring = await preview(cacheOwner, fixture.csvA, { kind: "new", name: "Expiry" });
    nowMillis += 10 * 60_000;
    await refuse(cacheOwner, applyBody(fixture.csvA, expiring), 409);
    let first: Awaited<ReturnType<typeof preview>> | undefined;
    for (let index = 0; index < 33; index++) {
      const item = await preview(cacheOwner, fixture.csvA, { kind: "new", name: `Eviction ${index}` });
      if (index === 0) first = item;
    }
    assert(first);
    await refuse(cacheOwner, applyBody(fixture.csvA, first), 409);
    const last = await preview(primary, fixture.csvA, { kind: "new", name: "Restart" });
    const restarted = await openApp();
    assert.notEqual(restarted.token, primary.token);
    await request(
      restarted.app,
      { method: "POST", url: applyUrl, headers: primary.headers, payload: applyBody(fixture.csvA, last) },
      403,
    );
    await refuse(restarted, applyBody(fixture.csvA, last), 409);
    results.cacheLifecycle = true;

    const beforeReadFailure = await fixture.takeSnapshot();
    fixture.counted.setAcquireFailure(true);
    try {
      await request(
        primary.app,
        { method: "POST", url: previewUrl, headers: primary.headers, payload: { csv: fixture.csvA, destination: a } },
        503,
      );
    } finally {
      fixture.counted.setAcquireFailure(false);
    }
    assert.deepEqual(await fixture.takeSnapshot(), beforeReadFailure);
    const oldStores = await fixture.openOldStores();
    separateStores.add(oldStores);
    const old = await openApp({
      ...baseOptions,
      catalogReadStore: oldStores.reader,
      catalogWriteStore: oldStores.writer,
    });
    assert.equal((await request(old.app, { url: listUrl }, 200)).json().state, "unavailable");
    assert.equal((await request(old.app, { url: namedBase }, 200)).json().state, "unavailable");
    await request(old.app, { url: `${namedBase}/${fixture.ids.idA}` }, 503);
    await request(old.app, { url: `${namedBase}/${fixture.ids.idA}/sets` }, 503);
    await request(old.app, { url: `${namedBase}/${fixture.ids.idA}/history` }, 503);
    await request(old.app, { url: `${namedBase}/${fixture.ids.idA}/lots/${lotA}` }, 503);
    await request(old.app, { url: `${namedBase}/${fixture.ids.idA}/export.csv` }, 503);
    for (const url of [previewUrl, applyUrl])
      await request(
        old.app,
        {
          method: "POST",
          url,
          headers: old.headers,
          payload:
            url === previewUrl
              ? { csv: fixture.csvA, destination: { kind: "new", name: "Absent" } }
              : applyBody(fixture.csvB, reviewed),
        },
        503,
      );
    const absentRename = await request(
      old.app,
      {
        method: "PATCH",
        url: renameUrl(fixture.ids.idA),
        headers: old.headers,
        payload: { displayName: "Absent", expectedDisplayName: "Absent" },
      },
      503,
    );
    assert.equal(absentRename.json().code, "named-collection-metadata-absent");
    const noWriter = await openApp({ ...baseOptions, catalogWriteStore: undefined });
    for (const url of [previewUrl, applyUrl])
      await request(
        noWriter.app,
        {
          method: "POST",
          url,
          headers: noWriter.headers,
          payload: url === previewUrl ? { csv: fixture.csvA, destination: a } : body,
        },
        503,
      );
    await request(
      noWriter.app,
      {
        method: "PATCH",
        url: renameUrl(fixture.ids.idA),
        headers: noWriter.headers,
        payload: { displayName: "Absent", expectedDisplayName: "Absent" },
      },
      503,
    );
    results.unavailableStates = true;
    results.renameUnavailable = true;

    const securityBefore = { ...counts };
    const rowsBeforeSecurity = await fixture.takeSnapshot();
    for (const extra of [
      { host: "evil.example" },
      { origin: "https://evil.example" },
      { "x-mtg-tool-write-token": "stale" },
    ])
      await request(
        primary.app,
        {
          method: "POST",
          url: previewUrl,
          headers: { ...primary.headers, ...extra },
          payload: { csv: fixture.csvA, destination: a },
        },
        403,
      );
    for (const extra of [
      { host: "evil.example" },
      { origin: "https://evil.example" },
      { "x-mtg-tool-write-token": "stale" },
    ])
      await request(
        primary.app,
        {
          method: "PATCH",
          url: renameUrl(fixture.ids.idA),
          headers: { ...primary.headers, ...extra },
          payload: { displayName: "Security", expectedDisplayName: "Caf\u00e9 Cube" },
        },
        403,
      );
    assert.equal(counts.acquisitions, securityBefore.acquisitions);
    assert.equal(counts.applies, securityBefore.applies);
    await request(
      primary.app,
      { method: "POST", url: previewUrl, headers: { ...primary.headers, "content-type": "text/plain" }, payload: "{}" },
      415,
    );
    await request(
      primary.app,
      {
        method: "POST",
        url: previewUrl,
        headers: primary.headers,
        payload: { csv: "a".repeat(MAX_COLLECTION_BYTES + 1), destination: a },
      },
      413,
    );
    assert.deepEqual(await fixture.takeSnapshot(), rowsBeforeSecurity);
    results.securityAndNoStore = true;

    // Explicit scoped maintenance export. A and B hold the same printing but are
    // physically distinct, so each public UUID must export only its own active
    // lot with its own quantity while never publishing the internal namespace.
    const exportUrl = (id: string, query = "") => `${namedBase}/${id}/export.csv${query}`;
    // D111 neutral headers: accept the other tools' spellings and catalog columns.
    const parseNeutralExport = (body: string) =>
      parseGenericCollectionCsv(body, {
        headerAliases: { foil: "finish", purchase_price_currency: "purchase_currency", added: "added_at" },
        acceptedMetadataColumns: ["set_name", "rarity"],
      });
    const exportStateA = await fixture.sourceState(fixture.ids.nsA);
    const exportStateB = await fixture.sourceState(fixture.ids.nsB);
    assert.equal(qty(exportStateA), 13);
    assert.equal(qty(exportStateB), 4);
    const exportA = await request(primary.app, { url: exportUrl(fixture.ids.idA) }, 200);
    assert.equal(exportA.headers["content-type"], "text/csv; charset=utf-8");
    assert.equal(exportA.headers["content-disposition"], 'attachment; filename="mtg-collection-2026-10-10.csv"');
    assert.equal(exportA.headers["x-mtg-tool-export-format"], "generic-collection-csv");
    assert.equal(exportA.headers["x-mtg-tool-export-rows"], "3");
    assert.equal(exportA.headers["x-mtg-tool-export-quantity"], "13");
    const parsedExportA = parseNeutralExport(exportA.body);
    assert.equal(parsedExportA.rows.length, 3);
    assert.equal(parsedExportA.rows[0]!.state, "ready");
    assert.equal(parsedExportA.totalQuantity, 13);
    const valueA = parsedExportA.rows.find((row) => row.value?.quantity === 6)!.value!;
    assert.deepEqual(
      { quantity: valueA.quantity, finish: valueA.finish, scryfallId: valueA.scryfallId },
      { quantity: 6, finish: "foil", scryfallId: fixture.printingId },
    );
    const sourceLotA = exportStateA.lots.find((lot) => lot.quantity === 6)!;
    assert.equal(valueA.purchasePrice ?? null, sourceLotA.purchase_price_amount ?? null);
    assert.equal(valueA.purchaseCurrency ?? null, sourceLotA.purchase_price_currency ?? null);
    for (const secret of [
      fixture.ids.nsA,
      fixture.ids.nsB,
      fixture.ids.manualNamespace,
      "primary-collection",
      "sourceNamespace",
      "collection-",
    ])
      assert(!exportA.body.includes(secret), `Scoped export must not leak ${secret}`);
    const exportB = await request(primary.app, { url: exportUrl(fixture.ids.idB) }, 200);
    assert.equal(exportB.headers["x-mtg-tool-export-rows"], "2");
    assert.equal(exportB.headers["x-mtg-tool-export-quantity"], "4");
    const parsedExportB = parseNeutralExport(exportB.body);
    assert.equal(parsedExportB.totalQuantity, 4);
    assert.deepEqual(
      parsedExportB.rows.map((row) => row.value!.quantity),
      [2, 2],
    );
    assert.equal(parsedExportB.rows[0]!.value!.finish, "foil");
    assert.notEqual(exportB.body, exportA.body);
    for (const secret of [fixture.ids.nsA, fixture.ids.nsB, "primary-collection", "collection-"])
      assert(!exportB.body.includes(secret));
    // The manual source has no active snapshot head or lots: the export is a valid
    // empty CSV, not a hidden error and never a fallback to another collection.
    const exportManual = await request(primary.app, { url: exportUrl(fixture.ids.manualId) }, 200);
    assert.equal(exportManual.headers["x-mtg-tool-export-rows"], "0");
    assert.equal(exportManual.headers["x-mtg-tool-export-quantity"], "0");
    assert.equal(parseNeutralExport(exportManual.body).totalQuantity, 0);
    for (const secret of [fixture.ids.manualNamespace, "authored-manual", "primary-collection"])
      assert(!exportManual.body.includes(secret));

    // Text export uses the same scoped read and publishes only quantity/name
    // lines. A/B remain separate physical lots and the empty manual collection
    // is a valid empty file rather than a fallback to another collection.
    const textUrl = (id: string, query = "") => `${namedBase}/${id}/export.txt${query}`;
    const textA = await request(primary.app, { url: textUrl(fixture.ids.idA) }, 200);
    assert.equal(textA.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(textA.headers["content-disposition"], 'attachment; filename="mtg-collection-2026-10-10.txt"');
    assert.equal(textA.headers["x-mtg-tool-export-format"], "collection-text");
    assert.equal(textA.headers["x-mtg-tool-export-rows"], "3");
    assert.equal(textA.headers["x-mtg-tool-export-quantity"], String(qty(exportStateA)));
    const textALines = textA.body.trim().split("\r\n");
    assert.equal(textALines.length, 3);
    assert.equal(
      textALines.reduce((sum, line) => sum + Number(line.split(" ")[0]), 0),
      qty(exportStateA),
    );
    assert(textALines.every((line) => line.endsWith(detailA.items[0].cardName)));
    const textB = await request(primary.app, { url: textUrl(fixture.ids.idB) }, 200);
    assert.equal(textB.headers["x-mtg-tool-export-format"], "collection-text");
    assert.equal(textB.headers["x-mtg-tool-export-rows"], "2");
    assert.equal(textB.headers["x-mtg-tool-export-quantity"], String(qty(exportStateB)));
    assert.equal(textB.body, `2 ${detailB.items[0].cardName}\r\n2 ${detailB.items[0].cardName}\r\n`);
    assert.notEqual(textA.body, textB.body);
    for (const body of [textA.body, textB.body])
      for (const secret of [fixture.ids.nsA, fixture.ids.nsB, "primary-collection", "collection-"])
        assert(!body.includes(secret), `Scoped text export must not leak ${secret}`);
    const textManual = await request(primary.app, { url: textUrl(fixture.ids.manualId) }, 200);
    assert.equal(textManual.headers["x-mtg-tool-export-rows"], "0");
    assert.equal(textManual.headers["x-mtg-tool-export-quantity"], "0");
    assert.equal(textManual.body, "");
    results.exportScopedIsolation = true;

    // Refusals: malformed ID, unknown format, extra query, unknown identity, and
    // the one representability failure the generic-import fixture can produce.
    // ManaBox needs full provider metadata that the generic-authored rows do not
    // carry, so it must refuse rather than emit a lossy file.
    const manaboxRefusal = await request(
      primary.app,
      { url: exportUrl(fixture.ids.idA, "?format=manabox-collection-csv") },
      409,
    );
    assert.equal(typeof manaboxRefusal.json().error, "string");
    for (const [url, status] of [
      [exportUrl("not-a-uuid"), 400],
      [exportUrl(fixture.ids.idA, "?format=bogus"), 400],
      [exportUrl(fixture.ids.idA, "?extra=1"), 400],
      [exportUrl(randomUUID()), 404],
      [textUrl("not-a-uuid"), 400],
      [textUrl(fixture.ids.idA, "?format=collection-text"), 400],
      [textUrl(fixture.ids.idA, "?extra=1"), 400],
      [textUrl(randomUUID()), 404],
    ] as const) {
      const before = await fixture.takeSnapshot();
      await request(primary.app, { url }, status);
      assert.deepEqual(await fixture.takeSnapshot(), before);
    }
    const beforeExportRefusal = await fixture.takeSnapshot();
    await request(primary.app, { url: exportUrl(fixture.ids.idB, "?format=manabox-collection-csv") }, 409);
    assert.deepEqual(await fixture.takeSnapshot(), beforeExportRefusal);

    // Named image hydration. The provider is a fake byte source only; the authored
    // cache and every lease live under the fixture root and are torn down with it.
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    const pngResponse = () => new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    const hydrateUrl = "/api/media/hydrate/collection";
    const cancelUrl = `${hydrateUrl}/cancel`;
    const hydrateStatus = async (owner: Owner) =>
      (await request(owner.app, { url: "/api/media/status" }, 200)).json().hydrate as {
        state: string;
        target?: { collectionId?: string; displayName: string; snapshotId: string | null };
        summary?: { targets: number; alreadyCached: number; stored: number; failed: number };
        failures?: Array<Record<string, unknown>>;
      };
    const startHydrate = (owner: Owner, payload: object) =>
      owner.app.inject({ method: "POST", url: hydrateUrl, headers: owner.headers, payload });
    const awaitTerminal = async (owner: Owner, label: string) => {
      await waitUntil(async () => (await hydrateStatus(owner)).state !== "running", `${label} did not settle`);
      return await hydrateStatus(owner);
    };

    const mediaFetches: string[] = [];
    const mediaFetcher = async (input: string | URL | Request) => {
      mediaFetches.push(String(input));
      return pngResponse();
    };
    const mediaOwner = await openApp({
      ...baseOptions,
      imageCacheDirectory: join(fixture.root, "media-cache"),
      imageFetcher: mediaFetcher as unknown as typeof fetch,
    });
    const fetchesBeforeNamed = mediaFetches.length;
    const aStart = await startHydrate(mediaOwner, { collectionId: fixture.ids.idA });
    assert.equal(aStart.statusCode, 202);
    const targetA = { collectionId: fixture.ids.idA, displayName: "Caf\u00e9 Cube", snapshotId: exportStateA.head };
    assert.deepEqual(aStart.json().hydrate.target, targetA);
    const aTerminal = await awaitTerminal(mediaOwner, "Collection A hydration");
    assert.equal(aTerminal.state, "succeeded");
    assert.deepEqual(aTerminal.target, targetA);
    assert(aTerminal.summary);
    assert(aTerminal.summary.targets >= 2);
    assert.equal(aTerminal.summary.stored, aTerminal.summary.targets);
    assert.equal(aTerminal.summary.failed, 0);
    assert.equal(mediaFetches.length - fetchesBeforeNamed, aTerminal.summary.targets);
    // The authored cohort is the requested named collection's active snapshot,
    // not Main's or B's, and the same printing is reused for B independently.
    const bStart = await startHydrate(mediaOwner, { collectionId: fixture.ids.idB });
    assert.equal(bStart.statusCode, 202);
    const targetB = { collectionId: fixture.ids.idB, displayName: "Bravo", snapshotId: exportStateB.head };
    assert.deepEqual(bStart.json().hydrate.target, targetB);
    const bTerminal = await awaitTerminal(mediaOwner, "Collection B hydration");
    assert.equal(bTerminal.state, "succeeded");
    assert.deepEqual(bTerminal.target, targetB);
    assert.notEqual(targetA.snapshotId, targetB.snapshotId);
    assert.equal(bTerminal.summary!.alreadyCached, bTerminal.summary!.targets);
    assert.notEqual(targetA.collectionId, targetB.collectionId);
    // An explicit legacy Main target is the empty request body; an unknown UUID is
    // a 404 and malformed shapes are 400s, never a silent retarget to Main.
    const fetchesBeforeInvalid = mediaFetches.length;
    const mainStart = await startHydrate(mediaOwner, {});
    assert.equal(mainStart.statusCode, 202);
    assert.deepEqual(mainStart.json().hydrate.target, {
      collectionId: mainSummary.collectionId,
      displayName: "Main collection",
      snapshotId: null,
    });
    const mainTerminal = await awaitTerminal(mediaOwner, "Main hydration");
    assert.equal(mainTerminal.state, "succeeded");
    assert.equal(mainTerminal.summary!.targets, 0);
    assert.equal((await startHydrate(mediaOwner, { collectionId: randomUUID() })).statusCode, 404);
    for (const payload of [
      { collectionId: "not-a-uuid" },
      { collectionId: null },
      { collectionId: 7 },
      { collectionId: fixture.ids.idA, extra: true },
      [],
    ])
      assert.equal((await startHydrate(mediaOwner, payload as object)).statusCode, 400, JSON.stringify(payload));
    const absentBody = await mediaOwner.app.inject({ method: "POST", url: hydrateUrl, headers: mediaOwner.headers });
    assert.equal(absentBody.statusCode, 400);
    assert.equal(mediaFetches.length, fetchesBeforeInvalid);
    results.mediaNamedTargetPin = true;

    // Terminal states keep the pinned target: a real cancellation and a real
    // partial provider failure both report the collection they ran against.
    let cancelFetchStarted!: () => void;
    const cancelStarted = new Promise<void>((resolve) => {
      cancelFetchStarted = resolve;
    });
    const blockingFetcher = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        cancelFetchStarted();
        init?.signal?.addEventListener("abort", () => reject(new Error("authored provider abort")), { once: true });
      });
    const cancelOwner = await openApp({
      ...baseOptions,
      imageCacheDirectory: join(fixture.root, "media-cancel"),
      imageFetcher: blockingFetcher as unknown as typeof fetch,
    });
    assert.equal((await startHydrate(cancelOwner, { collectionId: fixture.ids.idA })).statusCode, 202);
    await cancelStarted;
    const cancelResponse = await cancelOwner.app.inject({
      method: "POST",
      url: cancelUrl,
      headers: cancelOwner.headers,
      payload: {},
    });
    assert.equal(cancelResponse.statusCode, 202);
    const cancelled = await awaitTerminal(cancelOwner, "Cancelled hydration");
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(cancelled.target, targetA);
    assert.equal(cancelled.summary!.failed, 0);

    let partialCalls = 0;
    const partialFetcher = async () => {
      partialCalls += 1;
      if (partialCalls % 2 === 0) throw new Error("authored provider failure");
      return pngResponse();
    };
    const partialOwner = await openApp({
      ...baseOptions,
      imageCacheDirectory: join(fixture.root, "media-partial"),
      imageFetcher: partialFetcher as unknown as typeof fetch,
    });
    assert.equal((await startHydrate(partialOwner, { collectionId: fixture.ids.idA })).statusCode, 202);
    const partial = await awaitTerminal(partialOwner, "Partial hydration");
    assert.equal(partial.state, "succeeded");
    assert(partial.summary);
    assert(partial.summary.failed > 0);
    assert(partial.summary.stored > 0);
    assert.equal(
      partial.summary.stored + partial.summary.alreadyCached + partial.summary.failed,
      partial.summary.targets,
    );
    assert.deepEqual(partial.target, targetA);
    assert.equal(partial.failures!.length, partial.summary.failed);

    // A configured job whose verified lease cannot be acquired is refused before
    // any job or target exists; the unrelated catalog connection is never used.
    const unavailableOwner = await openApp({
      ...baseOptions,
      imageCacheDirectory: join(fixture.root, "media-unavailable"),
      imageFetcher: partialFetcher as unknown as typeof fetch,
    });
    const idleBefore = await hydrateStatus(unavailableOwner);
    assert.equal(idleBefore.state, "idle");
    fixture.counted.setAcquireFailure(true);
    try {
      assert.equal((await startHydrate(unavailableOwner, { collectionId: fixture.ids.idA })).statusCode, 503);
    } finally {
      fixture.counted.setAcquireFailure(false);
    }
    assert.deepEqual(await hydrateStatus(unavailableOwner), idleBefore);
    results.mediaTerminalPins = true;

    // The single job slot is reserved synchronously, before the lease await, so a
    // second simultaneous start is a 409 rather than a second running job.
    const concurrentOwner = await openApp({
      ...baseOptions,
      imageCacheDirectory: join(fixture.root, "media-concurrent"),
      imageFetcher: mediaFetcher as unknown as typeof fetch,
    });
    let concurrentAcquired!: () => void;
    const concurrentAcquire = new Promise<void>((resolve) => {
      concurrentAcquired = resolve;
    });
    let releaseConcurrent!: () => void;
    const concurrentGate = new Promise<void>((resolve) => {
      releaseConcurrent = resolve;
    });
    afterAcquire = async () => {
      concurrentAcquired();
      await concurrentGate;
    };
    const firstStart = concurrentOwner.app.inject({
      method: "POST",
      url: hydrateUrl,
      headers: concurrentOwner.headers,
      payload: { collectionId: fixture.ids.idA },
    });
    await concurrentAcquire;
    const secondStart = await startHydrate(concurrentOwner, { collectionId: fixture.ids.idA });
    assert.equal(secondStart.statusCode, 409);
    releaseConcurrent();
    assert.equal((await firstStart).statusCode, 202);
    const concurrentTerminal = await awaitTerminal(concurrentOwner, "Concurrent hydration");
    assert.equal(concurrentTerminal.state, "succeeded");
    assert.deepEqual(concurrentTerminal.target, targetA);
    results.mediaConcurrentReservation = true;

    // Close during acquisition aborts the reserved job, launches nothing, never
    // fetches, and releases its one real lease.
    const shutdownFetches: string[] = [];
    const shutdownFetcher = async (input: string | URL | Request) => {
      shutdownFetches.push(String(input));
      return pngResponse();
    };
    const shutdownOwner = await openApp({
      ...baseOptions,
      imageCacheDirectory: join(fixture.root, "media-shutdown"),
      imageFetcher: shutdownFetcher as unknown as typeof fetch,
    });
    let shutdownAcquired!: () => void;
    const shutdownAcquire = new Promise<void>((resolve) => {
      shutdownAcquired = resolve;
    });
    let releaseShutdown!: () => void;
    const shutdownGate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    const acquisitionsBeforeShutdown = counts.acquisitions;
    const releasesBeforeShutdown = counts.releases;
    afterAcquire = async () => {
      shutdownAcquired();
      await shutdownGate;
    };
    const pendingShutdown = shutdownOwner.app.inject({
      method: "POST",
      url: hydrateUrl,
      headers: shutdownOwner.headers,
      payload: { collectionId: fixture.ids.idA },
    });
    await shutdownAcquire;
    const closing = shutdownOwner.app.close();
    // Yield past the close-hook queue so the application abort is observed before
    // the held acquisition resolves; this synchronizes, it does not weaken a check.
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseShutdown();
    assert.equal((await pendingShutdown).statusCode, 503);
    await closing;
    apps.delete(shutdownOwner.app);
    assert.equal(shutdownFetches.length, 0);
    assert.equal(counts.acquisitions, acquisitionsBeforeShutdown + 1);
    assert.equal(counts.releases, releasesBeforeShutdown + 1);
    results.mediaShutdownDuringAcquire = true;

    const address = await primary.app.listen({ host: "127.0.0.1", port: 0 });
    // Finish the independent startup check before counting the request's lease.
    for (let attempt = 0; ; attempt += 1) {
      const status = await request(primary.app, { url: "/api/commander-profile/status" }, 200);
      if (status.json().activation?.lastCheckedAt) break;
      assert(attempt < 120, "Timed out waiting for the startup rules check");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // Hold an actually acquired lease until the real socket has aborted.
    let signalAcquired!: () => void, unblock!: () => void;
    const acquired = new Promise<void>((resolve) => {
      signalAcquired = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    afterAcquire = async () => {
      signalAcquired();
      await gate;
    };
    const beforeAbort = { ...counts };
    const controller = new AbortController();
    const aborted = fetch(`${address}${listUrl}`, { signal: controller.signal }).catch(() => undefined);
    try {
      await Promise.race([
        acquired,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Abort probe never acquired a real lease")), 3000),
        ),
      ]);
      assert.equal(counts.acquisitions, beforeAbort.acquisitions + 1);
      controller.abort();
      await aborted;
    } finally {
      unblock();
    }
    const deadline = Date.now() + 3000;
    while (counts.releases !== counts.acquisitions && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(counts.releases, beforeAbort.releases + 1);
    results.abortReleasedAcquiredLease = true;

    const finalState = await fixture.takeSnapshot();
    const finalA = await fixture.sourceState(fixture.ids.nsA),
      finalB = await fixture.sourceState(fixture.ids.nsB);
    assert.deepEqual(await fixture.originalRows(), sourceRowsBefore);
    assert.deepEqual(await fixture.componentHashes(), componentPinsBefore);
    for (const app of apps) await app.close();
    apps.clear();
    fixture.stores.close();
    const reopened = await fixture.reopenStores();
    separateStores.add(reopened);
    const lease = await reopened.reader.acquire();
    try {
      assert.deepEqual(data.namedCollectionFixtureSnapshotOf(lease.connection), finalState);
      assert.deepEqual(data.namedCollectionFixtureSourceStateOf(lease.connection, fixture.ids.nsA), finalA);
      assert.deepEqual(data.namedCollectionFixtureSourceStateOf(lease.connection, fixture.ids.nsB), finalB);
    } finally {
      lease.release();
    }
    results.reopenExact = results.originalRowsAndComponentPins = true;

    // A fresh real verifier runs inside request acquisition; existing cached readers
    // validate named metadata at construction, so this is explicitly a fresh-verifier proof.
    const freshReader: CatalogReadStore = { acquire: () => fixture.acquireFreshValidatedLease() };
    const corruptOwner = await openApp({
      ...baseOptions,
      catalogReadStore: freshReader,
      catalogWriteStore: reopened.writer,
    });
    const corruptLease = await reopened.reader.acquire();
    try {
      await reopened.writer.apply(corruptLease, {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply(user) {
          user.sqlite
            .prepare("UPDATE named_collections SET name_key=? WHERE id=?")
            .run("not-the-canonical-key", fixture.ids.idB);
        },
      });
    } finally {
      corruptLease.release();
    }
    await assert.rejects(() => fixture.acquireFreshValidatedLease(), /Collection name key does not match its label/u);
    await request(corruptOwner.app, { url: listUrl }, 503);
    await request(corruptOwner.app, { url: namedBase }, 503);
    await request(corruptOwner.app, { url: `${namedBase}/${fixture.ids.idB}` }, 503);
    await request(corruptOwner.app, { url: `${namedBase}/${fixture.ids.idB}/sets` }, 503);
    await request(corruptOwner.app, { url: `${namedBase}/${fixture.ids.idB}/history` }, 503);
    await request(corruptOwner.app, { url: `${namedBase}/${fixture.ids.idB}/lots/${lotB}` }, 503);
    await request(corruptOwner.app, { url: `${namedBase}/${fixture.ids.idB}/export.csv` }, 503);
    results.freshCorruptVerifier503 = true;
    results.exportFailsClosed = true;
    assert.equal(counts.acquisitions, counts.releases);
    results.balancedLeases = true;
    assert.deepEqual(results, expected, "Coverage flags must follow their actual assertions");
    await writeFile(
      `${fixture.root}.receipt.json`,
      JSON.stringify(
        {
          results,
          counters: counts,
          pins: fixture.pins,
          componentPins: componentPinsBefore,
          finalState,
          a: { quantity: qty(finalA), lots: finalA.lots.length, head: finalA.head },
          b: { quantity: qty(finalB), lots: finalB.lots.length, head: finalB.head },
        },
        null,
        2,
      ),
      { flag: "wx" },
    );
    succeeded = true;
  } catch (error) {
    await fixture.preserveFailureReceipt({
      error: error instanceof Error ? error.stack : String(error),
      results,
      counters: counts,
    });
    throw error;
  } finally {
    for (const app of apps) await app.close();
    for (const store of separateStores) store.close();
    fixture.stores.close();
    if (succeeded) await fixture.dispose();
  }
  process.stdout.write(`${JSON.stringify(results)}\n`);
}

if (process.argv.includes(childFlag)) {
  await runChild().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  const { expect, it } = await import("vitest");
  it("reuses reviewed import resolutions only under the exact catalog review", () => {
    const binding: CatalogReviewBinding = {
      version: 1,
      storeId: "store",
      generationId: "generation",
      dependencySetId: "a".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "3",
      sourceSnapshotId: "source",
    };
    const resolutions = new Map<string, CollectionImportResolution>([
      [
        "row-1",
        {
          state: "matched",
          oracleId: { state: "known", value: randomUUID() },
          printingId: randomUUID(),
          canonicalName: "Fixture Card",
        },
      ],
    ]);
    const reused = reviewedImportResolutionCache(binding, binding, resolutions);
    expect(reused).toBeDefined();
    expect(reused).not.toBe(resolutions);
    expect([...reused!]).toEqual([...resolutions]);
    // No current binding (legacy/unavailable lease) must resolve fully.
    expect(reviewedImportResolutionCache(undefined, binding, resolutions)).toBeUndefined();
    // Any catalog review change must resolve fully rather than reuse stale rows.
    for (const field of [
      "storeId",
      "generationId",
      "dependencySetId",
      "activationSequence",
      "referenceEpoch",
      "gateRevision",
      "sourceSnapshotId",
    ] as const) {
      const changed = { ...binding, [field]: `${binding[field]}-changed` };
      expect(reviewedImportResolutionCache(changed, binding, resolutions), field).toBeUndefined();
    }
  });
  it("checks named HTTP imports through an authored upgraded production fixture and guarded writer", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 178000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual(expected);
  }, 180000);
}
