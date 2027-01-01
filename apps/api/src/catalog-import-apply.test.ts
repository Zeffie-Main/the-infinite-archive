import { deckDocumentResponseSchema, deckListResponseSchema, deckPresentationResponseSchema } from "@mtg-tool/shared";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deleteDeck, type CatalogReadStore } from "@mtg-tool/data";
import {
  configureCollectionReaderFixture,
  configureDeckReaderFixture,
  createApplicationReaderFixture,
} from "../../../packages/data/scripts/catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "../../../packages/data/scripts/catalog-application-readers.js";
import { createSyntheticCatalogWriteStore } from "../../../packages/data/scripts/catalog-application-writers.js";
import { readSyntheticActivationState } from "../../../packages/data/scripts/catalog-activation-coordinator.js";
import { readReferenceToken } from "../../../packages/data/scripts/catalog-reference-epochs.js";
import { probeSyntheticRetirement } from "../../../packages/data/scripts/catalog-coordinated-backup.js";
import { buildApp } from "./app.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let store: CatalogReadStore;
let headers: Record<string, string>;
let preferences: unknown;
let acquisitions: number;
let releases: number;
let failRead = false;
let preApply: (() => void) | undefined;
const name = "Fixture Dawn // Fixture Dusk";
const printing = "20000000-0000-4000-8000-000000000002";
const deckId = "60000000-0000-4000-8000-000000000001";
const oldVersion = "70000000-0000-4000-8000-000000000001";
const csv = "quantity,name,scryfall_id,finish\n2," + name + "," + printing + ",nonfoil\n";
const specs = [
  { url: "/api/collection/import", input: { csv } },
  { url: "/api/decks/import", input: { text: "2 " + name } },
  { url: "/api/decks/import/file", input: { content: "2 " + name + " (tst) 002a", format: "manabox-deck-text-v1" } },
];
function state() {
  return {
    reference: readReferenceToken(fixture.db),
    activation: readSyntheticActivationState(fixture.db),
    rows: [
      "catalog_oracle_identities",
      "catalog_printing_identities",
      "catalog_finish_identities",
      "catalog_image_identities",
      "import_batches",
      "import_rows",
      "inventory_lots",
      "collection_snapshots",
      "collection_source_heads",
      "decks",
      "deck_versions",
      "deck_entries",
      "deck_heads",
      "catalog_dependency_sets",
      "catalog_activation_jobs",
    ].map((table) => fixture.db.prepare("SELECT * FROM " + table).all()),
  };
}
async function preview(index: number, input: Record<string, unknown> = specs[index]!.input) {
  const spec = specs[index]!;
  const response = await app.inject({ method: "POST", url: spec.url + "/preview", headers, payload: input });
  expect(response.statusCode, response.body).toBe(200);
  return { ...input, ...response.json(), title: "Imported", notes: "Authored test", preferences, choices: [] };
}
async function apply(index: number, payload: unknown) {
  return app.inject({ method: "POST", url: specs[index]!.url + "/apply", headers, payload });
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-api-apply-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"), false, (connection) => {
    configureCollectionReaderFixture(connection);
    configureDeckReaderFixture(connection);
    // The migration fixture deliberately has non-wire identifiers; this API fixture uses canonical decks.
    deleteDeck(connection, "deck", "v2");
  });
  acquisitions = releases = 0;
  failRead = false;
  preApply = undefined;
  const verified = createSyntheticCatalogReadStore(fixture.handle);
  store = {
    async acquire() {
      if (failRead) throw new Error("Injected unavailable display read");
      const lease = await verified.acquire();
      acquisitions++;
      let released = false;
      return {
        ...lease,
        release() {
          if (!released) {
            released = true;
            releases++;
            lease.release();
          }
        },
      };
    },
  };
  const writer = createSyntheticCatalogWriteStore(fixture.handle);
  app = await buildApp({
    catalogReadStore: store,
    catalogWriteStore: {
      async apply(lease, plan) {
        const result = await writer.apply(lease, plan);
        if (failDisplayAfterCommit) failRead = true;
        return result;
      },
    },
    serveWeb: false,
    imageCacheDirectory: false,
  });
  failDisplayAfterCommit = false;
  app.addHook("preHandler", async (request) => {
    if (request.url.endsWith("/apply")) {
      const hook = preApply;
      preApply = undefined;
      hook?.();
    }
  });
  const token = (await app.inject({ url: "/api/health" })).json().writeToken;
  headers = { origin: "http://127.0.0.1:4310", "content-type": "application/json", "x-mtg-tool-write-token": token };
  preferences = JSON.parse(
    (
      fixture.db.prepare("SELECT preferences_json FROM deck_versions WHERE id=?").get(oldVersion) as {
        preferences_json: string;
      }
    ).preferences_json,
  );
});
let failDisplayAfterCommit: boolean;

