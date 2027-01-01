import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareEmptyNamedCollectionUserWrite, prepareNamedCollectionRenameUserWrite } from "./catalog-user-writes.js";
import { openDatabase } from "./database.js";
import {
  createEmptyNamedCollection,
  getBinderPresentation,
  getNamedCollectionIdentity,
} from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";
import { createWishlistFixture, wishlistFixtureIds } from "./wishlist-fixture.js";

const at = "2026-11-05T12:00:00.000Z";
const cover = `/api/images/${wishlistFixtureIds.printingA}/-1/normal`;
// The fixture seeds catalog image identities only for faces -1 and 0, and the
// verified reader carries only -1. Face 1 is absent from both stores; face 5 is
// planted in the user store by the test that needs it there.
const absentFace = 1;
const userStoreOnlyFace = 5;
const coverFor = (faceIndex: number) => `/api/images/${wishlistFixtureIds.printingA}/${faceIndex}/normal`;
let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/**
 * A binder cover is written as a foreign key into `catalog_image_identities`.
 * The plan must therefore carry the cover printing and exact face as catalog
 * references, exactly like deck artwork, or an upgraded store (which has the
 * image FK) fails the write with a raw FOREIGN KEY error.
 */
async function readView() {
  root = await mkdtemp(join(tmpdir(), "mtg-binder-plan-"));
  const path = join(root, "store.sqlite");
  const fixture = createWishlistFixture();
  try {
    fixture.db.transaction(() => installRegisteredDeckSchema(fixture.db))();
    fixture.db.exec(`
      CREATE TABLE printings(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT,
        oracle_id_state TEXT NOT NULL, oracle_id_reason TEXT);
      INSERT INTO printings VALUES('${wishlistFixtureIds.printingA}','${wishlistFixtureIds.oracleA}','known',NULL);
      CREATE TABLE printing_images(printing_id TEXT NOT NULL, face_index INTEGER NOT NULL,
        PRIMARY KEY(printing_id, face_index));
      INSERT INTO printing_images VALUES('${wishlistFixtureIds.printingA}',-1);`);
    await fixture.db.backup(path);
  } finally {
    fixture.db.close();
  }
  const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  return catalog;
}

/**
 * Writable counterpart of `readView`: one authored store on disk, opened as the
 * guarded user writer and as the verified readonly catalog, holding one
 * accent-only binder ready for a presentation write.
 */
async function writableStore() {
  root = await mkdtemp(join(tmpdir(), "mtg-binder-plan-"));
  const path = join(root, "store.sqlite");
  const fixture = createWishlistFixture();
  const collectionId = randomUUID();
  try {
    fixture.db.transaction(() => installRegisteredDeckSchema(fixture.db))();
    fixture.db.exec(`
      CREATE TABLE printings(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT,
        oracle_id_state TEXT NOT NULL, oracle_id_reason TEXT);
      INSERT INTO printings VALUES('${wishlistFixtureIds.printingA}','${wishlistFixtureIds.oracleA}','known',NULL);
      CREATE TABLE printing_images(printing_id TEXT NOT NULL, face_index INTEGER NOT NULL,
        PRIMARY KEY(printing_id, face_index));
      INSERT INTO printing_images VALUES('${wishlistFixtureIds.printingA}',-1);`);
    fixture.db
      .transaction(() =>
        createEmptyNamedCollection(fixture.db, {
          collectionId,
          sourceNamespace: `collection-${collectionId}`,
          snapshotId: randomUUID(),
          displayName: "Painted binder",
          createdAt: at,
          accentColor: "#03A9F4",
        }),
      )
      .immediate();
    await fixture.db.backup(path);
  } finally {
    fixture.db.close();
  }
  const user = openDatabase(path);
  user.sqlite.pragma("foreign_keys=ON");
  user.sqlite.pragma("recursive_triggers=ON");
  const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  return { user, catalog, collectionId };
}

