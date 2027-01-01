import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { catalogReviewBinding, type CatalogReadStore } from "@mtg-tool/data";
import {
  configureCollectionReaderFixture,
  createApplicationReaderFixture,
} from "../../../packages/data/scripts/catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "../../../packages/data/scripts/catalog-application-readers.js";
import { readSyntheticActivationState } from "../../../packages/data/scripts/catalog-activation-coordinator.js";
import { probeSyntheticRetirement } from "../../../packages/data/scripts/catalog-coordinated-backup.js";
import { readReferenceToken } from "../../../packages/data/scripts/catalog-reference-epochs.js";
import { buildApp } from "./app.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
let store: CatalogReadStore;
let app: Awaited<ReturnType<typeof buildApp>>;
let acquisitions: number;
let releases: number;
let headers: Record<string, string>;
let responseGate: { entered: ReturnType<typeof deferred>; gate: ReturnType<typeof deferred> } | undefined;
const name = "Fixture Dawn // Fixture Dusk";
const csv = `quantity,name,scryfall_id,finish\n2,${name},20000000-0000-4000-8000-000000000002,nonfoil\n`;
const routes = [
  { url: "/api/collection/import/preview", payload: { csv } },
  { url: "/api/decks/import/preview", payload: { text: `2 ${name}` } },
  {
    url: "/api/decks/import/file/preview",
    payload: { content: `2 ${name} (tst) 002a`, format: "manabox-deck-text-v1" },
  },
];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
function userState() {
  return {
    reference: readReferenceToken(fixture.db),
    activation: readSyntheticActivationState(fixture.db),
    counts: [
      "import_batches",
      "import_rows",
      "inventory_lots",
      "collection_snapshots",
      "collection_source_heads",
      "decks",
      "deck_versions",
      "deck_heads",
    ].map((table) => fixture.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()),
  };
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-api-previews-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"), false, configureCollectionReaderFixture);
  acquisitions = releases = 0;
  const verified = createSyntheticCatalogReadStore(fixture.handle);
  store = {
    async acquire() {
      const lease = await verified.acquire();
      acquisitions++;
      let released = false;
      return {
        ...lease,
        release() {
          if (released) return;
          released = true;
          releases++;
          lease.release();
        },
      };
    },
  };
  app = await buildApp({ catalogReadStore: store, serveWeb: false, imageCacheDirectory: false });
  responseGate = undefined;
  app.addHook("preHandler", async (request) => {
    if (responseGate && request.url === routes[2]!.url) {
      const pending = responseGate;
      responseGate = undefined;
      pending.entered.resolve();
      await pending.gate.promise;
    }
  });
  const token = (await app.inject({ url: "/api/health" })).json().writeToken as string;
  headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": token, "content-type": "application/json" };
});
afterEach(async () => {
  await app?.close();
  if (fixture?.db.open) fixture.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-api-previews-test-"));
  await rm(root, { recursive: true, force: true });
});

it("binds all three previews to their verified snapshot without changing user rows or epochs", async () => {
  const before = userState();
  const lease = await store.acquire();
  let expected;
  try {
    expected = catalogReviewBinding(lease);
  } finally {
    lease.release();
  }
  for (const route of routes) {
    const response = await app.inject({ method: "POST", ...route, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      state: "ready",
      summary: { sourceRows: 1, matchedRows: 1, matchedQuantity: 2 },
      expectedCatalogReview: expected,
    });
    if (route.url.includes("collection")) expect(response.json().expectedActiveSnapshotId).toBe("reader-collection");
    else expect(response.json().expectedCatalogSnapshotId).toBe(expected.sourceSnapshotId);
    if (route.url.includes("file"))
      expect(response.json().rows[0].resolution.printingId).toBe("20000000-0000-4000-8000-000000000002");
    expect(releases).toBe(acquisitions);
  }
  expect(userState()).toEqual(before);
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("validates a collection file before a destination without changing user rows", async () => {
  const before = userState();
  const validateUrl = "/api/collection/import/validate";
  const valid = await app.inject({ method: "POST", url: validateUrl, headers, payload: { csv } });
  expect(valid.statusCode, valid.body).toBe(200);
  expect(valid.headers["cache-control"]).toBe("no-store");
  expect(valid.json()).toMatchObject({
    state: "ready",
    summary: { sourceRows: 1, matchedRows: 1, matchedQuantity: 2 },
    expectedActiveSnapshotId: null,
  });

  const empty = await app.inject({ method: "POST", url: validateUrl, headers, payload: { csv: "quantity,name\n" } });
  expect(empty.statusCode, empty.body).toBe(200);
  expect(empty.json()).toMatchObject({ state: "invalid", hasErrors: true, reviewRowCount: 0 });
  expect(empty.json().issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "no-data-rows" })]));

  expect((await app.inject({ method: "POST", url: validateUrl, headers, payload: {} })).statusCode).toBe(400);
  expect(
    (await app.inject({ method: "POST", url: validateUrl, headers, payload: { csv, format: "unknown" } })).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url: validateUrl,
        headers: { ...headers, host: "evil.example" },
        payload: { csv },
      })
    ).statusCode,
  ).toBe(403);
  expect(userState()).toEqual(before);
  expect(releases).toBe(acquisitions);
});

