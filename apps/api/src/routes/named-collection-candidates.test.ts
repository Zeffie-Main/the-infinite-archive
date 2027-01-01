// Focused route proof for the Commander candidate cache (#357): the key follows
// the active catalog snapshot and binder retirement/delete, so a re-read never
// serves stale names, art or lots. Authored store only; no live or private data.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CatalogUserWritePlan, DatabaseConnection } from "@mtg-tool/data";
import { installRegisteredDeckSchema, migrateDatabase, openDatabase } from "@mtg-tool/data";
import type { CollectionCandidatesResponse } from "@mtg-tool/shared";
import { installNamedCollectionRetirementSchema } from "../../../../packages/data/src/named-collection-schema.js";
import { registerCollectionRoutes } from "./collection.js";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const ts = "2026-11-04T12:00:00.000Z";
const ids = {
  alpha: "10000000-0000-4000-8000-0000000000a1",
  bravo: "10000000-0000-4000-8000-0000000000b1",
  sourceAlpha: "collection-aaaa",
  sourceBravo: "collection-bbbb",
  headAlpha: "20000000-0000-4000-8000-0000000000a1",
  headBravo: "20000000-0000-4000-8000-0000000000b1",
  catalogA: "30000000-0000-4000-8000-0000000000a1",
  catalogB: "30000000-0000-4000-8000-0000000000b1",
  oracleA: "40000000-0000-4000-8000-0000000000a1",
  oracleB: "40000000-0000-4000-8000-0000000000b1",
  printingA: "50000000-0000-4000-8000-0000000000a1",
  printingB: "50000000-0000-4000-8000-0000000000b1",
  printingC: "50000000-0000-4000-8000-0000000000c1",
  lotAlpha: "60000000-0000-4000-8000-0000000000a1",
  lotBravo: "60000000-0000-4000-8000-0000000000b1",
  lotShared: "60000000-0000-4000-8000-0000000000c1",
} as const;

interface Fixture {
  root: string;
  user: DatabaseConnection;
  catalog: DatabaseConnection;
  app: FastifyInstance;
}

let fixture: Fixture;