describe("binder presentation write plan", () => {
  it("registers the cover printing and exact face for a rename", async () => {
    const catalog = await readView();
    try {
      const plan = prepareNamedCollectionRenameUserWrite(catalog, {
        collectionId: randomUUID(),
        displayName: "Painted binder",
        expectedDisplayName: "Painted binder",
        accentColor: "#03A9F4",
        coverImage: cover,
      });
      expect(plan.registry.printings).toContainEqual({
        printing_id: wishlistFixtureIds.printingA,
        oracle_id: wishlistFixtureIds.oracleA,
        oracle_id_state: "known",
        oracle_id_reason: null,
      });
      expect(plan.registry.images).toEqual([{ printing_id: wishlistFixtureIds.printingA, face_index: -1 }]);
    } finally {
      catalog.close();
    }
  });

  it("registers the cover printing and exact face for a new binder", async () => {
    const catalog = await readView();
    try {
      const plan = prepareEmptyNamedCollectionUserWrite(catalog, { displayName: "New binder", coverImage: cover });
      expect(plan.registry.images).toEqual([{ printing_id: wishlistFixtureIds.printingA, face_index: -1 }]);
    } finally {
      catalog.close();
    }
  });

  it("adds no catalog reference when only the accent changes", async () => {
    const catalog = await readView();
    try {
      const plan = prepareNamedCollectionRenameUserWrite(catalog, {
        collectionId: randomUUID(),
        displayName: "Painted binder",
        expectedDisplayName: "Painted binder",
        accentColor: "#03A9F4",
      });
      expect(plan.registry.images).toEqual([]);
      expect(plan.registry.printings).toEqual([]);
    } finally {
      catalog.close();
    }
  });

  it("adds no image reference for a face the verified reader does not carry", async () => {
    const catalog = await readView();
    try {
      const plan = prepareNamedCollectionRenameUserWrite(catalog, {
        collectionId: randomUUID(),
        displayName: "Painted binder",
        expectedDisplayName: "Painted binder",
        coverImage: `/api/images/${wishlistFixtureIds.printingA}/0/normal`,
      });
      expect(plan.registry.images).toEqual([]);
    } finally {
      catalog.close();
    }
  });

  it("refuses a rename whose cover face is absent from both stores and rolls back", async () => {
    const store = await writableStore();
    try {
      const before = getBinderPresentation(store.user.sqlite, store.collectionId);
      const beforeIdentity = getNamedCollectionIdentity(store.user.sqlite, store.collectionId);
      const plan = prepareNamedCollectionRenameUserWrite(store.catalog, {
        collectionId: store.collectionId,
        displayName: "Renamed binder",
        expectedDisplayName: "Painted binder",
        coverImage: coverFor(absentFace),
      });
      expect(() => store.user.sqlite.transaction(() => plan.apply(store.user)).immediate()).toThrow(
        expect.objectContaining({ name: "CollectionStoreError", code: "binder-cover-image-unavailable" }),
      );
      expect(getBinderPresentation(store.user.sqlite, store.collectionId)).toEqual(before);
      expect(getNamedCollectionIdentity(store.user.sqlite, store.collectionId)).toEqual(beforeIdentity);
    } finally {
      store.user.close();
      store.catalog.close();
    }
  });

  it("refuses a new binder whose cover face is absent from both stores", async () => {
    const store = await writableStore();
    try {
      const countBefore = store.user.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get();
      const plan = prepareEmptyNamedCollectionUserWrite(store.catalog, {
        displayName: "Covered binder",
        createdAt: at,
        coverImage: coverFor(absentFace),
      });
      expect(() => store.user.sqlite.transaction(() => plan.apply(store.user)).immediate()).toThrow(
        expect.objectContaining({ code: "binder-cover-image-unavailable" }),
      );
      expect(store.user.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get()).toBe(countBefore);
    } finally {
      store.user.close();
      store.catalog.close();
    }
  });

  it("saves a cover face that exists only in the user store's image identities", async () => {
    const store = await writableStore();
    try {
      store.user.sqlite
        .prepare("INSERT INTO catalog_image_identities VALUES (?,?)")
        .run(wishlistFixtureIds.printingA, userStoreOnlyFace);
      const plan = prepareNamedCollectionRenameUserWrite(store.catalog, {
        collectionId: store.collectionId,
        displayName: "Painted binder",
        expectedDisplayName: "Painted binder",
        coverImage: coverFor(userStoreOnlyFace),
      });
      expect(store.user.sqlite.transaction(() => plan.apply(store.user)).immediate()).toMatchObject({
        state: "renamed",
        coverImage: coverFor(userStoreOnlyFace),
      });
      expect(getBinderPresentation(store.user.sqlite, store.collectionId)).toEqual({
        accentColor: "#03A9F4",
        coverImage: coverFor(userStoreOnlyFace),
      });
    } finally {
      store.user.close();
      store.catalog.close();
    }
  });

  it("saves an accent-only edit for a binder with no cover", async () => {
    const store = await writableStore();
    try {
      const plan = prepareNamedCollectionRenameUserWrite(store.catalog, {
        collectionId: store.collectionId,
        displayName: "Painted binder",
        expectedDisplayName: "Painted binder",
        accentColor: "#F44336",
      });
      expect(store.user.sqlite.transaction(() => plan.apply(store.user)).immediate()).toMatchObject({
        state: "renamed",
        accentColor: "#F44336",
        coverImage: null,
      });
      expect(getBinderPresentation(store.user.sqlite, store.collectionId)).toEqual({
        accentColor: "#F44336",
        coverImage: null,
      });
    } finally {
      store.user.close();
      store.catalog.close();
    }
  });
});