it("refuses empty decks and requires explicit unknown deck choices before changing user state", async () => {
  for (const index of [1, 2]) {
    const empty = await preview(index, index === 1 ? { text: "" } : { content: "", format: "manabox-deck-text-v1" });
    const emptyResponse = await apply(index, empty);
    expect(emptyResponse.statusCode, emptyResponse.body).toBe(400);
    expect(emptyResponse.json()).toMatchObject({ error: "No deck lines matched a card; nothing was imported." });
    const before = state();
    const unknown = await preview(
      index,
      index === 1
        ? { text: "2 Authored unknown card" }
        : { content: "2 Authored unknown card", format: "manabox-deck-text-v1" },
    );
    expect((await apply(index, unknown)).statusCode).toBe(400);
    expect(state()).toEqual(before);
    const response = await apply(index, { ...unknown, choices: [{ lineNumber: 1, state: "unresolved" }] });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().document.version.entries).toMatchObject([
      { quantity: 2, identity: { state: "unknown", reason: "unresolved" }, printing: { state: "unlocked" } },
    ]);
    expect((await app.inject({ url: "/api/decks" })).statusCode).toBe(200);
  }
});
afterEach(async () => {
  await app?.close();
  if (fixture?.db.open) fixture.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(".." + sep) && !child.includes(sep) && child.startsWith("mtg-api-apply-test-"));
  await rm(root, { recursive: true, force: true });
});

it("returns a refreshed collection display after a real HTTP apply", async () => {
  const reviewed = await preview(0);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(address + "/api/collection/import/apply", {
    method: "POST",
    headers,
    body: JSON.stringify(reviewed),
  });
  expect(response.status).toBe(200);
  const result = (await response.json()) as {
    state: string;
    snapshotId: string;
    collection: { activeSnapshotId: string } | null;
  };
  expect(result.state).toBe("applied");
  expect(result.collection?.activeSnapshotId).toBe(result.snapshotId);
  expect(releases).toBe(acquisitions);
});

it("applies all three imports and reopens readable immutable user history without catalog writes", async () => {
  const before = state();
  for (let index = 0; index < 3; index++) {
    const reviewed = await preview(index);
    const response = await apply(index, reviewed);
    expect(response.statusCode, response.body).toBe(index === 0 ? 200 : 201);
    expect(response.headers["cache-control"]).toBe("no-store");
    if (index === 0) {
      expect(response.json()).toMatchObject({ state: "applied", quantity: 2, rows: 1 });
      expect(response.json().collection.activeSnapshotId).toBe(response.json().snapshotId);
      const exported = await app.inject({ url: "/api/collection/export.csv" });
      expect(exported.statusCode, exported.body).toBe(200);
      expect(exported.body).toContain(printing);
      expect(fixture.db.prepare("SELECT * FROM collection_snapshots WHERE id='reader-collection'").get()).toBeDefined();
    } else {
      const document = response.json().document;
      expect(document.version.entries[0]).toMatchObject({ quantity: 2, identity: { state: "known" } });
      if (index === 2)
        expect(document.version.entries[0].printing).toMatchObject({ state: "printing", printingId: printing });
      const read = await app.inject({ url: "/api/decks/" + document.deckId });
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json().document).toEqual({
        ...document,
        checks: { validation: { state: "not-validated" }, bracket: null },
      });
    }
    expect(releases).toBe(acquisitions);
  }
  expect(state().reference.referenceEpoch).not.toBe(before.reference.referenceEpoch);
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  expect(
    (fixture.db.pragma("database_list") as { name: string }[]).map((row) => row.name).filter((name) => name !== "temp"),
  ).toEqual(["main"]);
  expect(fixture.db.pragma("foreign_key_check")).toEqual([]);
});

