import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogUserWritePlan,
  type DatabaseConnection,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const at = "2026-11-05T12:00:00.000Z";
const collectionId = randomUUID();

let root: string;
let user: DatabaseConnection;
let catalog: DatabaseConnection;
let app: FastifyInstance;

async function start() {
  root = await mkdtemp(join(tmpdir(), "mtg-binder-presentation-route-"));
  const path = join(root, "store.sqlite");
  const setup = openDatabase(path);
  migrateDatabase(setup);
  setup.sqlite.pragma("recursive_triggers=ON");
  setup.sqlite.transaction(() => {
    setup.sqlite.exec(`
      CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(setup.sqlite);
    installRegisteredDeckSchema(setup.sqlite);
  })();
  setup.sqlite.transaction(() => {
    setup.sqlite
      .prepare(
        "INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES('collection-old','manual',?,?)",
      )
      .run(at, at);
    setup.sqlite
      .prepare(
        "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,'collection-old','Alpha','alpha',?,?)",
      )
      .run(collectionId, at, at);
    // Simulate a store created before issue #283: everything else is current.
    setup.sqlite.exec("DROP TABLE named_collection_presentations");
  })();
  setup.close();

  user = openDatabase(path);
  user.sqlite.pragma("foreign_keys=ON");
  user.sqlite.pragma("recursive_triggers=ON");
  catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  app = Fastify({ logger: false });
  registerNamedCollectionRoutes(app, {
    catalog,
    catalogForRequest: () => catalog,
    catalogReviewForRequest: () => ({
      version: 1,
      storeId: randomUUID(),
      generationId: randomUUID(),
      dependencySetId: "c".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "0",
      sourceSnapshotId: randomUUID(),
    }),
    applyCatalogUserWrite: async <T>(_request, _review, plan: CatalogUserWritePlan<T>) =>
      user.sqlite.transaction(() => plan.apply(user)).immediate() as T,
    now: () => new Date(at),
  });
  await app.ready();
}

beforeEach(start);

afterEach(async () => {
  await app.close();
  catalog.close();
  user.close();
  await rm(root, { recursive: true, force: true });
});

describe("pre-facet binder presentation store", () => {
  it("opens, reads with no presentation, and keeps name-only writes working", async () => {
    const overview = await app.inject({ method: "GET", url: "/api/collection/named/collections" });
    expect(overview.statusCode, overview.body).toBe(200);
    expect(overview.json()).toMatchObject({
      state: "available",
      collections: [{ collectionId, accentColor: null, coverImage: null }],
    });

    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/collection/named/collections/${collectionId}`,
      payload: { displayName: "Alpha renamed", expectedDisplayName: "Alpha" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({ displayName: "Alpha renamed", accentColor: null, coverImage: null });

    // The web fallback creates the plain binder and keeps the presentation locally.
    const created = await app.inject({
      method: "POST",
      url: "/api/collection/named/collections",
      payload: { displayName: "Plain binder" },
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ accentColor: null, coverImage: null });
  });

  it("refuses a colour or cover with the named upgrade error and writes nothing", async () => {
    const before = user.sqlite.prepare("SELECT * FROM named_collections ORDER BY id").all();
    for (const payload of [
      { accentColor: "#03A9F4" },
      { coverImage: "/api/images/22222222-2222-4222-8222-222222222222/-1/normal" },
    ]) {
      const response = await app.inject({
        method: "PATCH",
        url: `/api/collection/named/collections/${collectionId}`,
        payload: { displayName: "Alpha", expectedDisplayName: "Alpha", ...payload },
      });
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json()).toMatchObject({
        code: "binder-presentation-upgrade-required",
        error: expect.stringContaining("binder-presentation storage upgrade"),
      });
    }

    const created = await app.inject({
      method: "POST",
      url: "/api/collection/named/collections",
      payload: { displayName: "Painted binder", accentColor: "#03A9F4" },
    });
    expect(created.statusCode, created.body).toBe(503);
    expect(created.json()).toMatchObject({ code: "binder-presentation-upgrade-required" });
    expect(user.sqlite.prepare("SELECT * FROM named_collections ORDER BY id").all()).toEqual(before);
  });
});
