import { openDatabase } from "@mtg-tool/data";
import { expect, it } from "vitest";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import { createNamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { buildApp } from "./app.js";

process.env.SQLITE_USE_URI = "1";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "protects Build on a real split store: the list and tile picture move to a foil printing no deck used before",
  async ({ onTestFinished }) => {
    const fixture = await createNamedCollectionFixture({ comparisonPrintings: 1 });
    onTestFinished(() => fixture.dispose());
    const handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    const stores = await openProductionApplicationStores(handle);
    onTestFinished(() => stores.close());
    const app = await buildApp({ serveWeb: false, catalogReadStore: stores.reader, catalogWriteStore: stores.writer });
    onTestFinished(() => app.close());

    const lease = await stores.reader.acquire();
    let other: { printingId: string; oracleId: string };
    try {
      other = lease.connection.sqlite
        .prepare(
          "SELECT printing_id AS printingId, oracle_id AS oracleId FROM printings WHERE collector_number = 'ia83-0'",
        )
        .get() as typeof other;
    } finally {
      lease.release();
    }
    const { writeToken } = (await app.inject("/api/health")).json();
    const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
    const post = async (url: string, payload: object) => {
      const response = await app.inject({ method: "POST", url, headers, payload });
      expect(response.statusCode, `${url}: ${response.body}`).toBeLessThan(300);
      return response.json();
    };

    const csv = `scryfall_id,quantity,finish\n${other.printingId},1,foil\n`;
    const destination = { kind: "existing", collectionId: fixture.ids.idA };
    const reviewed = await post("/api/collection/named/import/preview", { csv, destination });
    await post("/api/collection/named/import/apply", {
      csv,
      destination: reviewed.destination,
      contentSha256: reviewed.preview.contentSha256,
      sourceContentSha256: reviewed.preview.sourceContentSha256,
      destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
      expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
      expectedCatalogReview: reviewed.expectedCatalogReview,
    });

    // The deck starts on the fixture's first printing, so its tile picture has to move too.
    const { catalogReview } = (await app.inject("/api/decks")).json();
    const { document } = await post("/api/decks", { title: "Split copies", expectedCatalogReview: catalogReview });
    const changed = structuredClone(document);
    changed.version.entries = [
      {
        entryId: "30000000-0000-4000-8000-000000000001",
        board: "mainboard",
        quantity: 1,
        name: "Fixture Dawn // Fixture Dusk",
        identity: { state: "known", oracleId: other.oracleId },
        printing: {
          state: "printing",
          printingId: fixture.printingId,
          finish: { state: "exact", value: "nonfoil" },
        },
      },
    ];
    const opened = (await app.inject(`/api/decks/${document.deckId}`)).json();
    const appended = await post(`/api/decks/${document.deckId}/versions`, {
      document: changed,
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: opened.catalogReview,
    });

    const request = {
      mode: "build",
      versionId: appended.document.version.versionId,
      options: {
        collectionIds: [fixture.ids.idA],
        boards: ["commander", "companion", "mainboard"],
        includeBasicLands: true,
        useSpecifiedVersions: false,
        lookInOtherDecks: false,
        allowProxies: false,
        languages: null,
      },
    };
    const plan = await post(`/api/decks/${document.deckId}/registered/preview`, request);
    const applied = await post(`/api/decks/${document.deckId}/registered/apply`, {
      ...request,
      fingerprint: plan.fingerprint,
      expectedCatalogReview: plan.catalogReview,
    });

    const after = (await app.inject(`/api/decks/${document.deckId}`)).json().document;
    expect(applied.registration.builtVersionId).toBe(after.version.versionId);
    expect(after.version.entries).toEqual([
      {
        ...changed.version.entries[0],
        printing: {
          state: "printing",
          printingId: other.printingId,
          finish: { state: "exact", value: "foil" },
        },
      },
    ]);
    const user = openDatabase(handle.userPath, { readonly: true });
    try {
      expect(
        user.sqlite
          .prepare("SELECT artwork_printing_id FROM deck_presentations WHERE deck_id = ?")
          .pluck()
          .get(document.deckId),
      ).toBe(other.printingId);
      expect(user.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      user.close();
    }
  },
  120_000,
);
