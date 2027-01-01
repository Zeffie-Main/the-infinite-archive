import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  productionWriteReusesPresentationArt,
  resolvePresentationArt,
} from "./catalog-production-composition-read-store.js";

function resolver(): Parameters<typeof resolvePresentationArt>[1] {
  return {
    resolve: () => [{ generationId: "legacy-baseline" }],
  } as unknown as Parameters<typeof resolvePresentationArt>[1];
}

describe("production presentation art", () => {
  it("re-resolves art only for a cover-changing collection write", () => {
    expect(productionWriteReusesPresentationArt(true, false, false)).toBe(true);
    expect(productionWriteReusesPresentationArt(true, true, false)).toBe(false);
    expect(productionWriteReusesPresentationArt(false, false, true)).toBe(true);
  });

  it("includes a binder cover in the original art set, deduped with deck art", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE deck_presentations(
        deck_id TEXT PRIMARY KEY NOT NULL, artwork_printing_id TEXT, artwork_face_index INTEGER);
        CREATE TABLE named_collection_presentations(
          collection_id TEXT PRIMARY KEY NOT NULL, cover_printing_id TEXT, cover_face_index INTEGER, cover_size TEXT);`);
      db.prepare("INSERT INTO deck_presentations VALUES('deck','printing',1)").run();
      db.prepare("INSERT INTO named_collection_presentations VALUES('binder','printing',1,'normal')").run();
      db.prepare("INSERT INTO named_collection_presentations VALUES('binder-2','printing-2',-1,'small')").run();
      expect(resolvePresentationArt(db, resolver())).toEqual([
        { generationId: "legacy-baseline", printingId: "printing", faceIndex: 1 },
        { generationId: "legacy-baseline", printingId: "printing-2", faceIndex: -1 },
      ]);
    } finally {
      db.close();
    }
  });
});