it("retains original revisions, adds a file import to the existing line and rejects a stale deck head", async () => {
  const oldRows = fixture.db.prepare("SELECT * FROM deck_entries WHERE version_id=?").all(oldVersion);
  const reviewed = await preview(2);
  const response = await apply(2, { ...reviewed, targetDeckId: deckId, expectedActiveVersionId: oldVersion });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().document.version).toMatchObject({ revision: 2, previousVersionId: oldVersion, notes: "" });
  expect(response.json().document.version.entries).toMatchObject([{ name: "Fixture Card", quantity: 3 }]);
  expect(fixture.db.prepare("SELECT * FROM deck_entries WHERE version_id=?").all(oldVersion)).toEqual(oldRows);
  const next = await preview(2);
  const before = state();
  expect((await apply(2, { ...next, targetDeckId: deckId, expectedActiveVersionId: oldVersion })).statusCode).toBe(409);
  expect(state()).toEqual(before);
  expect((await apply(2, { ...next, targetDeckId: deckId })).statusCode).toBe(400);
});

it("preserves a revision's stored tokens when a reviewed file import updates that deck", async () => {
  const read = (await app.inject({ url: "/api/decks/" + deckId })).json();
  const token = {
    relatedScryfallId: printing,
    name: "Fixture Token",
    typeLine: "Token Artifact — Fixture",
    image: { printingId: printing, faceIndex: 0 },
  };
  const appended = await app.inject({
    method: "POST",
    url: "/api/decks/" + deckId + "/versions",
    headers,
    payload: {
      document: { ...read.document, version: { ...read.document.version, tokens: [token] } },
      expectedActiveVersionId: read.document.version.versionId,
      expectedCatalogReview: read.catalogReview,
    },
  });
  expect(appended.statusCode, appended.body).toBe(200);
  const current = appended.json().document;
  expect(current.version.tokens).toEqual([token]);

  const response = await apply(2, {
    ...(await preview(2)),
    targetDeckId: deckId,
    expectedActiveVersionId: current.version.versionId,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().document.version.tokens).toEqual([token]);
});

it("adds a repeated file import to the existing line instead of duplicating it", async () => {
  const first = await apply(2, {
    ...(await preview(2)),
    targetDeckId: deckId,
    expectedActiveVersionId: oldVersion,
  });
  expect(first.statusCode, first.body).toBe(200);
  const current = first.json().document;
  const second = await apply(2, {
    ...(await preview(2)),
    targetDeckId: deckId,
    expectedActiveVersionId: current.version.versionId,
  });
  expect(second.statusCode, second.body).toBe(200);
  expect(second.json().document.version.entries).toMatchObject([{ name: "Fixture Card", quantity: 5 }]);
});

it("refuses an additive deck import exceeding the line limit without changing the deck", async () => {
  const reviewed = await preview(2, { content: `10000 ${name} (tst) 002a`, format: "manabox-deck-text-v1" });
  const before = state();
  const response = await apply(2, { ...reviewed, targetDeckId: deckId, expectedActiveVersionId: oldVersion });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json().error).toContain("10,000-copy limit");
  expect(state()).toEqual(before);
  expect((await app.inject({ url: "/api/decks/" + deckId })).json().document.version.versionId).toBe(oldVersion);
});

