// Focused coverage proving the centralized loopback/write-token safety hooks in
// app.ts still guard reads and the protected write routes registered by the
// extracted route modules (catalog, decks, collection, media), with malformed
// Host/Origin/write-token/content-type cases rejected.
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./app.js";
import { createLocalAiSetting } from "./local-ai-setting.js";

let app: FastifyInstance | undefined;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function seedCatalog(databasePath: string): void {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '30000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z',
        '${"a".repeat(64)}', 'api-fixture-v1', 'active'
      );
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (
        '10000000-0000-4000-8000-000000000001', 'Fixture Card', 'normal', '[]', 1,
        '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (
        '10000000-0000-4000-8000-000000000001', 'primary', -1,
        'Fixture Card', 'fixture card', '30000000-0000-4000-8000-000000000001'
      );
    `);
  } finally {
    connection.close();
  }
}

async function buildSeededApp(withLocalAi = false) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-security-"));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, "catalog.sqlite");
  seedCatalog(databasePath);
  app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: databasePath,
    imageCacheDirectory: false,
    catalogWorkingDirectory: join(directory, "ingestion"),
    ...(withLocalAi ? { localAiSetting: createLocalAiSetting(join(directory, "local-ai.json")) } : {}),
    refreshRunner: async () => {
      throw new Error("Fixture network unavailable");
    },
  });
  const health = await app.inject({
    method: "GET",
    url: "/api/health",
    headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" },
  });
  return (health.json() as { writeToken: string }).writeToken;
}

const ORIGIN = "http://127.0.0.1:4311";

it("guards local AI settings and reads, and reports off and missing separately", async () => {
  const writeToken = await buildSeededApp(true);
  const url = "/api/chat/local-ai";
  const headers = { host: "127.0.0.1:4310", origin: ORIGIN, "x-mtg-tool-write-token": writeToken };
  const read = { text: "show Opt", open: null, decks: [], wishlists: [], binders: [] };
  const settings = { enabled: true, folder: "", model: null };
  const status = await app!.inject({ url, headers });
  expect(status.statusCode).toBe(200);
  expect(status.headers["cache-control"]).toBe("no-store");
  expect(status.json()).toMatchObject({ enabled: false, state: "stopped" });
  for (const target of [url, `${url}/read`]) {
    const payload = target === url ? settings : read;
    expect(
      (await app!.inject({ method: "POST", url: target, payload, headers: { host: headers.host, origin: ORIGIN } }))
        .statusCode,
    ).toBe(403);
    expect((await app!.inject({ method: "POST", url: target, payload: {}, headers })).statusCode).toBe(400);
  }
  const off = await app!.inject({ method: "POST", url: `${url}/read`, payload: read, headers });
  expect(off.statusCode).toBe(409);
  expect(off.json()).toMatchObject({ code: "LOCAL_AI_OFF" });
  expect(
    (await app!.inject({ method: "POST", url, payload: { ...settings, model: "../model.gguf" }, headers })).statusCode,
  ).toBe(400);
  const saved = await app!.inject({ method: "POST", url, payload: settings, headers });
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ ...settings, problem: "no-folder", state: "stopped" });
  const missing = await app!.inject({ method: "POST", url: `${url}/read`, payload: read, headers });
  expect(missing.statusCode).toBe(409);
  expect(missing.headers["cache-control"]).toBe("no-store");
  expect(missing.json()).toMatchObject({ code: "LOCAL_AI_MISSING" });
});

describe("centralized safety hooks across extracted route modules", () => {
  it("guards a read route with loopback host/origin checks and no-store", async () => {
    const writeToken = await buildSeededApp();
    const ok = await app!.inject({
      method: "GET",
      url: "/api/cards/search?q=Fixture",
      headers: { host: "127.0.0.1:4310", origin: ORIGIN },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");

    const badHost = await app!.inject({
      method: "GET",
      url: "/api/cards/search?q=Fixture",
      headers: { host: "example.com" },
    });
    expect(badHost.statusCode).toBe(403);

    const badOrigin = await app!.inject({
      method: "GET",
      url: "/api/cards/search?q=Fixture",
      headers: { host: "localhost:4310", origin: "https://example.com" },
    });
    expect(badOrigin.statusCode).toBe(403);

    expect(writeToken).toEqual(expect.any(String));
  });

  it("guards the catalog refresh write with token, origin, and JSON requirements", async () => {
    const writeToken = await buildSeededApp();
    const start = () =>
      app!.inject({
        method: "POST",
        url: "/api/catalog/refresh",
        headers: {
          host: "127.0.0.1:4310",
          origin: ORIGIN,
          "x-mtg-tool-write-token": writeToken,
          "content-type": "application/json",
        },
        payload: {},
      });

    expect((await start()).statusCode).toBe(202);

    const missingToken = await app!.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers: { host: "127.0.0.1:4310", origin: ORIGIN, "content-type": "application/json" },
      payload: {},
    });
    expect(missingToken.statusCode).toBe(403);

    const wrongToken = await app!.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers: {
        host: "127.0.0.1:4310",
        origin: ORIGIN,
        "x-mtg-tool-write-token": "not-the-token",
        "content-type": "application/json",
      },
      payload: {},
    });
    expect(wrongToken.statusCode).toBe(403);

    const wrongOrigin = await app!.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers: {
        host: "127.0.0.1:4310",
        origin: "https://example.com",
        "x-mtg-tool-write-token": writeToken,
        "content-type": "application/json",
      },
      payload: {},
    });
    expect(wrongOrigin.statusCode).toBe(403);

    const nonJson = await app!.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers: {
        host: "127.0.0.1:4310",
        origin: ORIGIN,
        "x-mtg-tool-write-token": writeToken,
        "content-type": "text/plain",
      },
      payload: "{}",
    });
    expect(nonJson.statusCode).toBe(415);
  });

  it("guards the decks module write routes with the same token boundary", async () => {
    const writeToken = await buildSeededApp();
    const preview = () =>
      app!.inject({
        method: "POST",
        url: "/api/decks/import/preview",
        headers: {
          host: "127.0.0.1:4310",
          origin: ORIGIN,
          "x-mtg-tool-write-token": writeToken,
          "content-type": "application/json",
        },
        payload: {},
      });
    // Handler-level validation: a missing text field is rejected by the route.
    expect((await preview()).statusCode).toBe(400);

    const missingToken = await app!.inject({
      method: "POST",
      url: "/api/decks/import/preview",
      headers: { host: "127.0.0.1:4310", origin: ORIGIN, "content-type": "application/json" },
      payload: { text: "1 Fixture Card" },
    });
    expect(missingToken.statusCode).toBe(403);

    const nonJson = await app!.inject({
      method: "POST",
      url: "/api/decks/import/preview",
      headers: {
        host: "127.0.0.1:4310",
        origin: ORIGIN,
        "x-mtg-tool-write-token": writeToken,
        "content-type": "text/plain",
      },
      payload: "text",
    });
    expect(nonJson.statusCode).toBe(415);
  });

  it("guards the collection module write routes with the same token boundary", async () => {
    const writeToken = await buildSeededApp();
    const missingToken = await app!.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers: { host: "127.0.0.1:4310", origin: ORIGIN, "content-type": "application/json" },
      payload: { csv: "Name,Quantity\nFixture Card,1" },
    });
    expect(missingToken.statusCode).toBe(403);

    const reached = await app!.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers: {
        host: "127.0.0.1:4310",
        origin: ORIGIN,
        "x-mtg-tool-write-token": writeToken,
        "content-type": "application/json",
      },
      payload: {},
    });
    // No CSV in the body: the handler (not the hook) rejects it.
    expect(reached.statusCode).toBe(400);
  });

  it("guards the media module write routes with the same token boundary", async () => {
    const writeToken = await buildSeededApp();
    const missingToken = await app!.inject({
      method: "POST",
      url: "/api/media/hydrate/collection",
      headers: { host: "127.0.0.1:4310", origin: ORIGIN, "content-type": "application/json" },
      payload: {},
    });
    expect(missingToken.statusCode).toBe(403);

    const reached = await app!.inject({
      method: "POST",
      url: "/api/media/hydrate/collection",
      headers: {
        host: "127.0.0.1:4310",
        origin: ORIGIN,
        "x-mtg-tool-write-token": writeToken,
        "content-type": "application/json",
      },
      payload: {},
    });
    // Image cache disabled: the handler (not the hook) responds.
    expect(reached.statusCode).toBe(503);
  });
});

describe("split-store route modes", () => {
  it("leases only tagged read routes and refuses untagged or unbacked write routes", async () => {
    let acquired = 0;
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-split-modes-"));
    temporaryDirectories.push(directory);
    app = await buildApp({
      serveWeb: false,
      imageCacheDirectory: false,
      commanderRulesProfileArtifact: false,
      backupDirectory: directory,
      catalogReadStore: {
        acquire: async () => {
          acquired += 1;
          throw new Error("Fixture reader unavailable");
        },
      } as never,
      catalogMaintenanceStore: { status: async () => ({ active: null, availability: "ready" }) } as never,
    });
    app.get("/api/untagged-fixture", async () => ({ ok: true }));
    const headers = { host: "127.0.0.1:4310", origin: ORIGIN };
    const health = await app.inject({ url: "/api/health", headers });
    expect(health.statusCode).toBe(200);
    const writeHeaders = { ...headers, "x-mtg-tool-write-token": health.json().writeToken };
    expect((await app.inject({ url: "/api/media/status", headers })).statusCode).toBe(200);
    expect(acquired).toBe(0);

    const unknown = await app.inject({ url: "/api/not-a-route", headers });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers["cache-control"]).toBe("no-store");
    const untagged = await app.inject({ url: "/api/untagged-fixture", headers });
    expect(untagged.statusCode).toBe(503);
    expect(untagged.json()).toEqual({ error: "This split-store operation is not available yet" });
    expect(untagged.headers["cache-control"]).toBe("no-store");
    const unbackedWrite = await app.inject({ method: "POST", url: "/api/decks", headers: writeHeaders, payload: {} });
    expect(unbackedWrite.statusCode).toBe(503);
    expect(unbackedWrite.json()).toEqual({ error: "This split-store operation is not available yet" });
    expect(unbackedWrite.headers["cache-control"]).toBe("no-store");
    expect(acquired).toBe(0);

    const read = await app.inject({ method: "HEAD", url: "/api/decks", headers });
    expect(read.statusCode).toBe(503);
    expect(acquired).toBe(1);
  });
});
