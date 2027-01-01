import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { catalogSchemaSha256, validateCatalogReferenceControl } from "./catalog-reference-control.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import { catalogTableDigest } from "./catalog-legacy-component.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import {
  createWishlistFixture,
  installSingleWishlistSchema,
  seedWishlistFixtureList,
  wishlistFixtureIds as ids,
} from "./wishlist-fixture.js";
import { upgradeWishlistLists } from "./wishlist-lists-upgrade.js";
import { hasWishlistFacet, wishlistTables } from "./wishlist-schema.js";
import { listWishlists, writeWishlist } from "./wishlist-store.js";
import { upgradeWishlistSchema } from "./wishlist-upgrade.js";

const at = "2026-10-25T12:00:00.000Z";

function upgraded() {
  const { db, previous } = createWishlistFixture();
  const result = upgradeWishlistSchema(db, previous);
  seedWishlistFixtureList(db);
  return { db, previous, result };
}
function addItem(db: ReturnType<typeof createWishlistFixture>["db"], oracleId: string = ids.oracleA) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO wishlist_items (id,wishlist_id,oracle_id,name,quantity,note,created_at,updated_at)
     VALUES (?,?,?,'Card',1,'',?,?)`,
  ).run(id, ids.wishlist, oracleId, at, at);
  return id;
}
const epoch = (db: ReturnType<typeof createWishlistFixture>["db"]) =>
  db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get() as number;

describe("wishlist facet upgrade", () => {
  it("adds the exact tables to a copy and preserves every existing row, sequence and the control state", () => {
    const { db, previous } = createWishlistFixture();
    try {
      expect(hasWishlistFacet(db)).toBe(false);
      const snapshot = readProductionActivationSnapshot(db);
      const result = upgradeWishlistSchema(db, previous);
      expect(hasWishlistFacet(db)).toBe(true);
      expect(result.controls.schemaSha256).not.toBe(previous.schemaSha256);
      expect(result.snapshot).toEqual(snapshot);
      expect(result.previousSnapshot).toEqual(snapshot);
      for (const row of result.preservedRows) expect(catalogTableDigest(db, row.table)).toEqual(row);
      expect(result.preservedRows.map((row) => row.table)).not.toContain("wishlists");
      expect(db.prepare("SELECT count(*) FROM wishlist_items").pluck().get()).toBe(0);
      expect(db.prepare("SELECT count(*) FROM wishlists").pluck().get()).toBe(0);
      // The new pin validates through the composition dispatch, and the old pin no longer does.
      validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
      expect(() => validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db))).toThrow(
        /schema changed/u,
      );
      expect(productionCompositionExtensionFor(db).tables).toEqual(expect.arrayContaining([...wishlistTables]));
    } finally {
      db.close();
    }
  });

  it("refuses a repeat upgrade and a source whose DDL or pin differs", () => {
    const { db, result } = upgraded();
    try {
      expect(() => upgradeWishlistSchema(db, result.controls)).toThrow(/already installed/u);
    } finally {
      db.close();
    }
    const fixture = createWishlistFixture();
    try {
      expect(() => upgradeWishlistSchema(fixture.db, { ...fixture.previous, schemaSha256: "f".repeat(64) })).toThrow(
        /schema changed/u,
      );
      fixture.db.exec("CREATE INDEX stray_index ON catalog_reference_origins(generation_id)");
      expect(() => upgradeWishlistSchema(fixture.db, fixture.previous)).toThrow(/schema changed/u);
      expect(hasWishlistFacet(fixture.db)).toBe(false);
    } finally {
      fixture.db.close();
    }
  });

  it("refuses a gated or unhealthy writer, and pragmas that would hide the references", () => {
    const gated = createWishlistFixture();
    try {
      gated.db.exec("UPDATE catalog_activation_control SET state='pending-smoke'");
      expect(() => upgradeWishlistSchema(gated.db, gated.previous)).toThrow();
      expect(hasWishlistFacet(gated.db)).toBe(false);
    } finally {
      gated.db.close();
    }
    const pragma = createWishlistFixture();
    try {
      pragma.db.pragma("foreign_keys=OFF");
      expect(() => upgradeWishlistSchema(pragma.db, pragma.previous)).toThrow(/foreign_keys=ON/u);
    } finally {
      pragma.db.close();
    }
  });

  it("rolls a faulted or cancelled upgrade back completely", () => {
    const fixture = createWishlistFixture();
    try {
      const rows = catalogTableDigest(fixture.db, "decks");
      expect(() =>
        upgradeWishlistSchema(fixture.db, fixture.previous, {
          fault: () => {
            throw new Error("injected DDL fault");
          },
        }),
      ).toThrow(/injected DDL fault/u);
      expect(hasWishlistFacet(fixture.db)).toBe(false);
      expect(catalogTableDigest(fixture.db, "decks")).toEqual(rows);
      validateCatalogReferenceControl(fixture.db, fixture.previous, productionCompositionExtensionFor(fixture.db));

      const controller = new AbortController();
      controller.abort();
      expect(() => upgradeWishlistSchema(fixture.db, fixture.previous, { signal: controller.signal })).toThrow();
      expect(hasWishlistFacet(fixture.db)).toBe(false);
      // A clean retry still works after both failures.
      expect(upgradeWishlistSchema(fixture.db, fixture.previous).controls.schemaSha256).not.toBe(
        fixture.previous.schemaSha256,
      );
    } finally {
      fixture.db.close();
    }
  });

  it("pins the exact DDL: any drift fails the control validation", () => {
    const { db, result } = upgraded();
    try {
      db.exec("DROP TRIGGER wishlist_schema_delete_immutable");
      expect(() => validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db))).toThrow(
        /schema changed/u,
      );
    } finally {
      db.close();
    }
    const dropped = upgraded();
    try {
      dropped.db.exec("DROP TABLE wishlist_items");
      expect(() =>
        validateCatalogReferenceControl(
          dropped.db,
          dropped.result.controls,
          productionCompositionExtensionFor(dropped.db),
        ),
      ).toThrow();
    } finally {
      dropped.db.close();
    }
  });
});

describe("wishlist facet tables", () => {
  it("advances the reference epoch for each catalog-referencing row change, the list's own included", () => {
    const { db } = upgraded();
    try {
      const start = epoch(db);
      const item = addItem(db);
      expect(epoch(db)).toBe(start + 1);
      db.prepare("UPDATE wishlist_items SET note='x' WHERE id=?").run(item);
      expect(epoch(db)).toBe(start + 2);
      // A list names a cover image, so its rows count too.
      db.prepare("UPDATE wishlists SET revision=revision+1 WHERE id=?").run(ids.wishlist);
      expect(epoch(db)).toBe(start + 3);
    } finally {
      db.close();
    }
  });

  it("refuses wishlist writes while catalog-dependent writers are gated or the pragmas are off", () => {
    const { db } = upgraded();
    try {
      const item = addItem(db);
      db.exec("UPDATE catalog_reference_control SET gate_state='pending-smoke'");
      expect(() => addItem(db, ids.oracleB)).toThrow(/Catalog-dependent writers are gated/u);
      expect(() => db.prepare("UPDATE wishlist_items SET note='x' WHERE id=?").run(item)).toThrow(/gated/u);
      expect(() => db.prepare("DELETE FROM wishlist_items WHERE id=?").run(item)).toThrow(/gated/u);
      db.exec("UPDATE catalog_reference_control SET gate_state='healthy'");
      db.pragma("recursive_triggers=OFF");
      expect(() => addItem(db, ids.oracleB)).toThrow(/pragmas disabled/u);
    } finally {
      db.close();
    }
  });

  it("keeps catalog references tracked: unknown oracle, printing or finish cannot be stored", () => {
    const { db } = upgraded();
    try {
      expect(() => addItem(db, randomUUID())).toThrow(/FOREIGN KEY/u);
      const item = addItem(db);
      const setPrinting = (printing: string | null, finish: string | null) =>
        db.prepare("UPDATE wishlist_items SET printing_id=?,finish=? WHERE id=?").run(printing, finish, item);
      expect(() => setPrinting(randomUUID(), null)).toThrow(/FOREIGN KEY/u);
      // A printing of another card is refused by the (printing, oracle) reference.
      expect(() => setPrinting(ids.printingB, null)).toThrow(/FOREIGN KEY/u);
      expect(() => setPrinting(ids.printingA, "etched")).toThrow(/FOREIGN KEY/u);
      expect(() => setPrinting(ids.printingA, "glossy")).toThrow(/CHECK/u);
      const setCover = (printing: string | null, face: number | null, size: string | null) =>
        db
          .prepare("UPDATE wishlists SET cover_printing_id=?,cover_face_index=?,cover_size=?")
          .run(printing, face, size);
      expect(() => setCover(ids.printingA, 7, "normal")).toThrow(/FOREIGN KEY/u);
      expect(() => setCover(ids.printingA, 0, null)).toThrow(/CHECK/u);
      setCover(ids.printingA, 0, "normal");
      setPrinting(null, "foil");
      setPrinting(ids.printingA, "foil");
      setPrinting(ids.printingA, null);
      // The registry rows cannot be dropped from under a stored preference.
      expect(() =>
        db.prepare("DELETE FROM catalog_printing_identities WHERE printing_id=?").run(ids.printingA),
      ).toThrow(/FOREIGN KEY|writer/u);
    } finally {
      db.close();
    }
  });

  it("protects the marker, but lets the first list be deleted with its entries", () => {
    const { db, result } = upgraded();
    try {
      addItem(db);
      expect(() => db.exec("UPDATE wishlist_schema SET version=1")).toThrow(/immutable/u);
      expect(() => db.exec("DELETE FROM wishlist_schema")).toThrow(/immutable/u);
      db.prepare("DELETE FROM wishlists WHERE id=?").run(ids.wishlist);
      expect(db.prepare("SELECT count(*) FROM wishlist_items").pluck().get()).toBe(0);
      // A store without any list still passes the startup check.
      validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
    } finally {
      db.close();
    }
  });
});

describe("empty new wishlist stores", () => {
  it("starts with no list, creates the first, and keeps an existing Wishlist on reopen", async () => {
    const fresh = createWishlistFixture();
    const freshConnection = { sqlite: fresh.db } as unknown as DatabaseConnection;
    try {
      upgradeWishlistSchema(fresh.db, fresh.previous);
      expect(listWishlists(freshConnection)).toEqual([]);
      const created = writeWishlist(
        freshConnection,
        {
          type: "create",
          wishlistId: "80000000-0000-4000-8000-000000000001",
          name: "Wishlist",
          accentColor: null,
          coverImage: null,
        },
        at,
      );
      expect(created).toMatchObject({ name: "Wishlist", revision: 0, items: [] });
      expect(listWishlists(freshConnection)).toEqual([created]);
    } finally {
      fresh.db.close();
    }

    const existing = createWishlistFixture();
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-wishlist-reopen-"));
    try {
      existing.db.transaction(() => installSingleWishlistSchema(existing.db)).immediate();
      const controls = { ...existing.previous, schemaSha256: catalogSchemaSha256(existing.db) };
      upgradeWishlistLists(existing.db, controls);
      const userPath = join(directory, "user.sqlite");
      await existing.db.backup(userPath);
      existing.db.close();
      const reopened = openDatabase(userPath, { readonly: true, fileMustExist: true });
      try {
        expect(listWishlists({ sqlite: reopened.sqlite } as DatabaseConnection)).toEqual([
          expect.objectContaining({ wishlistId: ids.wishlist, name: "Wishlist", revision: 0, items: [] }),
        ]);
      } finally {
        reopened.close();
      }
    } finally {
      if (existing.db.open) existing.db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