it("adds an identical collection reapply instead of reporting a no-op", async () => {
  expect((await apply(0, await preview(0))).statusCode).toBe(200);
  const reviewed = await preview(0);
  const again = await apply(0, reviewed);
  expect(again.statusCode, again.body).toBe(200);
  expect(again.json().state).toBe("applied");
  expect(fixture.db.prepare("SELECT count(*) FROM import_batches").pluck().get()).toBe(3);
  expect(
    fixture.db
      .prepare("SELECT sum(quantity) FROM inventory_lots WHERE source_namespace='primary-collection'")
      .pluck()
      .get(),
  ).toBe(4);
});

it("strictly parses and compares every review field before admitting user mutations", async () => {
  for (let index = 0; index < 3; index++) {
    const reviewed = await preview(index);
    const before = state();
    for (const binding of [
      undefined,
      {},
      { ...reviewed.expectedCatalogReview, extra: true },
      { ...reviewed.expectedCatalogReview, version: 2 },
      ...["01", "abc", "", "-1", " 1", "1.0", "1\n", "9".repeat(100)].map((referenceEpoch) => ({
        ...reviewed.expectedCatalogReview,
        referenceEpoch,
      })),
      { ...reviewed.expectedCatalogReview, dependencySetId: reviewed.expectedCatalogReview.dependencySetId + "\n" },
      { ...reviewed.expectedCatalogReview, activationSequence: "9223372036854775808" },
    ]) {
      const response = await apply(index, { ...reviewed, expectedCatalogReview: binding });
      expect(response.statusCode, response.body).toBe(400);
      expect(state()).toEqual(before);
    }
    for (const [key, value] of Object.entries(reviewed.expectedCatalogReview)) {
      if (key === "version") continue;
      const replacement =
        key === "dependencySetId"
          ? "a".repeat(64)
          : typeof value === "string" && /^\d+$/.test(value)
            ? String(BigInt(value) + 1n)
            : "different";
      const response = await apply(index, {
        ...reviewed,
        expectedCatalogReview: { ...reviewed.expectedCatalogReview, [key]: replacement },
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(state()).toEqual(before);
    }
  }
  expect(releases).toBe(acquisitions);
});

it("rejects changed source hashes, wrong user heads, empty, unknown and finish-conflicting collection rows", async () => {
  const reviewed = await preview(0);
  const before = state();
  expect((await apply(0, { ...reviewed, csv: csv.replace("2,", "3,") })).statusCode).toBe(409);
  expect((await apply(0, { ...reviewed, expectedActiveSnapshotId: "wrong" })).statusCode).toBe(409);
  expect((await apply(0, { ...reviewed, expectedActiveSnapshotId: undefined })).statusCode).toBe(400);
  for (const input of [
    "quantity,name,scryfall_id,finish\n",
    csv.replace(name, "No Such Fixture").replace(printing, ""),
    csv.replace("nonfoil", "foil"),
  ]) {
    const payload = await preview(0, { csv: input });
    const response = await apply(0, payload);
    expect(response.statusCode, response.body).toBe(422);
  }
  for (const index of [1, 2]) {
    const payload = await preview(index);
    const response = await apply(index, { ...payload, sourceContentSha256: "0".repeat(64) });
    expect(response.statusCode, response.body).toBe(409);
  }
  expect(state()).toEqual(before);
});

it("requires explicit correction warning acknowledgement and preserves raw provenance", async () => {
  const conflict = csv.replace(printing, "20000000-0000-4000-8000-000000000099");
  const payload = await preview(0, { csv: conflict, corrections: [{ rowNumber: 2, printingId: printing }] });
  const before = state();
  const refused = await apply(0, payload);
  expect(refused.statusCode, refused.body).toBe(422);
  expect(state()).toEqual(before);
  const response = await apply(0, { ...payload, acknowledgeWarnings: true });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().sourceContentSha256).toBe(payload.sourceContentSha256);
  expect(response.json().contentSha256).toBe(payload.contentSha256);
  expect(payload.contentSha256).not.toBe(payload.sourceContentSha256);
});

it("rejects corrections changed after review before writing and preserves checksum refusal priority", async () => {
  const conflict = csv.replace(printing, "20000000-0000-4000-8000-000000000099");
  const payload = await preview(0, { csv: conflict, corrections: [{ rowNumber: 2, printingId: printing }] });
  const before = state();
  // Removing the reviewed correction changes the effective hash, even with identical source bytes.
  const changed = await apply(0, { ...payload, corrections: [], expectedActiveSnapshotId: undefined });
  expect(changed.statusCode, changed.body).toBe(409);
  expect(state()).toEqual(before);
  const unacknowledged = await apply(0, payload);
  expect(unacknowledged.statusCode, unacknowledged.body).toBe(422);
  expect(state()).toEqual(before);
  const accepted = await apply(0, { ...payload, acknowledgeWarnings: true });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(accepted.json()).toMatchObject({
    contentSha256: payload.contentSha256,
    sourceContentSha256: payload.sourceContentSha256,
  });
});

it("rejects a user change between lease acquisition and apply and activation-invalidated reviews", async () => {
  const payload = await preview(0);
  preApply = () => fixture.db.prepare("UPDATE inventory_lots SET quantity=quantity+1 WHERE id='new-lot'").run();
  const response = await apply(0, payload);
  expect(response.statusCode, response.body).toBe(409);
  expect(
    fixture.db
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace='primary-collection'")
      .get(),
  ).toEqual({ active_snapshot_id: "reader-collection" });
  const next = await preview(2);
  await fixture.activate(await fixture.candidate("apply-next"));
  const before = state();
  expect((await apply(2, next)).statusCode).toBe(409);
  expect(state()).toEqual(before);
});

it("enforces loopback/token/JSON before acquiring write leases and gates pending catalog writes", async () => {
  const count = acquisitions;
  for (const spec of specs) {
    for (const unsafe of [
      { ...headers, host: "evil.example" },
      { ...headers, origin: "https://evil.example" },
      { ...headers, "x-mtg-tool-write-token": "stale" },
    ]) {
      expect(
        (await app.inject({ method: "POST", url: spec.url + "/apply", headers: unsafe, payload: {} })).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: "POST",
          url: spec.url + "/apply",
          headers: { ...headers, "content-type": "text/plain" },
          payload: "{}",
        })
      ).statusCode,
    ).toBe(415);
  }
  expect(acquisitions).toBe(count);
  expect((await app.inject({ method: "POST", url: "/api/decks", headers, payload: {} })).statusCode).toBe(400);
  await fixture.activate(await fixture.candidate("apply-pending"), [], true);
  for (const spec of specs)
    expect((await app.inject({ method: "POST", url: spec.url + "/apply", headers, payload: {} })).statusCode).toBe(503);
  expect(releases).toBe(acquisitions);
});

