import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "@mtg-tool/data";
import { createCatalogReadView } from "../../../packages/data/src/catalog-read-view.js";
import type { CatalogReadStore } from "@mtg-tool/data";
import {
  configureCollectionReaderFixture,
  configureDeckReaderFixture,
  createApplicationReaderFixture,
} from "../../../packages/data/scripts/catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "../../../packages/data/scripts/catalog-application-readers.js";
import { probeSyntheticRetirement } from "../../../packages/data/scripts/catalog-coordinated-backup.js";
import { buildApp } from "./app.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
let acquisitions: number;
let releases: number;
let store: CatalogReadStore;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-api-readers-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"), false, (connection) => {
    configureCollectionReaderFixture(connection);
    configureDeckReaderFixture(connection);
  });
  acquisitions = releases = 0;
  const verified = createSyntheticCatalogReadStore(fixture.handle);
  store = {
    async acquire() {
      acquisitions++;
      const lease = await verified.acquire();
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
});
// The shared catalog reader keeps one lease between responses; app close releases it.
const expectOnlySharedReaderHeld = () => expect(acquisitions - releases).toBeLessThanOrEqual(1);
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  if (fixture?.db.open) fixture.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-api-readers-test-"));
  await rm(root, { recursive: true, force: true });
});
async function appFor(reader = store, cache: { imageCacheDirectory?: string; imageFetcher?: typeof fetch } = {}) {
  const app = await buildApp({ catalogReadStore: reader, serveWeb: false, imageCacheDirectory: false, ...cache });
  apps.push(app);
  return app;
}
it("keeps complete deck facts identical while selecting artwork through bounded three-component image lookups", async () => {
  const original = await store.acquire();
  const files = original.connection.sqlite.pragma("database_list") as { name: string; file: string }[];
  const catalogFile = files.find((row) => row.name === "catalog_0")!.file;
  const userFile = files.find((row) => row.name === "main")!.file;
  const components = [0, 1, 2].map((index) => ({
    generationId: `authored-${index}`,
    path: join(root, `art-${index}.sqlite`),
  }));
  for (const component of components) await copyFile(catalogFile, component.path);
  const connection = openDatabase(userFile, { readonly: true });
  const projected = createCatalogReadView(connection.sqlite, components, original.sourceSnapshotId);
  const prepare = projected.sqlite.prepare.bind(projected.sqlite);
  const plans: string[] = [];
  const spy = vi.spyOn(projected.sqlite, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes("selected_images")) {
      // The batched art read (#810) uses .all; the per-entry reads before it used .get.
      for (const method of ["get", "all"] as const) {
        const run = statement[method].bind(statement) as (...args: unknown[]) => unknown;
        vi.spyOn(statement, method).mockImplementation(((...args: unknown[]) => {
          plans.push(
            ...(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail),
          );
          return run(...args);
        }) as never);
      }
    }
    return statement;
  });
  try {
    const baselineApp = await appFor();
    const composedApp = await appFor({ acquire: async () => ({ ...original, connection: projected, release() {} }) });
    const url = "/api/decks/60000000-0000-4000-8000-000000000001/versions/70000000-0000-4000-8000-000000000001/facts";
    const baseline = await baselineApp.inject({ url });
    const composed = await composedApp.inject({ url });
    expect(baseline.statusCode, baseline.body).toBe(200);
    expect(composed.statusCode, composed.body).toBe(200);
    expect(composed.body).toBe(baseline.body);
    expect(
      plans.filter((detail) => detail.includes("SEARCH t USING INDEX sqlite_autoindex_printing_images_1")).length,
    ).toBeGreaterThanOrEqual(3);
    expect(plans).not.toContain("MATERIALIZE printing_images");
    const searchUrl = "/api/cards/search?q=Fixture";
    const baselineSearch = await baselineApp.inject({ url: searchUrl });
    const composedSearch = await composedApp.inject({ url: searchUrl });
    expect(composedSearch.statusCode, composedSearch.body).toBe(200);
    expect(composedSearch.body).toBe(baselineSearch.body);
    expect(composedSearch.json().matches[0].defaultFinish).toBe("nonfoil");
  } finally {
    spy.mockRestore();
    projected.close();
    original.release();
  }
});
it("serves card/set owners and health with one released, verified lease per response", async () => {
  const app = await appFor();
  let sharedReaderBuilt = false;
  for (const url of [
    "/api/health",
    "/api/cards/search?q=Fixture",
    "/api/cards/directory",
    "/api/sets",
    "/api/sets/search?q=tst",
    "/api/sets/printings?setCode=tst",
    "/api/cards/printings?printingId=20000000-0000-4000-8000-000000000001",
    "/api/decks/60000000-0000-4000-8000-000000000001/versions/70000000-0000-4000-8000-000000000001/art-options",
  ]) {
    const result = await app.inject({ url });
    expect(result.statusCode, `${url}: ${result.body}`).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expectOnlySharedReaderHeld();
    sharedReaderBuilt ||= url.startsWith("/api/cards/printings");
    expect(probeSyntheticRetirement(fixture.handle)).toBe(sharedReaderBuilt ? "leased" : "available");
  }
  const invalid = await app.inject({ url: "/api/sets/search" });
  expect(invalid.statusCode).toBe(400);
  const missing = await app.inject({ url: "/api/cards/printings?printingId=20000000-0000-4000-8000-000000000099" });
  expect(missing.statusCode).toBe(404);
  const missingArt = await app.inject({
    url: "/api/decks/60000000-0000-4000-8000-000000000001/versions/70000000-0000-4000-8000-000000000099/art-options",
  });
  expect(missingArt.statusCode).toBe(404);
  expectOnlySharedReaderHeld();
  await app.close();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
it("serves printing batches from one shared reader and releases it when the app closes", async () => {
  const app = await appFor();
  const url = "/api/cards/printings?printingIds=20000000-0000-4000-8000-000000000001";
  for (let run = 0; run < 3; run++) {
    const response = await app.inject({ url });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().printings[0].result.state).toBe("resolved");
  }
  // Three response leases plus the one shared reader.
  expect(acquisitions).toBe(4);
  expect(releases).toBe(3);
  await app.close();
  expect(releases).toBe(4);
});
it("plans deck price lookups on the shared reader so the facts response does not block the loop (#1587)", async () => {
  const app = await appFor();
  const url = "/api/decks/60000000-0000-4000-8000-000000000001/versions/70000000-0000-4000-8000-000000000001/facts";
  const response = await app.inject({ url });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().priceSummary.totalQuantity).toBeGreaterThan(0);
  // One response lease plus the shared reader, which only the price summary can have built here.
  expect(acquisitions).toBe(2);
  expect(releases).toBe(1);
});
it("runs security guards before acquisition and fails closed for unported operations", async () => {
  const app = await appFor();
  for (const headers of [{ host: "evil.example" }, { origin: "https://evil.example" }]) {
    expect((await app.inject({ url: "/api/health", headers })).statusCode).toBe(403);
  }
  expect((await app.inject({ url: "/api/cards/search?q=a&q=b" })).statusCode).toBe(400);
  expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", payload: {} })).statusCode).toBe(403);
  expect(acquisitions).toBe(0);
  const health = await app.inject({ url: "/api/health" });
  const token = health.json().writeToken as string;
  const result = await app.inject({
    method: "POST",
    url: "/api/catalog/refresh",
    headers: { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": token },
    payload: {},
  });
  expect(result.statusCode).toBe(503);
  for (const url of ["/api/catalog/status", "/api/system/backup/status"]) {
    const response = await app.inject({ url });
    expect(response.statusCode, `${url}: ${response.body}`).toBe(503);
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  const unknown = await app.inject({ url: "/api/decks/60000000-0000-4000-8000-000000000001/presentation" });
  expect(unknown.statusCode).toBe(404);
  expect(unknown.headers["cache-control"]).toBe("no-store");
  expect(acquisitions).toBe(1);
});

it("serves Commander context from the same split catalog lease", async () => {
  const app = await appFor();
  const commanders = encodeURIComponent(
    JSON.stringify({ commanderOracleIds: ["10000000-0000-4000-8000-000000000001"] }),
  );
  const response = await app.inject({ url: `/api/cards/commander-context?commanders=${commanders}` });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toMatchObject({ state: "unavailable" });
  expectOnlySharedReaderHeld();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("serves deck display, version history, and stored validation status from one split lease", async () => {
  const app = await appFor();
  const deckId = "60000000-0000-4000-8000-000000000001";
  const versionId = "70000000-0000-4000-8000-000000000001";
  const responses = [];
  for (const url of [
    `/api/decks`,
    `/api/decks/${deckId}`,
    `/api/decks/${deckId}/versions`,
    `/api/decks/${deckId}/versions/${versionId}`,
    `/api/decks/${deckId}/validation`,
  ]) {
    const response = await app.inject({ url });
    expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expectOnlySharedReaderHeld();
    responses.push(response);
  }
  expect(responses[0]?.json().decks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        deckId,
        title: "A Reader Fixture",
        entryCount: 1,
        artwork: { printingId: "20000000-0000-4000-8000-000000000002", faceIndex: 0 },
      }),
    ]),
  );
  expect(responses[1]?.json()).toMatchObject({
    document: { deckId, version: { versionId, title: "A Reader Fixture" } },
  });
  expect(responses[2]?.json()).toMatchObject({ versions: [{ versionId, active: true }] });
  expect(responses[3]?.json()).toMatchObject({ document: { version: { versionId } } });
  expect(responses[4]?.json()).toEqual({ state: "not-validated" });
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("serves remaining deck readers and media status through one split lease", async () => {
  const app = await appFor();
  const deckId = "60000000-0000-4000-8000-000000000001";
  const versionId = "70000000-0000-4000-8000-000000000001";
  const routes = [
    `/api/decks/${deckId}/legality`,
    `/api/decks/${deckId}/export/manabox.txt`,
    `/api/decks/${deckId}/versions/${versionId}/facts`,
    "/api/media/status",
    "/api/images/20000000-0000-4000-8000-000000000001/0/small",
    `/api/decks/${deckId}/export/deck.csv`,
  ];
  const responses = [];
  for (const url of routes) {
    const response = await app.inject({ url });
    expect(response.headers["cache-control"]).toBe("no-store");
    expectOnlySharedReaderHeld();
    responses.push(response);
  }
  expect(responses[0]?.statusCode, responses[0]?.body).toBe(200);
  expect(responses[0]?.json()).toMatchObject({ state: "evaluated", deckId, deckVersionId: versionId });
  expect(responses[1]?.statusCode, responses[1]?.body).toBe(200);
  expect(responses[1]?.headers["content-type"]).toContain("text/plain");
  expect(responses[1]?.body).toContain("1 Fixture Card");
  expect(responses[2]?.statusCode).toBe(200);
  expect(responses[2]?.json()).toMatchObject({
    versionId,
    facts: [{ entryId: "80000000-0000-4000-8000-000000000001" }],
  });
  expect(responses[3]?.statusCode).toBe(200);
  expect(responses[4]?.statusCode).toBe(503);
  expect(responses[5]?.statusCode, responses[5]?.body).toBe(200);
  expect(responses[5]?.headers["content-type"]).toContain("text/csv");
  expect(responses[5]?.body).toContain("Fixture Card");
});

it("fetches and caches an exact provider image using configured offline media", async () => {
  const calls: string[] = [];
  const app = await appFor(store, {
    imageCacheDirectory: join(root, "images"),
    imageFetcher: async (input) => {
      calls.push(String(input));
      return new Response(new Uint8Array([255, 216, 255, 217]), { headers: { "content-type": "image/jpeg" } });
    },
  });
  const url = "/api/images/20000000-0000-4000-8000-000000000002/0/normal";
  const stored = await app.inject({ url });
  expect(stored.statusCode, stored.body).toBe(200);
  expect(stored.headers).toMatchObject({ "cache-control": "private, no-cache", "x-mtg-tool-image-cache": "stored" });
  const originalSource = stored.headers["x-mtg-tool-image-snapshot"];
  expect(typeof originalSource).toBe("string");
  expect(calls).toEqual([stored.headers["x-mtg-tool-image-source"]]);
  const hit = await app.inject({ url });
  expect(hit.statusCode).toBe(200);
  expect(hit.headers["x-mtg-tool-image-cache"]).toBe("hit");
  expect(hit.rawPayload).toEqual(stored.rawPayload);
  expect(calls).toHaveLength(1);
  await fixture.activate(
    await fixture.candidate("missing-image", (records) =>
      records.map((record) =>
        record.id === "20000000-0000-4000-8000-000000000002"
          ? {
              ...record,
              card_faces: (record.card_faces as Record<string, unknown>[]).map((face) => ({
                ...face,
                image_uris: undefined,
              })),
            }
          : record,
      ),
    ),
  );
  const retained = await app.inject({ url });
  expect(retained.statusCode, retained.body).toBe(200);
  expect(retained.headers["x-mtg-tool-image-cache"]).toBe("hit");
  expect(retained.headers["x-mtg-tool-image-snapshot"]).toBe(originalSource);
  expect(calls).toHaveLength(1);
  expectOnlySharedReaderHeld();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
});

it("releases configured image leases for invalid, absent, unknown and provider failure responses", async () => {
  let fetches = 0;
  const app = await appFor(store, {
    imageCacheDirectory: join(root, "images"),
    imageFetcher: async () => {
      fetches++;
      throw new Error("Authored offline provider failure");
    },
  });
  for (const suffix of [
    "invalid/0/normal",
    "20000000-0000-4000-8000-000000000002/no-face/normal",
    "20000000-0000-4000-8000-000000000002/21/normal",
    "20000000-0000-4000-8000-000000000002/0/huge",
  ]) {
    const response = await app.inject({ url: `/api/images/${suffix}` });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
    expectOnlySharedReaderHeld();
  }
  for (const suffix of [
    "20000000-0000-4000-8000-000000000099/0/normal",
    "20000000-0000-4000-8000-000000000002/9/normal",
  ]) {
    expect((await app.inject({ url: `/api/images/${suffix}` })).statusCode).toBe(404);
  }
  expect(fetches).toBe(0);
  const failure = await app.inject({ url: "/api/images/20000000-0000-4000-8000-000000000002/0/normal" });
  expect(failure.statusCode).toBe(502);
  expect(failure.headers["cache-control"]).toBe("no-store");
  expect(fetches).toBe(1);
  await fixture.activate(
    await fixture.candidate("unknown-image", (records) =>
      records.map((record) => ({
        ...record,
        image_uris: undefined,
        card_faces: (record.card_faces as Record<string, unknown>[] | undefined)?.map((face) => ({
          ...face,
          image_uris: undefined,
        })),
      })),
    ),
  );
  expect((await app.inject({ url: "/api/images/20000000-0000-4000-8000-000000000002/1/normal" })).statusCode).toBe(404);
  expect(fetches).toBe(1);
  expectOnlySharedReaderHeld();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
});

it("keeps image source provenance coherent through activation during a delayed provider fetch", async () => {
  const gate = deferred();
  const entered = deferred();
  let first = true;
  const app = await appFor(store, {
    imageCacheDirectory: join(root, "images"),
    imageFetcher: async () => {
      if (first) {
        first = false;
        entered.resolve();
        await gate.promise;
      }
      return new Response(new Uint8Array([255, 216, 255, 217]), { headers: { "content-type": "image/jpeg" } });
    },
  });
  const url = "/api/images/20000000-0000-4000-8000-000000000002/0/normal";
  const initialLease = await store.acquire();
  const originalSource = initialLease.sourceSnapshotId;
  initialLease.release();
  const candidate = await fixture.candidate("new-image", (records) =>
    records.map((record) =>
      record.id === "20000000-0000-4000-8000-000000000002"
        ? {
            ...record,
            card_faces: (record.card_faces as Record<string, unknown>[]).map((face, index) =>
              index === 0
                ? {
                    ...face,
                    image_uris: {
                      ...(face.image_uris as object),
                      normal: "https://cards.scryfall.io/normal/front/2/0/replaced.jpg",
                    },
                  }
                : face,
            ),
          }
        : record,
    ),
  );
  const oldRequest = app.inject({ url });
  try {
    await entered.promise;
    expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
    await fixture.activate(candidate);
    const current = await app.inject({ url });
    expect(current.statusCode, current.body).toBe(200);
    expect(current.headers["x-mtg-tool-image-source"]).toContain("replaced.jpg");
    expect(current.headers["x-mtg-tool-image-snapshot"]).not.toBe(originalSource);
    gate.resolve();
    const old = await oldRequest;
    expect(old.statusCode, old.body).toBe(200);
    expect(old.headers["x-mtg-tool-image-snapshot"]).toBe(originalSource);
    expect(old.headers["x-mtg-tool-image-source"]).not.toContain("replaced.jpg");
    expectOnlySharedReaderHeld();
    expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
  } finally {
    gate.resolve();
    await oldRequest;
  }
});
it("releases on handler failure and supports HEAD without creating a second lease", async () => {
  const app = await appFor();
  app.addHook("preHandler", async (request) => {
    if (request.url.includes("q=failure")) throw new Error("Authored handler failure");
  });
  expect((await app.inject({ url: "/api/cards/search?q=failure" })).statusCode).toBe(500);
  const result = await app.inject({ method: "HEAD", url: "/api/health" });
  expect(result.statusCode).toBe(200);
  expect(result.body).toBe("");
  expect(acquisitions).toBe(2);
  expect(releases).toBe(2);
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
it("returns a generic unavailable response on verification failure without retaining a lease", async () => {
  await fixture.activate(await fixture.candidate("pending"), [], true);
  const app = await appFor();
  const result = await app.inject({ url: "/api/health" });
  expect(result.statusCode).toBe(503);
  expect(result.body).not.toContain(root);
  expect(result.headers["cache-control"]).toBe("no-store");
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("releases a verified set symbol request without reading its connection", async () => {
  const readConnection = vi.fn(() => {
    throw new Error("This request does not need a catalog view");
  });
  const app = await appFor(
    {
      async acquire() {
        const lease = await store.acquire();
        return {
          ...lease,
          get connection() {
            return readConnection();
          },
        };
      },
    },
    {
      imageCacheDirectory: join(root, "images"),
      imageFetcher: async () => new Response(null, { status: 404 }),
    },
  );
  const response = await app.inject({ url: "/api/set-symbols/tst" });
  expect(response.statusCode, response.body).toBe(204);
  expect(readConnection).not.toHaveBeenCalled();
  expect(acquisitions).toBe(1);
  expect(releases).toBe(1);

  const health = await app.inject({ url: "/api/health" });
  expect(health.statusCode, health.body).toBe(503);
  expect(health.json()).toEqual({ error: "Catalog reader unavailable; verification or recovery required" });
  expect(readConnection).toHaveBeenCalledOnce();
  expect(releases).toBe(2);
});

it("releases the image hydration lease and job slot if its view fails to open", async () => {
  const app = await appFor(
    {
      async acquire() {
        const lease = await store.acquire();
        if (acquisitions === 1) return lease;
        return {
          ...lease,
          get connection(): typeof lease.connection {
            throw new Error("Authored view failure");
          },
        };
      },
    },
    { imageCacheDirectory: join(root, "images") },
  );
  const token = (await app.inject({ url: "/api/health" })).json().writeToken as string;
  const request = {
    method: "POST",
    url: "/api/media/hydrate/collection",
    headers: { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": token },
    payload: {},
  } as const;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await app.inject(request);
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toEqual({ error: "Catalog reader unavailable; verification or recovery required" });
  }
  expect(acquisitions).toBe(3);
  expect(releases).toBe(3);
});

it("holds the old generation through delayed response completion while later requests use the new head", async () => {
  const candidate = await fixture.candidate("next");
  const initialLease = await store.acquire();
  const initialSource = initialLease.sourceSnapshotId;
  initialLease.release();
  const gate = deferred();
  const entered = deferred();
  const app = await appFor();
  let first = true;
  app.addHook("onSend", async (_request, _reply, payload) => {
    if (first) {
      first = false;
      entered.resolve();
      await gate.promise;
    }
    return payload;
  });
  const oldResponse = app.inject({ url: "/api/health" });
  try {
    await entered.promise;
    expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
    await fixture.activate(candidate);
    const next = await app.inject({ url: "/api/health" });
    gate.resolve();
    const old = await oldResponse;
    expect(old.json().catalog.snapshotId).toBe(initialSource);
    expect(next.json().catalog.snapshotId).not.toBe(initialSource);
    expectOnlySharedReaderHeld();
    expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  } finally {
    gate.resolve();
    await oldResponse;
  }
});
it.each(["acquiring", "sending"])(
  "releases the lease when a native HTTP client disconnects while %s",
  async (phase) => {
    const gate = deferred();
    const entered = deferred();
    const released = deferred();
    const reader: CatalogReadStore = {
      async acquire() {
        const lease = await store.acquire();
        if (phase === "acquiring") {
          entered.resolve();
          await gate.promise;
        }
        return {
          ...lease,
          release() {
            lease.release();
            released.resolve();
          },
        };
      },
    };
    const app = await appFor(reader);
    if (phase === "sending")
      app.addHook("onSend", async (_request, _reply, payload) => {
        entered.resolve();
        await gate.promise;
        return payload;
      });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = httpRequest(`${address}/api/health`);
    client.on("error", () => {});
    client.end();
    try {
      await entered.promise;
      expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
      client.destroy();
      await new Promise<void>((done) => client.once("close", done));
      gate.resolve();
      await released.promise;
      expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
      expect(releases).toBe(1);
    } finally {
      client.destroy();
      gate.resolve();
    }
  },
);
it("refuses a simultaneous legacy pathname and split store", async () => {
  await expect(
    buildApp({ catalogReadStore: store, catalogDatabasePath: join(root, "must-not-exist.sqlite") }),
  ).rejects.toThrow(/cannot be combined/u);
  expect(acquisitions).toBe(0);
});

it("serves every collection reader with one lease, unchanged physical lots and exact export metadata", async () => {
  const app = await appFor();
  const before = fixture.db.prepare("SELECT * FROM inventory_lots ORDER BY id").all();
  const responses = [];
  for (const url of [
    "/api/collection",
    "/api/collection/status",
    "/api/collection/sets",
    "/api/collection/lots/30000000-0000-4000-8000-000000000001",
    "/api/collection/export.csv",
  ]) {
    const response = await app.inject({ url });
    expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expectOnlySharedReaderHeld();
    expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
    responses.push(response);
  }
  expect(responses[0]?.json()).toMatchObject({ totalLots: 4, totalQuantity: 10, items: expect.any(Array) });
  expect(responses[1]?.json()).toMatchObject({ activeSnapshotId: "reader-collection" });
  expect(responses[3]?.json()).toMatchObject({
    item: {
      lotId: "30000000-0000-4000-8000-000000000001",
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
      quantity: 4,
      purchasePriceAmount: "1.2500",
      purchasePriceCurrency: "EUR",
    },
  });
  expect(responses[4]?.headers).toMatchObject({
    "content-type": "text/csv; charset=utf-8",
    "x-mtg-tool-export-rows": "4",
    "x-mtg-tool-export-quantity": "10",
  });
  expect(responses[4]?.body).toContain("4.5000,near-mint,ja,USD");
  expect(fixture.db.prepare("SELECT * FROM inventory_lots ORDER BY id").all()).toEqual(before);
});

it("releases collection leases for invalid queries, absent lots, HEAD and export failures", async () => {
  const app = await appFor();
  app.addHook("preHandler", async (request) => {
    if (request.url === "/api/collection/export.csv?failure=1") throw new Error("Authored export failure");
  });
  for (const url of [
    "/api/collection?filters=oops",
    "/api/collection?filters=%5B%7B%7D%5D",
    "/api/collection?setCode=invalid%20set",
    "/api/collection/lots/invalid",
    `/api/collection/sets?q=${"x".repeat(201)}`,
  ]) {
    expect((await app.inject({ url })).statusCode, url).toBe(400);
    expectOnlySharedReaderHeld();
  }
  expect((await app.inject({ url: "/api/collection/lots/30000000-0000-4000-8000-000000000099" })).statusCode).toBe(404);
  const head = await app.inject({ method: "HEAD", url: "/api/collection/export.csv" });
  expect(head.statusCode).toBe(200);
  expect(head.body).toBe("");
  expect((await app.inject({ url: "/api/collection/export.csv?failure=1" })).statusCode).toBe(500);
  expectOnlySharedReaderHeld();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("returns explicit unavailable Commander collection context and releases its lease", async () => {
  fixture.db.prepare("DELETE FROM commander_rules_profile_heads").run();
  const app = await appFor();
  const filters = [
    {
      kind: "commander-legality",
      context: { commanderOracleIds: ["10000000-0000-4000-8000-000000000001"] },
      match: "any",
      outcomes: ["legal", "unknown"],
    },
  ];
  const response = await app.inject({ url: `/api/collection?filters=${encodeURIComponent(JSON.stringify(filters))}` });
  expect(response.statusCode).toBe(422);
  expect(response.json()).toMatchObject({ commanderContext: { state: "unavailable", reason: "no-active-profile" } });
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(acquisitions).toBe(1);
  expectOnlySharedReaderHeld();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("keeps a CSV response on its original user snapshot and generation through delayed completion", async () => {
  const candidate = await fixture.candidate("export-current", (records) =>
    records.map((record) => ({ ...record, name: "Current Export Fixture" })),
  );
  const gate = deferred();
  const entered = deferred();
  const app = await appFor();
  let first = true;
  app.addHook("onSend", async (request, _reply, payload) => {
    if (first && request.url === "/api/collection/export.csv") {
      first = false;
      entered.resolve();
      await gate.promise;
    }
    return payload;
  });
  const oldResponse = app.inject({ url: "/api/collection/export.csv" });
  try {
    await entered.promise;
    expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
    await fixture.activate(candidate);
    fixture.db.prepare("UPDATE inventory_lots SET quantity=8 WHERE id=?").run("30000000-0000-4000-8000-000000000001");
    const next = await app.inject({ url: "/api/collection/export.csv" });
    expect(next.statusCode, next.body).toBe(200);
    expect(next.headers["x-mtg-tool-export-quantity"]).toBe("14");
    expect(next.body).toContain("Current Export Fixture");
    gate.resolve();
    const old = await oldResponse;
    expect(old.headers["x-mtg-tool-export-quantity"]).toBe("10");
    expect(old.body).toContain("Fixture Dawn // Fixture Dusk");
    expect(old.body).not.toContain("Current Export Fixture");
    expectOnlySharedReaderHeld();
    expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  } finally {
    gate.resolve();
    await oldResponse;
  }
});

it("keeps collection apply unavailable and validates protected preview bodies in split mode", async () => {
  const app = await appFor();
  const health = await app.inject({ url: "/api/health" });
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": health.json().writeToken as string };
  expect(
    (await app.inject({ method: "POST", url: "/api/collection/import/preview", headers, payload: {} })).statusCode,
  ).toBe(400);
  expect(
    (await app.inject({ method: "POST", url: "/api/collection/import/apply", headers, payload: {} })).statusCode,
  ).toBe(503);
  expect(acquisitions).toBe(2);
});
