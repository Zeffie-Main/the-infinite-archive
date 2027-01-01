import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import { cardRandomResponseSchema } from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

const host = "127.0.0.1:4310";
const snapshotId = "30000000-0000-4000-8000-000000000001";
const oracleId = "10000000-0000-4000-8000-000000000001";
const firstPrintingId = "20000000-0000-4000-8000-000000000001";
const secondPrintingId = "20000000-0000-4000-8000-000000000002";
const unknownPrintingId = "20000000-0000-4000-8000-0000000000ff";
const fixtureRoots: string[] = [];
let app: FastifyInstance;

async function seedCatalog() {
  const root = await mkdtemp(join(tmpdir(), "mtg-cards-route-"));
  fixtureRoots.push(root);
  const databasePath = join(root, "catalog.sqlite");
  const catalog = openDatabase(databasePath);
  try {
    migrateDatabase(catalog);
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${snapshotId}', 'scryfall', 'all_cards', '2026-09-12T12:00:00.000Z', 'known',
        NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', 'Fixture Card', 'normal', '[]', 1, '${snapshotId}');
    `);
    const printing = catalog.sqlite.prepare(`
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
      VALUES (?, '${oracleId}', 'known', 'Fixture Card', 'tst', 'Test Fixture Set', ?, 'en',
        '2026-01-01', 'known', '["paper"]', 1, '${snapshotId}')
    `);
    printing.run(firstPrintingId, "001");
    printing.run(secondPrintingId, "002");
    const finish = catalog.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')");
    finish.run(firstPrintingId);
    finish.run(secondPrintingId);
    const image = catalog.sqlite.prepare(`
      INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
        normal_uri, normal_uri_state, source_snapshot_id)
      VALUES (?, -1, 'highres_scan', ?, 'known', ?, 'known', '${snapshotId}')
    `);
    image.run(
      firstPrintingId,
      "https://cards.scryfall.io/small/fixture-1.jpg",
      "https://cards.scryfall.io/normal/fixture-1.jpg",
    );
    image.run(
      secondPrintingId,
      "https://cards.scryfall.io/small/fixture-2.jpg",
      "https://cards.scryfall.io/normal/fixture-2.jpg",
    );
  } finally {
    catalog.close();
  }
  return databasePath;
}

beforeEach(async () => {
  const databasePath = await seedCatalog();
  app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
});

afterEach(async () => {
  await app.close();
  await Promise.all(fixtureRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("batched card printings (#1327)", () => {
  it("returns one resolved payload per requested printing in request order", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/cards/printings?printingIds=${secondPrintingId},${firstPrintingId}&currency=USD`,
      headers: { host },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as {
      printings: Array<{ printingId: string; result: { state: string; variants: Array<{ printingId: string }> } }>;
    };
    expect(body.printings.map((item) => item.printingId)).toEqual([secondPrintingId, firstPrintingId]);
    for (const item of body.printings) {
      expect(item.result.state).toBe("resolved");
      expect(item.result.variants.every((variant) => variant.printingId === item.printingId)).toBe(true);
    }
  });

  it("reports an unknown printing per item without failing the batch", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/cards/printings?printingIds=${firstPrintingId},${unknownPrintingId}&currency=USD`,
      headers: { host },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as {
      printings: Array<{
        printingId: string;
        result: { state: string; resolution?: { state: string; reason: string } };
      }>;
    };
    expect(body.printings.map((item) => item.printingId)).toEqual([firstPrintingId, unknownPrintingId]);
    expect(body.printings[0]?.result.state).toBe("resolved");
    expect(body.printings[1]?.result).toMatchObject({
      state: "unresolved",
      resolution: { reason: "printing-id-not-found" },
    });
  });

  it("rejects more than 100 printings, a malformed ID, and an empty batch", async () => {
    const ids = Array.from(
      { length: 101 },
      (_, index) => `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    );
    const tooMany = await app.inject({
      method: "GET",
      url: `/api/cards/printings?printingIds=${ids.join(",")}`,
      headers: { host },
    });
    expect(tooMany.statusCode).toBe(400);

    const malformed = await app.inject({
      method: "GET",
      url: `/api/cards/printings?printingIds=${firstPrintingId},not-a-uuid`,
      headers: { host },
    });
    expect(malformed.statusCode).toBe(400);

    const empty = await app.inject({
      method: "GET",
      url: "/api/cards/printings?printingIds=",
      headers: { host },
    });
    expect(empty.statusCode).toBe(400);
  });
});

