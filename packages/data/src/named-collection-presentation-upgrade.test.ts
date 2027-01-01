import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { catalogSchemaSha256 } from "./catalog-reference-control.js";
import { productionCompositionExtensionFor } from "./catalog-production-activation.js";
import { catalogTableDigest } from "./catalog-legacy-component.js";
import { upgradeBinderPresentationSchema } from "./named-collection-presentation-upgrade.js";
import {
  createEmptyNamedCollection,
  createNamedImportedCollection,
  getBinderPresentation,
  hasBinderPresentationFacet,
  renameNamedCollectionIdentity,
} from "./named-collection-schema.js";
import { createWishlistFixture } from "./wishlist-fixture.js";
import { validateCatalogReferenceControl } from "./catalog-reference-control.js";

const at = "2026-11-05T12:00:00.000Z";

/** A current named-collection store as it looked before this facet was added. */
function previousStore() {
  const fixture = createWishlistFixture();
  const collectionId = randomUUID();
  try {
    fixture.db
      .transaction(() =>
        createEmptyNamedCollection(fixture.db, {
          collectionId,
          sourceNamespace: `collection-${collectionId}`,
          snapshotId: randomUUID(),
          displayName: "Existing binder",
          createdAt: at,
        }),
      )
      .immediate();
    fixture.db.exec("DROP TABLE named_collection_presentations");
  } catch (error) {
    fixture.db.close();
    throw error;
  }
  const previous = { ...fixture.previous, schemaSha256: catalogSchemaSha256(fixture.db) };
  validateCatalogReferenceControl(fixture.db, previous, productionCompositionExtensionFor(fixture.db));
  return { ...fixture, previous, collectionId };
}

describe("binder presentation copy-only upgrade", () => {
  it("adds an empty table without changing any existing binder row, sequence or control", () => {
    const { db, previous, collectionId } = previousStore();
    try {
      const named = catalogTableDigest(db, "named_collections");
      expect(hasBinderPresentationFacet(db)).toBe(false);
      const result = upgradeBinderPresentationSchema(db, previous);
      expect(hasBinderPresentationFacet(db)).toBe(true);
      expect(result.controls.schemaSha256).not.toBe(previous.schemaSha256);
      expect(catalogTableDigest(db, "named_collections")).toEqual(named);
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: null, coverImage: null });
      expect(result.preservedRows.map((row) => row.table)).not.toContain("named_collection_presentations");
      validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
      expect(() => validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db))).toThrow(
        /schema changed/u,
      );
    } finally {
      db.close();
    }
  });

  it("refuses a repeat upgrade and a store whose DDL or pin differs", () => {
    const repeated = previousStore();
    try {
      const result = upgradeBinderPresentationSchema(repeated.db, repeated.previous);
      expect(() => upgradeBinderPresentationSchema(repeated.db, result.controls)).toThrow(/already installed/u);
    } finally {
      repeated.db.close();
    }
    const changed = previousStore();
    try {
      expect(() =>
        upgradeBinderPresentationSchema(changed.db, { ...changed.previous, schemaSha256: "f".repeat(64) }),
      ).toThrow(/schema changed/u);
      changed.db.exec("CREATE INDEX stray_binder_index ON named_collections(name_key)");
      expect(() => upgradeBinderPresentationSchema(changed.db, changed.previous)).toThrow(/schema changed/u);
      expect(hasBinderPresentationFacet(changed.db)).toBe(false);
    } finally {
      changed.db.close();
    }
  });

  it("rolls a faulted or cancelled upgrade back completely and retries cleanly", () => {
    const fixture = previousStore();
    try {
      const named = catalogTableDigest(fixture.db, "named_collections");
      expect(() =>
        upgradeBinderPresentationSchema(fixture.db, fixture.previous, {
          fault: () => {
            throw new Error("injected DDL fault");
          },
        }),
      ).toThrow(/injected DDL fault/u);
      expect(hasBinderPresentationFacet(fixture.db)).toBe(false);
      expect(catalogTableDigest(fixture.db, "named_collections")).toEqual(named);
      validateCatalogReferenceControl(fixture.db, fixture.previous, productionCompositionExtensionFor(fixture.db));

      const controller = new AbortController();
      controller.abort();
      expect(() =>
        upgradeBinderPresentationSchema(fixture.db, fixture.previous, { signal: controller.signal }),
      ).toThrow();
      expect(hasBinderPresentationFacet(fixture.db)).toBe(false);

      expect(upgradeBinderPresentationSchema(fixture.db, fixture.previous).controls.schemaSha256).not.toBe(
        fixture.previous.schemaSha256,
      );
    } finally {
      fixture.db.close();
    }
  });

  it("saves and clears a colour on an upgraded imported and manual binder", () => {
    const fixture = createWishlistFixture();
    const manualId = randomUUID();
    const importedId = randomUUID();
    try {
      fixture.db
        .transaction(() => {
          createEmptyNamedCollection(fixture.db, {
            collectionId: manualId,
            sourceNamespace: `collection-${manualId}`,
            snapshotId: randomUUID(),
            displayName: "Manual binder",
            createdAt: at,
          });
          createNamedImportedCollection(fixture.db, {
            id: importedId,
            sourceNamespace: `collection-${importedId}`,
            displayName: "Every Card",
            nameKey: "every card",
            createdAt: at,
            updatedAt: at,
          });
        })
        .immediate();
      fixture.db.exec("DROP TABLE named_collection_presentations");
      const previous = { ...fixture.previous, schemaSha256: catalogSchemaSha256(fixture.db) };
      upgradeBinderPresentationSchema(fixture.db, previous);
      const rename = (id: string, displayName: string, accentColor: string | null) =>
        fixture.db
          .transaction(() =>
            renameNamedCollectionIdentity(fixture.db, {
              id,
              displayName,
              expectedDisplayName: displayName,
              updatedAt: new Date().toISOString(),
              presentation: { accentColor },
            }),
          )
          .immediate();
      for (const [id, displayName] of [
        [manualId, "Manual binder"],
        [importedId, "Every Card"],
      ] as const) {
        rename(id, displayName, "#F44336");
        expect(getBinderPresentation(fixture.db, id)).toEqual({ accentColor: "#F44336", coverImage: null });
        rename(id, displayName, null);
        expect(getBinderPresentation(fixture.db, id)).toEqual({ accentColor: null, coverImage: null });
      }
    } finally {
      fixture.db.close();
    }
  });

  it("refuses a newer/unknown schema shape instead of accepting its own guess", () => {
    const { db, previous } = previousStore();
    const result = upgradeBinderPresentationSchema(db, previous);
    try {
      db.exec("DROP TRIGGER production_reference_v1_named_collection_presentations_insert_gate");
      expect(() => validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db))).toThrow(
        /schema changed/u,
      );
    } finally {
      db.close();
    }
  });
});
