import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeCatalogName, searchCatalog } from "./catalog-search.js";
import { exportCurrentCollectionCsv } from "./collection-export.js";
import { applyManualHoldingChange, getCollectionReviewPage } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";

const sourceId = "90000000-0000-4000-8000-000000000001";
const banyanOracleId = "90000000-0000-4000-8000-000000000002";
const banyanPrintingId = "90000000-0000-4000-8000-000000000003";
const crabOracleId = "90000000-0000-4000-8000-000000000004";
const crabPrintingId = "90000000-0000-4000-8000-000000000005";
const azureOracleId = "90000000-0000-4000-8000-000000000006";
const azurePrintingId = "90000000-0000-4000-8000-000000000007";
let connection: DatabaseConnection;

beforeEach(() => {
  connection = openDatabase(":memory:");
  migrateDatabase(connection);
  connection.sqlite
    .prepare(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason,
      retrieved_at, content_sha256, source_schema, status
    ) VALUES (?, 'scryfall', 'all_cards', '2026-12-01T00:00:00.000Z', 'known', NULL,
      '2026-12-01T00:00:00.000Z', ?, 'scryfall-card-object-v7', 'active')
  `)
    .run(sourceId, "a".repeat(64));
  const oracle = connection.sqlite.prepare(`
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
    VALUES (?, ?, 'normal', '[]', 1, ?)
  `);
  oracle.run(banyanOracleId, "The Great Henge", sourceId);
  oracle.run(crabOracleId, "The Crab Fixture", sourceId);
  oracle.run(azureOracleId, "The Azure Fixture", sourceId);
  const printing = connection.sqlite.prepare(`
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, flavor_name, set_code,
      set_name, collector_number, language, released_at, released_at_state, released_at_reason,
      rarity, rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
    ) VALUES (?, ?, 'known', NULL, ?, ?, 'tle', 'Fixture Set', ?, 'en', '2026-12-01', 'known', NULL,
      'rare', 'known', NULL, '["paper"]', 1, ?)
  `);
  printing.run(banyanPrintingId, banyanOracleId, "The Great Henge", "The Banyan Tree", "41", sourceId);
  printing.run(crabPrintingId, crabOracleId, "The Crab Fixture", null, "42", sourceId);
  printing.run(azurePrintingId, azureOracleId, "The Azure Fixture", null, "43", sourceId);
  const alias = connection.sqlite.prepare(`
    INSERT INTO printing_name_aliases (printing_id, alias_kind, face_index, name, normalized_name, language, source_snapshot_id)
    VALUES (?, ?, -1, ?, ?, 'en', ?)
  `);
  alias.run(banyanPrintingId, "printed", "The Great Henge", normalizeCatalogName("The Great Henge"), sourceId);
  alias.run(banyanPrintingId, "flavor", "The Banyan Tree", normalizeCatalogName("The Banyan Tree"), sourceId);
  alias.run(crabPrintingId, "printed", "The Crab Fixture", normalizeCatalogName("The Crab Fixture"), sourceId);
  alias.run(azurePrintingId, "printed", "The Azure Fixture", normalizeCatalogName("The Azure Fixture"), sourceId);
  const finish = connection.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')");
  for (const printingId of [banyanPrintingId, crabPrintingId, azurePrintingId]) finish.run(printingId);
});

afterEach(() => {
  connection.close();
});

describe("flavor-named printings (#760)", () => {
  it("finds the printing by either the flavor name or the Oracle name", () => {
    // Cards search and the deck Add a card search share this catalog lookup.
    const byFlavor = searchCatalog(connection, "banyan");
    expect(byFlavor[0]).toMatchObject({
      oracleId: banyanOracleId,
      canonicalName: "The Great Henge",
      matchedName: "The Banyan Tree",
      matchKind: "printed",
    });
    const byOracle = searchCatalog(connection, "great henge");
    expect(byOracle[0]).toMatchObject({
      oracleId: banyanOracleId,
      canonicalName: "The Great Henge",
      matchedName: "The Great Henge",
    });
  });

  it("finds the flavor name in binder search and shows both names", () => {
    applyManualHoldingChange(connection, {
      sourceNamespace: "flavor-binder",
      expectedActiveSnapshotId: null,
      change: { type: "add", holding: { printingId: banyanPrintingId, quantity: 1 } },
    });

    const page = getCollectionReviewPage(connection, "flavor-binder", { query: "banyan", queryMode: "card" });
    expect(page).toMatchObject({
      matchingLots: 1,
      matchingQuantity: 1,
      items: [
        expect.objectContaining({
          cardName: "The Great Henge",
          displayName: "The Banyan Tree",
          printingId: banyanPrintingId,
        }),
      ],
    });
    expect(getCollectionReviewPage(connection, "flavor-binder", { query: "great henge" }).matchingLots).toBe(1);
  });

  it("sorts a binder by the shown flavor name, placing it under The Banyan Tree", () => {
    for (const printingId of [banyanPrintingId, crabPrintingId, azurePrintingId]) {
      applyManualHoldingChange(connection, {
        sourceNamespace: "flavor-binder",
        expectedActiveSnapshotId: getCollectionReviewPage(connection, "flavor-binder").activeSnapshotId,
        change: { type: "add", holding: { printingId, quantity: 1 } },
      });
    }

    expect(
      getCollectionReviewPage(connection, "flavor-binder", { sort: "name", direction: "asc" }).items.map(
        (item) => item.displayName ?? item.cardName,
      ),
    ).toEqual(["The Azure Fixture", "The Banyan Tree", "The Crab Fixture"]);
  });

  it("keeps a catalog without flavor names exactly as before", () => {
    applyManualHoldingChange(connection, {
      sourceNamespace: "plain-binder",
      expectedActiveSnapshotId: null,
      change: { type: "add", holding: { printingId: crabPrintingId, quantity: 1 } },
    });

    expect(
      connection.sqlite.prepare("SELECT flavor_name FROM printings WHERE printing_id = ?").get(crabPrintingId),
    ).toEqual({ flavor_name: null });
    expect(getCollectionReviewPage(connection, "plain-binder").items[0]).toMatchObject({
      cardName: "The Crab Fixture",
    });
    expect(getCollectionReviewPage(connection, "plain-binder").items[0]?.displayName).toBeUndefined();
    expect(searchCatalog(connection, "crab fixture")[0]?.matchedName).toBe("The Crab Fixture");
  });

  it("keeps CSV and text export on the Oracle name", () => {
    applyManualHoldingChange(connection, {
      sourceNamespace: "flavor-binder",
      expectedActiveSnapshotId: null,
      change: { type: "add", holding: { printingId: banyanPrintingId, quantity: 1 } },
    });

    const csv = exportCurrentCollectionCsv(connection, "flavor-binder");
    expect(csv.content).toContain("The Great Henge");
    expect(csv.content).not.toContain("The Banyan Tree");
  });
});
