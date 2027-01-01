import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createMigrationFixture } from "../scripts/catalog-migration-fixture.js";
import { exportCurrentCollectionCsv } from "./collection-export.js";
import { applyNamedCollectionImport, reviewNamedCollectionImport } from "./collection-store.js";
import { openDatabase } from "./database.js";
import { lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { manaboxCollectionCsvModernHeaders } from "./manabox-csv.js";
import { migrateDatabase } from "./migrations.js";
import { exportNamedCollectionCsv } from "./named-collection-read.js";
import { installNamedCollectionSchema } from "./named-collection-schema.js";

it("exports normalized proxy facts from lots without raw rows using only neutral CSV", () => {
  const connection = openDatabase(":memory:");
  try {
    connection.sqlite.exec(`
      CREATE TABLE collection_source_heads (source_namespace TEXT, active_snapshot_id TEXT);
      CREATE TABLE collection_snapshot_lots (snapshot_id TEXT, inventory_lot_id TEXT);
      CREATE TABLE inventory_lots (
        id TEXT, oracle_id TEXT, printing_id TEXT, quantity INTEGER, finish TEXT, condition TEXT,
        language TEXT, purchase_price_amount TEXT, purchase_price_currency TEXT, acquired_at TEXT,
        import_batch_id TEXT, import_row_ordinal INTEGER, created_at TEXT, merged_proxy_state TEXT
      );
      CREATE TABLE printings (
        printing_id TEXT, name TEXT, set_code TEXT, set_name TEXT, collector_number TEXT, rarity TEXT
      );
      CREATE TABLE oracle_cards (oracle_id TEXT, name TEXT);
      CREATE TABLE import_rows (batch_id TEXT, row_ordinal INTEGER, raw_values_json TEXT);
      INSERT INTO oracle_cards VALUES ('oracle', 'Fixture Card');
      INSERT INTO collection_source_heads VALUES ('fixture', 'snapshot');
      INSERT INTO collection_snapshot_lots VALUES ('snapshot', 'a'), ('snapshot', 'b'), ('snapshot', 'c');
      INSERT INTO inventory_lots (id, oracle_id, quantity, condition, merged_proxy_state)
        VALUES ('a', 'oracle', 3, 'unknown', 'true'), ('b', 'oracle', 2, 'unknown', 'unknown'),
          ('c', 'oracle', 1, 'unknown', 'false');
    `);
    const exported = exportCurrentCollectionCsv(connection, "fixture");
    expect(exported).toMatchObject({ rows: 3, quantity: 6 });
    expect(
      exported.content
        .trimEnd()
        .split("\r\n")
        .map((line) => line.split(",").at(-1)),
    ).toEqual(["Proxy", "true", "unknown", "false"]);
    expect(() => exportCurrentCollectionCsv(connection, "fixture", { format: "manabox-collection-csv" })).toThrow(
      "Some lots lack the fields this CSV format requires",
    );
  } finally {
    connection.close();
  }
});

it("round-trips stored proxy facts through neutral binder CSV regardless of input format", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ia-proxy-"));
  try {
    const connection = openDatabase(await createMigrationFixture(directory));
    try {
      migrateDatabase(connection);
      connection.sqlite.pragma("recursive_triggers=ON");
      connection.sqlite.transaction(() => {
        connection.sqlite.exec(`CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');`);
        installNamedCollectionSchema(connection.sqlite);
      })();
      const importBinder = (name: string, content: string, acknowledgeWarnings = false) => {
        const destination = {
          kind: "new" as const,
          name,
          proposedCollectionId: randomUUID(),
          proposedSourceNamespace: `collection-${randomUUID()}`,
        };
        const review = reviewNamedCollectionImport(connection, content, { destination });
        const applied = applyNamedCollectionImport(connection, content, {
          destination,
          destinationReviewFingerprint: review.fingerprint,
          acknowledgeWarnings,
        });
        expect(applied.state).toBe("applied");
        const persisted = connection.sqlite
          .prepare(`SELECT ${lotSourceRowJsonSql("lot")} AS raw
            FROM collection_snapshot_lots member JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
            WHERE member.snapshot_id = ? ORDER BY lot.import_row_ordinal`)
          .all(applied.snapshotId) as { raw: string }[];
        const exported = exportNamedCollectionCsv(connection, applied.collectionId);
        if (exported.state !== "available") throw new Error("Expected binder CSV");
        return { issues: review.preview.issues, persisted, content: exported.export.content };
      };

      const name = "Fixture Dawn // Fixture Dusk";
      const printing = "20000000-0000-4000-8000-000000000001";
      const added = "2026-09-12T12:00:00.000Z";
      const genericHeader = "quantity,scryfall_id,finish,condition,language,purchase_price,purchase_currency,added_at";
      const genericRow = `2,${printing},etched,near_mint,ja,12.3400,USD,${added}`;
      const strict = importBinder(
        "ManaBox proxy",
        `${manaboxCollectionCsvModernHeaders.join(",")}\n` +
          `${name},TST,Synthetic Set,001★,etched,rare,2,900001,${printing},12.3400,false,false,false,near_mint,ja,true,USD,${added}\n`,
      );
      const generic = importBinder(
        "Generic proxy",
        `${genericHeader},misprint,altered,signed, Proxy \n${genericRow},false,false,false, TrUe \n`,
      );
      const oldHeader =
        "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding";
      const oldRow = `${name},TST,Test Fixture Set,001★,etched,,2,${printing},12.3400,near_mint,ja,USD,${added},apostrophe-v1`;
      expect(generic.content).toBe(strict.content);
      expect(generic.content).toBe(
        `${oldHeader},Misprint,Altered,Signed,Proxy\r\n${oldRow},false,false,false,true\r\n`,
      );

      const mixed = importBinder(
        "Mixed proxy facts",
        `${genericHeader},proxy\n${["true", "FALSE", " UnKnOwN ", "maybe", " "].map((value) => `${genericRow},${value}\n`).join("")}`,
        true,
      );
      expect(mixed.issues).toEqual([
        expect.objectContaining({
          severity: "warning",
          column: "proxy",
          rowNumber: 5,
          message: expect.stringContaining("unknown"),
        }),
      ]);
      expect(JSON.parse(mixed.persisted[3]!.raw)).toMatchObject({ proxy: "maybe" });
      const restored = importBinder("Re-imported proxies", mixed.content);
      const knownTrue = { state: "known", value: true };
      const knownFalse = { state: "known", value: false };
      const unknown = { state: "unknown", reason: "not-in-source" };
      for (const binder of [mixed, restored]) {
        expect(binder.persisted.map(({ raw }) => lotProxyStatus(raw))).toEqual([
          knownTrue,
          knownFalse,
          unknown,
          unknown,
          knownFalse,
        ]);
      }
      expect(restored.content).toBe(mixed.content);
      expect(mixed.content).toBe(
        `${oldHeader},Proxy\r\n${["true", "false", "unknown", "unknown", "false"].map((value) => `${oldRow},${value}\r\n`).join("")}`,
      );
      const unknownOnly = importBinder("Unknown proxy", `${genericHeader},proxy\n${genericRow},unknown\n`);
      expect(unknownOnly.content).toBe(`${oldHeader},Proxy\r\n${oldRow},unknown\r\n`);

      for (const [binder, csv] of [
        ["False proxy", `${genericHeader},proxy\n${genericRow},false\n`],
        ["Blank proxy", `${genericHeader},proxy\n${genericRow}, \n`],
        ["Absent proxy", `${genericHeader}\n${genericRow}\n`],
      ] as const) {
        const imported = importBinder(binder, csv);
        expect(lotProxyStatus(imported.persisted[0]!.raw)).toEqual(knownFalse);
        expect(imported.content).toBe(`${oldHeader}\r\n${oldRow}\r\n`);
      }

      // Marks round-trip the same way, but a blank or unreadable one stays unknown instead of "no" (#1929).
      const markRows = ["false,FALSE, TrUe ", "true,false,", "unknown,,maybe", ",,"];
      const marked = importBinder(
        "Marked copies",
        `${genericHeader},misprint,altered,signed\n${markRows.map((marks) => `${genericRow},${marks}\n`).join("")}`,
        true,
      );
      expect(marked.issues).toEqual([
        expect.objectContaining({
          severity: "warning",
          code: "unrecognized-mark-value",
          column: "signed",
          rowNumber: 4,
        }),
      ]);
      expect(marked.content).toBe(
        `${oldHeader},Misprint,Altered,Signed\r\n${["false,false,true", "true,false,", ",,", ",,"].map((marks) => `${oldRow},${marks}\r\n`).join("")}`,
      );
      expect(importBinder("Re-imported marks", marked.content).content).toBe(marked.content);

      expect(exportCurrentCollectionCsv(connection, "empty-fixture").content).toBe(`${oldHeader}\r\n`);
    } finally {
      connection.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