it("keeps raw source hashes separate from corrected collection fingerprints", async () => {
  const conflict = csv.replace("000000000002", "000000000099");
  const original = await app.inject({ method: "POST", url: routes[0]!.url, headers, payload: { csv: conflict } });
  const corrected = await app.inject({
    method: "POST",
    url: routes[0]!.url,
    headers,
    payload: { csv: conflict, corrections: [{ rowNumber: 2, printingId: "20000000-0000-4000-8000-000000000002" }] },
  });
  expect(original.statusCode, original.body).toBe(200);
  expect(corrected.statusCode, corrected.body).toBe(200);
  expect(corrected.json()).toMatchObject({
    state: "needs-review",
    hasWarnings: true,
    sourceContentSha256: createHash("sha256").update(conflict).digest("hex"),
    summary: { matchedQuantity: 2 },
  });
  expect(corrected.json().sourceContentSha256).toBe(original.json().sourceContentSha256);
  expect(corrected.json().contentSha256).not.toBe(original.json().contentSha256);
  expect(corrected.json().expectedCatalogReview).toEqual(original.json().expectedCatalogReview);
  expect(releases).toBe(acquisitions);
});

it("accounts for empty, unknown and invalid rows and releases rejected requests", async () => {
  for (const route of routes) {
    const malformed = await app.inject({ method: "POST", url: route.url, headers, payload: {} });
    expect(malformed.statusCode, malformed.body).toBe(400);
    expect(releases).toBe(acquisitions);
  }
  for (const text of ["", "1 No Such Fixture", "0 Fixture Dawn"]) {
    const response = await app.inject({ method: "POST", url: routes[1]!.url, headers, payload: { text } });
    expect(response.statusCode, response.body).toBe(200);
    if (text === "") expect(response.json().summary).toMatchObject({ sourceRows: 0, parsedQuantity: 0 });
    else expect(response.json().state).not.toBe("ready");
    expect(response.json().expectedCatalogReview.generationId).toBe("legacy-baseline");
  }
  const conflict = await app.inject({
    method: "POST",
    url: routes[0]!.url,
    headers,
    payload: { csv: csv.replace("nonfoil", "foil") },
  });
  expect(conflict.statusCode, conflict.body).toBe(200);
  expect(conflict.json().summary).toMatchObject({
    sourceRows: 1,
    matchedQuantity: 0,
    invalidRows: 1,
    reviewQuantity: 2,
  });
  expect(releases).toBe(acquisitions);
});

it("runs POST security checks before leases and still rejects every apply owner", async () => {
  const before = acquisitions;
  for (const route of routes) {
    for (const unsafe of [
      { ...headers, host: "evil.example" },
      { ...headers, origin: "https://evil.example" },
      { ...headers, "x-mtg-tool-write-token": "stale" },
    ]) {
      expect((await app.inject({ method: "POST", ...route, headers: unsafe })).statusCode).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: "POST",
          url: route.url,
          headers: { ...headers, "content-type": "text/plain" },
          payload: "{}",
        })
      ).statusCode,
    ).toBe(415);
    expect(
      (
        await app.inject({
          method: "POST",
          url: route.url.replace("preview", "apply"),
          headers,
          payload: route.payload,
        })
      ).statusCode,
    ).toBe(503);
  }
  expect(acquisitions).toBe(before);
});

it("fails all previews closed while activation smoke is pending", async () => {
  await fixture.activate(await fixture.candidate("pending-preview"), [], true);
  for (const route of routes) {
    const response = await app.inject({ method: "POST", ...route, headers });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.body).not.toContain(root);
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("changes the review epoch after a relevant user write without inventing a new catalog generation", async () => {
  const route = routes[2]!;
  const previous = await app.inject({ method: "POST", ...route, headers });
  fixture.db.prepare("UPDATE inventory_lots SET quantity=quantity+1 WHERE id='new-lot'").run();
  const next = await app.inject({ method: "POST", ...route, headers });
  expect(previous.statusCode, previous.body).toBe(200);
  expect(next.statusCode, next.body).toBe(200);
  const oldBinding = previous.json().expectedCatalogReview;
  const newBinding = next.json().expectedCatalogReview;
  expect(newBinding).toEqual({ ...oldBinding, referenceEpoch: readReferenceToken(fixture.db).referenceEpoch });
  expect(newBinding.referenceEpoch).not.toBe(oldBinding.referenceEpoch);
  expect(next.json().sourceContentSha256).toBe(previous.json().sourceContentSha256);
  expect(releases).toBe(acquisitions);
});

it("keeps an in-flight preview on its old generation while new reviews select the activated head", async () => {
  const candidate = await fixture.candidate("preview-next");
  const entered = deferred();
  const gate = deferred();
  responseGate = { entered, gate };
  const oldRequest = app.inject({ method: "POST", ...routes[2]!, headers });
  try {
    await entered.promise;
    expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
    await fixture.activate(candidate);
    const next = await app.inject({ method: "POST", ...routes[2]!, headers });
    gate.resolve();
    const old = await oldRequest;
    expect(old.statusCode, old.body).toBe(200);
    expect(next.statusCode, next.body).toBe(200);
    expect(old.json().expectedCatalogReview.generationId).toBe("legacy-baseline");
    expect(next.json().expectedCatalogReview.generationId).toBe("preview-next");
    expect(next.json().expectedCatalogSnapshotId).not.toBe(old.json().expectedCatalogSnapshotId);
    expect(old.json().sourceContentSha256).toBe(next.json().sourceContentSha256);
    expect(releases).toBe(acquisitions);
    expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  } finally {
    gate.resolve();
    await oldRequest;
  }
});