describe("random card route", () => {
  it("returns a card the normal search finds and hides digital-only, front and token cards", async () => {
    const databasePath = join(fixtureRoots[0]!, "catalog.sqlite");
    const catalog = openDatabase(databasePath);
    try {
      catalog.sqlite.exec(`
        INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
        VALUES ('${oracleId}', 'primary', -1, 'Fixture Card', 'fixture card', '${snapshotId}');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('10000000-0000-4000-8000-000000000002', 'Digital Only', 'normal', '[]', 1, '${snapshotId}');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
        VALUES ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', 'known',
          'Digital Only', 'arena', 'Arena Set', '003', 'en', '2026-01-01', 'known', '["arena"]', 1, '${snapshotId}');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('10000000-0000-4000-8000-000000000003', 'Front Card', 'normal', '[]', 1, '${snapshotId}');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
        VALUES ('20000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000003', 'known',
          'Front Card', 'tst', 'Jumpstart Front Cards', '004', 'en', '2026-01-01', 'known', '["paper"]', 1, '${snapshotId}');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
        VALUES ('20000000-0000-4000-8000-000000000005', NULL, 'unknown', 'not-in-source', 'Fixture Token', 'tst',
          'Test Fixture Set', '005', 'en', '2026-01-01', 'known', '["paper"]', 1, '${snapshotId}');
        INSERT INTO printing_name_aliases (printing_id, alias_kind, face_index, name, normalized_name, language,
          source_snapshot_id)
        VALUES ('20000000-0000-4000-8000-000000000005', 'printed', -1, 'Fixture Token', 'fixture token', 'en',
          '${snapshotId}');
      `);
    } finally {
      catalog.close();
    }
    const search = await app.inject({ method: "GET", url: "/api/cards/search?q=Fixture%20Card", headers: { host } });
    expect(search.statusCode, search.body).toBe(200);
    const searched = search.json() as { matches: Array<{ oracleId: string }> };
    expect(searched.matches.map((match) => match.oracleId)).toEqual([oracleId]);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await app.inject({ method: "GET", url: "/api/cards/random", headers: { host } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const parsed = cardRandomResponseSchema.parse(response.json());
      expect(parsed.match.oracleId).toBe(oracleId);
      expect(parsed.match).toEqual(searched.matches[0]);
    }
    const written = openDatabase(databasePath);
    try {
      written.sqlite.exec(`
        DELETE FROM oracle_name_aliases WHERE oracle_id = '${oracleId}';
        DELETE FROM printing_finishes WHERE printing_id IN
          ('${firstPrintingId}', '${secondPrintingId}');
        DELETE FROM printing_images WHERE printing_id IN
          ('${firstPrintingId}', '${secondPrintingId}');
        DELETE FROM printings WHERE oracle_id = '${oracleId}';
        DELETE FROM oracle_cards WHERE oracle_id = '${oracleId}';
      `);
    } finally {
      written.close();
    }
    const hiddenOnly = await app.inject({ method: "GET", url: "/api/cards/random", headers: { host } });
    expect(hiddenOnly.statusCode, hiddenOnly.body).toBe(404);
    expect(hiddenOnly.json()).toEqual({ error: "No cards yet" });
  });

  it("answers 404 when the store has no cards", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-cards-empty-"));
    try {
      const databasePath = join(root, "catalog.sqlite");
      const catalog = openDatabase(databasePath);
      migrateDatabase(catalog);
      catalog.close();
      const emptyApp = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
      try {
        const response = await emptyApp.inject({ method: "GET", url: "/api/cards/random", headers: { host } });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "No cards yet" });
      } finally {
        await emptyApp.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