function seedCatalog(db: DatabaseConnection["sqlite"]): void {
  db.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      '${ids.catalogA}', 'scryfall', 'all_cards', '2026-11-04T12:00:00.000Z', 'known',
      NULL, '2026-11-04T12:01:00.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
    VALUES
      ('${ids.oracleA}', 'Fixture Card', 'normal', '[]', 1, '${ids.catalogA}'),
      ('${ids.oracleB}', 'Bravo Card', 'normal', '[]', 1, '${ids.catalogA}');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at, released_at_state, released_at_reason, rarity,
      rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
    ) VALUES
      ('${ids.printingA}', '${ids.oracleA}', 'known', NULL, 'Fixture Card', 'tst', 'Test Set',
       '1', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, '${ids.catalogA}'),
      ('${ids.printingB}', '${ids.oracleB}', 'known', NULL, 'Bravo Card', 'tst', 'Test Set',
       '2', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, '${ids.catalogA}');
    INSERT INTO printing_finishes (printing_id, finish)
    VALUES ('${ids.printingA}', 'nonfoil'), ('${ids.printingB}', 'nonfoil');
    INSERT INTO printing_images (
      printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
      normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
    ) VALUES
      ('${ids.printingA}', -1, 'highres_scan', 'https://cards.scryfall.io/small/a.jpg', 'known', NULL,
       'https://cards.scryfall.io/normal/a.jpg', 'known', NULL, '${ids.catalogA}'),
      ('${ids.printingB}', -1, 'highres_scan', 'https://cards.scryfall.io/small/b.jpg', 'known', NULL,
       'https://cards.scryfall.io/normal/b.jpg', 'known', NULL, '${ids.catalogA}');

    INSERT INTO collection_sources VALUES
      ('${ids.sourceAlpha}', 'import', '${ts}', '${ts}'),
      ('${ids.sourceBravo}', 'import', '${ts}', '${ts}');
    INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
    VALUES
      ('batch-a', '${ids.sourceAlpha}', '${"c".repeat(64)}', 'fixture-v1', 'applied', '${ts}', '${ts}'),
      ('batch-b', '${ids.sourceBravo}', '${"d".repeat(64)}', 'fixture-v1', 'applied', '${ts}', '${ts}');
    INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
    VALUES ('batch-a', 1, '{}', 'matched', '{}'), ('batch-b', 1, '{}', 'matched', '{}');
    INSERT INTO collection_snapshots VALUES
      ('${ids.headAlpha}', '${ids.sourceAlpha}', NULL, 'batch-a', 'import-replace', '${ts}'),
      ('${ids.headBravo}', '${ids.sourceBravo}', NULL, 'batch-b', 'import-replace', '${ts}');
    INSERT INTO collection_source_heads VALUES
      ('${ids.sourceAlpha}', '${ids.headAlpha}'),
      ('${ids.sourceBravo}', '${ids.headBravo}');
    INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
      purchase_price_currency, acquired_at, created_at) VALUES
      ('${ids.lotAlpha}', '${ids.oracleA}', '${ids.printingA}', 'nonfoil', 'near_mint', 'en', 2,
       'import', '${ids.sourceAlpha}', 'batch-a', 1, NULL, NULL, NULL, '${ts}'),
      ('${ids.lotBravo}', '${ids.oracleB}', '${ids.printingB}', 'nonfoil', 'near_mint', 'en', 3,
       'import', '${ids.sourceBravo}', 'batch-b', 1, NULL, NULL, NULL, '${ts}');
    INSERT INTO collection_snapshot_lots VALUES
      ('${ids.headAlpha}', '${ids.lotAlpha}'),
      ('${ids.headBravo}', '${ids.lotBravo}');
    INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at)
    VALUES
      ('${ids.alpha}', '${ids.sourceAlpha}', 'Alpha', 'alpha', '${ts}', '${ts}'),
      ('${ids.bravo}', '${ids.sourceBravo}', 'Bravo', 'bravo', '${ts}', '${ts}');
  `);
}

async function createFixture(options: { registeredDecks?: boolean; sharedPrinting?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "mtg-candidates-cache-"));
  const path = join(root, "store.sqlite");
  const setup = openDatabase(path);
  migrateDatabase(setup);
  setup.sqlite.pragma("foreign_keys=ON");
  setup.sqlite.pragma("recursive_triggers=ON");
  setup.sqlite
    .transaction(() => {
      setup.sqlite.exec(`
      CREATE TABLE catalog_reference_control(
        id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
      );
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
      installNamedCollectionRetirementSchema(setup.sqlite);
      if (options.registeredDecks) installRegisteredDeckSchema(setup.sqlite);
    })
    .immediate();
  seedCatalog(setup.sqlite);
  if (options.sharedPrinting)
    setup.sqlite.exec(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason, rarity,
        rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (
        '${ids.printingC}', '${ids.oracleA}', 'known', NULL, 'Fixture Card', 'tst', 'Test Set',
        '3', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, '${ids.catalogA}'
      );
      INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ids.printingC}', 'nonfoil');
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
        purchase_price_currency, acquired_at, created_at) VALUES
        ('${ids.lotShared}', '${ids.oracleA}', '${ids.printingC}', 'nonfoil', 'near_mint', 'en', 3,
         'import', '${ids.sourceBravo}', 'batch-b', 1, NULL, NULL, NULL, '${ts}');
      INSERT INTO collection_snapshot_lots VALUES ('${ids.headBravo}', '${ids.lotShared}');
    `);
  setup.close();

  const user = openDatabase(path);
  user.sqlite.pragma("foreign_keys=ON");
  user.sqlite.pragma("recursive_triggers=ON");
  const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  // Prepared lifecycle writes require the verified readonly lease marker. This
  // fixture installs no active-source temp views, so reads keep the base tables.
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  const app = Fastify({ logger: false });
  const applyCatalogUserWrite = async <T>(
    _request: unknown,
    _review: unknown,
    plan: CatalogUserWritePlan<T>,
  ): Promise<T> => user.sqlite.transaction(() => plan.apply(user)).immediate() as T;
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
      sourceSnapshotId: ids.catalogA,
    }),
    applyCatalogUserWrite,
    now: () => new Date(ts),
  });
  await app.ready();
  return { root, user, catalog, app };
}

async function closeFixture(fx: Fixture): Promise<void> {
  await fx.app.close();
  fx.user.close();
  fx.catalog.close();
  await rm(fx.root, { recursive: true, force: true });
}

beforeEach(async () => {
  fixture = await createFixture();
});

afterEach(async () => {
  await closeFixture(fixture);
});

function candidates(fx: Fixture): Promise<CollectionCandidatesResponse> {
  return fx.app
    .inject({ url: "/api/collection/named/candidates" })
    .then((response) => response.json() as CollectionCandidatesResponse);
}

const cardNames = (response: CollectionCandidatesResponse) =>
  response.candidates.map((candidate) => candidate.cardName);

it("rebuilds the cached candidates when the active catalog snapshot changes", async () => {
  const before = await candidates(fixture);
  expect(cardNames(before)).toEqual(["Bravo Card", "Fixture Card"]);
  expect(before.candidates.find((candidate) => candidate.oracleId === ids.oracleA)).toMatchObject({
    printingId: ids.printingA,
    imageFace: -1,
  });

  // A catalog refresh lands a new active snapshot and new names/art. No
  // collection row changes, so only the catalog part of the key can see it.
  fixture.user.sqlite.exec(`
    UPDATE source_snapshots SET status = 'superseded' WHERE id = '${ids.catalogA}';
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      '${ids.catalogB}', 'scryfall', 'all_cards', '2026-11-04T12:05:00.000Z', 'known',
      NULL, '2026-11-04T12:06:00.000Z', '${"b".repeat(64)}', 'fixture-v2', 'active'
    );
    UPDATE oracle_cards SET name = 'Refreshed Card' WHERE oracle_id = '${ids.oracleA}';
    UPDATE printings SET name = 'Refreshed Card' WHERE printing_id = '${ids.printingA}';
    UPDATE printing_images SET face_index = 0 WHERE printing_id = '${ids.printingA}';
  `);

  const after = await candidates(fixture);
  expect(after.candidates.find((candidate) => candidate.oracleId === ids.oracleA)).toMatchObject({
    cardName: "Refreshed Card",
    printingId: ids.printingA,
    imageFace: 0,
  });
  expect(after.truncated).toBe(false);
});

it("rebuilds the cached candidates after a binder retires", async () => {
  expect(cardNames(await candidates(fixture))).toEqual(["Bravo Card", "Fixture Card"]);

  const retired = await fixture.app.inject({
    method: "POST",
    url: `/api/collection/named/collections/${ids.alpha}/retire`,
    payload: { expectedDisplayName: "Alpha", expectedActiveSnapshotId: ids.headAlpha, expectedRelocatedCopies: 0 },
  });
  expect(retired.statusCode, retired.body).toBe(200);
  expect(cardNames(await candidates(fixture))).toEqual(["Bravo Card"]);
});

it("leaves a retired binder's copies out of the owned printing counts", async () => {
  const fx = await createFixture({ sharedPrinting: true });
  const app = Fastify({ logger: false });
  registerCollectionRoutes(app, { catalog: fx.catalog, now: () => new Date(ts) });
  const counts = async () =>
    (await app.inject({ url: `/api/collection/printing-counts?oracleId=${ids.oracleA}` })).json().counts;
  const bravo = {
    printingId: ids.printingC,
    finish: "nonfoil",
    quantity: 3,
    holders: [{ kind: "binder", collectionId: ids.bravo, displayName: "Bravo", quantity: 3 }],
  };
  try {
    expect(await counts()).toEqual([
      {
        printingId: ids.printingA,
        finish: "nonfoil",
        quantity: 2,
        holders: [{ kind: "binder", collectionId: ids.alpha, displayName: "Alpha", quantity: 2 }],
      },
      bravo,
    ]);
    const retired = await fx.app.inject({
      method: "POST",
      url: `/api/collection/named/collections/${ids.alpha}/retire`,
      payload: { expectedDisplayName: "Alpha", expectedActiveSnapshotId: ids.headAlpha, expectedRelocatedCopies: 0 },
    });
    expect(retired.statusCode, retired.body).toBe(200);
    expect(await counts()).toEqual([bravo]);
  } finally {
    await app.close();
    await closeFixture(fx);
  }
});

it("rebuilds the cache after a rename and keeps the immutable binder order", async () => {
  const fx = await createFixture({ sharedPrinting: true });
  try {
    expect((await candidates(fx)).candidates.find((candidate) => candidate.oracleId === ids.oracleA)).toMatchObject({
      printingId: ids.printingA,
      finish: "nonfoil",
      quantity: 5,
    });

    const renamed = await fx.app.inject({
      method: "PATCH",
      url: `/api/collection/named/collections/${ids.alpha}`,
      payload: { displayName: "Zulu", expectedDisplayName: "Alpha" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    // The rename advances the catalog reference epoch, so this in-place lot
    // change must be visible on the next read instead of the cached quantity.
    fx.user.sqlite.prepare("UPDATE inventory_lots SET quantity = 7 WHERE id = ?").run(ids.lotAlpha);
    expect((await candidates(fx)).candidates.find((candidate) => candidate.oracleId === ids.oracleA)).toMatchObject({
      printingId: ids.printingA,
      finish: "nonfoil",
      quantity: 10,
    });
  } finally {
    await closeFixture(fx);
  }
});

it("rebuilds the cached candidates after a binder is deleted", async () => {
  const fx = await createFixture({ registeredDecks: true });
  try {
    expect(cardNames(await candidates(fx))).toEqual(["Bravo Card", "Fixture Card"]);

    const deleted = await fx.app.inject({
      method: "POST",
      url: `/api/collection/named/collections/${ids.alpha}/delete`,
      payload: { expectedDisplayName: "Alpha", expectedActiveSnapshotId: ids.headAlpha, expectedRelocatedCopies: 0 },
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await candidates(fx)).toEqual({
      candidates: [expect.objectContaining({ oracleId: ids.oracleB, cardName: "Bravo Card", quantity: 3 })],
      truncated: false,
    });
  } finally {
    await closeFixture(fx);
  }
});