it("returns the committed receipt if its subsequent collection display lease is unavailable", async () => {
  const reviewed = await preview(0);
  failDisplayAfterCommit = true;
  const response = await apply(0, reviewed);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ state: "applied", collection: null, collectionUnavailable: true });
  expect(
    fixture.db
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace='primary-collection'")
      .get(),
  ).toEqual({ active_snapshot_id: response.json().snapshotId });
  expect(releases).toBe(acquisitions);
});

it("guards canonical deck create, append, presentation and delete with catalog review and immutable heads", async () => {
  const directory = await app.inject({ url: "/api/decks" });
  const expectedCatalogReview = deckListResponseSchema.parse(directory.json()).catalogReview;
  expect(expectedCatalogReview).toMatchObject({ version: 1 });
  const before = state();
  const missing = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Canonical" } });
  expect(missing.statusCode).toBe(400);
  expect(state()).toEqual(before);
  const created = await app.inject({
    method: "POST",
    url: "/api/decks",
    headers,
    payload: { title: "Canonical", expectedCatalogReview },
  });
  expect(created.statusCode, created.body).toBe(201);
  const createdResponse = deckDocumentResponseSchema.parse(created.json());
  const initial = createdResponse.document;
  expect(createdResponse.catalogReview).not.toEqual(expectedCatalogReview);
  const stale = await app.inject({
    method: "POST",
    url: "/api/decks",
    headers,
    payload: { title: "Stale", expectedCatalogReview },
  });
  expect(stale.statusCode).toBe(409);
  const appended = await app.inject({
    method: "POST",
    url: "/api/decks/" + initial.deckId + "/versions",
    headers,
    payload: {
      document: { ...initial, version: { ...initial.version, title: "Edited" } },
      expectedActiveVersionId: initial.version.versionId,
      expectedCatalogReview: createdResponse.catalogReview,
    },
  });
  expect(appended.statusCode, appended.body).toBe(200);
  const appendedResponse = deckDocumentResponseSchema.parse(appended.json());
  const version = appendedResponse.document.version;
  expect(appendedResponse.catalogReview).not.toEqual(createdResponse.catalogReview);
  expect(version.previousVersionId).toBe(initial.version.versionId);
  expect(version.revision).toBe(2);
  const saved = await app.inject({
    method: "PUT",
    url: "/api/decks/" + initial.deckId + "/presentation",
    headers,
    payload: {
      expectedActiveVersionId: version.versionId,
      title: "Renamed",
      artwork: null,
      expectedCatalogReview: appendedResponse.catalogReview,
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(deckPresentationResponseSchema.parse(saved.json()).document.version.revision).toBe(3);
  const review = (await app.inject({ url: "/api/decks/" + initial.deckId })).json();
  const wrongHead = await app.inject({
    method: "DELETE",
    url: "/api/decks/" + initial.deckId,
    headers,
    payload: { expectedActiveVersionId: version.versionId, expectedCatalogReview: review.catalogReview },
  });
  expect(wrongHead.statusCode).toBe(409);
  const deleted = await app.inject({
    method: "DELETE",
    url: "/api/decks/" + initial.deckId,
    headers,
    payload: {
      expectedActiveVersionId: review.document.version.versionId,
      expectedCatalogReview: review.catalogReview,
    },
  });
  expect(deleted.statusCode, deleted.body).toBe(204);
  expect((await app.inject({ url: "/api/decks/" + initial.deckId })).statusCode).toBe(404);
  expect(releases).toBe(acquisitions);
});

it("rejects malformed presentation and unknown exact printing atomically and enforces loopback guards on canonical writes", async () => {
  const read = (await app.inject({ url: "/api/decks/" + deckId })).json();
  const before = state();
  const count = acquisitions;
  for (const [method, url] of [
    ["POST", "/api/decks"],
    ["POST", "/api/decks/" + deckId + "/versions"],
    ["PUT", "/api/decks/" + deckId + "/presentation"],
    ["DELETE", "/api/decks/" + deckId],
  ] as const) {
    for (const unsafe of [
      { ...headers, host: "evil.example" },
      { ...headers, origin: "https://evil.example" },
      { ...headers, "x-mtg-tool-write-token": "stale" },
    ])
      expect((await app.inject({ method, url, headers: unsafe, payload: {} })).statusCode).toBe(403);
    expect(
      (await app.inject({ method, url, headers: { ...headers, "content-type": "text/plain" }, payload: "{}" }))
        .statusCode,
    ).toBe(415);
  }
  expect(acquisitions).toBe(count);
  const payload = {
    expectedActiveVersionId: oldVersion,
    title: "Invalid",
    artwork: { printingId: printing, faceIndex: 99 },
    expectedCatalogReview: read.catalogReview,
  };
  expect(
    (await app.inject({ method: "PUT", url: "/api/decks/" + deckId + "/presentation", headers, payload })).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/decks/" + deckId + "/presentation",
        headers,
        payload: { ...payload, artwork: null, extra: true },
      })
    ).statusCode,
  ).toBe(400);
  const document = read.document;
  document.version.entries[0].printing.printingId = "20000000-0000-4000-8000-000000000099";
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/decks/" + deckId + "/versions",
        headers,
        payload: { document, expectedActiveVersionId: oldVersion, expectedCatalogReview: read.catalogReview },
      })
    ).statusCode,
  ).toBe(400);
  expect(state()).toEqual(before);
  expect(releases).toBe(acquisitions);
});
