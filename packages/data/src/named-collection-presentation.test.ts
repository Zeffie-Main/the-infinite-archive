import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createEmptyNamedCollection,
  getBinderPresentation,
  installBinderPresentationSchema,
  listBinderPresentations,
  renameNamedCollectionIdentity,
} from "./named-collection-schema.js";
import { createWishlistFixture, wishlistFixtureIds } from "./wishlist-fixture.js";

const at = "2026-11-05T12:00:00.000Z";
const cover = `/api/images/${wishlistFixtureIds.printingA}/-1/normal`;

function created(input: { accentColor?: unknown; coverImage?: unknown } = {}) {
  const fixture = createWishlistFixture();
  const collectionId = randomUUID();
  fixture.db
    .transaction(() =>
      createEmptyNamedCollection(fixture.db, {
        collectionId,
        sourceNamespace: `collection-${collectionId}`,
        snapshotId: randomUUID(),
        displayName: "Painted binder",
        createdAt: at,
        ...input,
      }),
    )
    .immediate();
  return { ...fixture, collectionId };
}

describe("binder accent and cover", () => {
  it("stores a palette colour and a local image reference with the binder", () => {
    const { db, collectionId } = created({ accentColor: "#03A9F4", coverImage: cover });
    try {
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: "#03A9F4", coverImage: cover });
      expect(listBinderPresentations(db).get(collectionId)).toEqual({
        accentColor: "#03A9F4",
        coverImage: cover,
      });
    } finally {
      db.close();
    }
  });

  it("keeps no row for a binder with no chosen presentation", () => {
    const { db, collectionId } = created();
    try {
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: null, coverImage: null });
      expect(listBinderPresentations(db).size).toBe(0);
    } finally {
      db.close();
    }
  });

  it("updates or clears one field without touching the binder name, source or heads", () => {
    const { db, collectionId } = created({ accentColor: "#03A9F4", coverImage: cover });
    try {
      const labels = db.prepare("SELECT display_name,name_key FROM named_collections WHERE id=?").get(collectionId);
      const heads = db.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all();
      const sources = db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
      const report = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: collectionId,
            displayName: "Painted binder",
            expectedDisplayName: "Painted binder",
            presentation: { coverImage: null },
            updatedAt: at,
          }),
        )
        .immediate();
      expect(report).toMatchObject({ state: "renamed", accentColor: "#03A9F4", coverImage: null });
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: "#03A9F4", coverImage: null });
      expect(db.prepare("SELECT display_name,name_key FROM named_collections WHERE id=?").get(collectionId)).toEqual(
        labels,
      );
      expect(db.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all()).toEqual(heads);
      expect(db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all()).toEqual(sources);

      db.transaction(() =>
        renameNamedCollectionIdentity(db, {
          id: collectionId,
          displayName: "Painted binder",
          expectedDisplayName: "Painted binder",
          presentation: { accentColor: null },
          updatedAt: at,
        }),
      ).immediate();
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: null, coverImage: null });
      expect(
        db
          .prepare("SELECT count(*) FROM named_collection_presentations WHERE collection_id=?")
          .pluck()
          .get(collectionId),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it("refuses a presentation write when the observed value changed first", () => {
    const { db, collectionId } = created({ accentColor: "#03A9F4", coverImage: cover });
    try {
      const report = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: collectionId,
            displayName: "Painted binder",
            expectedDisplayName: "Painted binder",
            presentation: { accentColor: "#4CAF50" },
            expectedPresentation: { accentColor: "#F44336" },
            updatedAt: at,
          }),
        )
        .immediate();
      expect(report).toEqual({ state: "stale-presentation", id: collectionId });
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: "#03A9F4", coverImage: cover });
    } finally {
      db.close();
    }
  });

  it("returns no-op when neither the label nor the presentation changes", () => {
    const { db, collectionId } = created({ accentColor: "#03A9F4" });
    try {
      const epoch = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get() as number;
      const report = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: collectionId,
            displayName: "Painted binder",
            expectedDisplayName: "Painted binder",
            presentation: { accentColor: "#03A9F4", coverImage: null },
            updatedAt: at,
          }),
        )
        .immediate();
      expect(report.state).toBe("no-op");
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epoch);
    } finally {
      db.close();
    }
  });

  it("refuses an invalid colour or image and leaves the binder and row unchanged", () => {
    const { db, collectionId } = created({ accentColor: "#03A9F4", coverImage: cover });
    try {
      for (const presentation of [
        { accentColor: "#123456" },
        { accentColor: "red" },
        { coverImage: "data:image/png;base64,AAAA" },
        { coverImage: `https://cards.scryfall.io/normal/${randomUUID()}.jpg` },
      ])
        expect(() =>
          db
            .transaction(() =>
              renameNamedCollectionIdentity(db, {
                id: collectionId,
                displayName: "Painted binder",
                expectedDisplayName: "Painted binder",
                presentation,
                updatedAt: at,
              }),
            )
            .immediate(),
        ).toThrow();
      expect(getBinderPresentation(db, collectionId)).toEqual({ accentColor: "#03A9F4", coverImage: cover });
    } finally {
      db.close();
    }
  });

  it("removes the presentation with its binder and refuses writes while the gate is blocked", () => {
    const { db, collectionId } = created({ accentColor: "#03A9F4" });
    try {
      db.prepare("UPDATE catalog_reference_control SET gate_state='pending-smoke'").run();
      expect(() =>
        db
          .transaction(() =>
            renameNamedCollectionIdentity(db, {
              id: collectionId,
              displayName: "Painted binder",
              expectedDisplayName: "Painted binder",
              presentation: { accentColor: "#4CAF50" },
              updatedAt: at,
            }),
          )
          .immediate(),
      ).toThrow(/gated/u);
      db.prepare("UPDATE catalog_reference_control SET gate_state='healthy'").run();

      db.transaction(() => db.prepare("DELETE FROM named_collections WHERE id=?").run(collectionId)).immediate();
      expect(
        db
          .prepare("SELECT count(*) FROM named_collection_presentations WHERE collection_id=?")
          .pluck()
          .get(collectionId),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it("still creates and renames a plain binder on a pre-facet store but refuses its presentation", () => {
    const fixture = createWishlistFixture();
    const collectionId = randomUUID();
    try {
      fixture.db.exec("DROP TABLE named_collection_presentations");
      // Reads keep working and report the explicit no-presentation state.
      expect(getBinderPresentation(fixture.db, collectionId)).toEqual({ accentColor: null, coverImage: null });

      fixture.db
        .transaction(() =>
          createEmptyNamedCollection(fixture.db, {
            collectionId,
            sourceNamespace: `collection-${collectionId}`,
            snapshotId: randomUUID(),
            displayName: "Old store binder",
            createdAt: at,
          }),
        )
        .immediate();
      expect(
        fixture.db
          .transaction(() =>
            renameNamedCollectionIdentity(fixture.db, {
              id: collectionId,
              displayName: "Old store binder renamed",
              expectedDisplayName: "Old store binder",
              updatedAt: at,
            }),
          )
          .immediate(),
      ).toMatchObject({ state: "renamed", displayName: "Old store binder renamed" });

      expect(() =>
        fixture.db
          .transaction(() =>
            renameNamedCollectionIdentity(fixture.db, {
              id: collectionId,
              displayName: "Old store binder renamed",
              expectedDisplayName: "Old store binder renamed",
              presentation: { accentColor: "#03A9F4" },
              updatedAt: at,
            }),
          )
          .immediate(),
      ).toThrow(/binder-presentation storage upgrade/u);
      expect(
        fixture.db.prepare("SELECT display_name FROM named_collections WHERE id=?").pluck().get(collectionId),
      ).toBe("Old store binder renamed");

      const other = randomUUID();
      expect(() =>
        fixture.db
          .transaction(() =>
            createEmptyNamedCollection(fixture.db, {
              collectionId: other,
              sourceNamespace: `collection-${other}`,
              snapshotId: randomUUID(),
              displayName: "Painted but unupgraded",
              createdAt: at,
              accentColor: "#03A9F4",
            }),
          )
          .immediate(),
      ).toThrow(/binder-presentation storage upgrade/u);
      expect(fixture.db.prepare("SELECT 1 FROM named_collections WHERE id=?").get(other)).toBeUndefined();
    } finally {
      fixture.db.close();
    }
  });

  it("keeps the installer caller-transaction-only", () => {
    const { db } = createWishlistFixture();
    try {
      expect(() => installBinderPresentationSchema(db)).toThrow(/caller-owned transaction/u);
    } finally {
      db.close();
    }
  });
});
