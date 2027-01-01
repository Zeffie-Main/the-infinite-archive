import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateStagedCatalog } from "./catalog-activation.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import { normalizeCatalogName } from "./catalog-search.js";
import {
  previewCollectionImport,
  previewCollectionImportProgressive,
  type CollectionImportResolution,
} from "./collection-import-preview.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const catalogFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
);
const manaBoxFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-synthetic.csv", import.meta.url),
);
const manaBoxFlagsFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-421-flags-synthetic.csv", import.meta.url),
);
const temporaryDirectories: string[] = [];
let connection: DatabaseConnection;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-p1-07-"));
  temporaryDirectories.push(directory);
  const compressed = await gzipAsync(await readFile(catalogFixturePath));
  const compressedPath = join(directory, "all-cards.jsonl.gz");
  const stagingPath = join(directory, "staging.sqlite");
  await writeFile(compressedPath, compressed);
  await stageScryfallCatalog({
    compressedFilePath: compressedPath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: stagingPath,
    bulkItem: bulkItem(compressed.length),
  });
  connection = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(connection);
  activateStagedCatalog(connection, stagingPath);
});

afterEach(async () => {
  connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("collection import preview catalog work", () => {
  it("resolves each distinct row once, however many identical rows the file repeats", () => {
    const prepared = () => {
      let count = 0;
      const original = connection.sqlite.prepare.bind(connection.sqlite);
      connection.sqlite.prepare = ((source: string) => {
        count += 1;
        return original(source);
      }) as typeof connection.sqlite.prepare;
      return {
        count: () => count,
        restore: () => {
          connection.sqlite.prepare = original as typeof connection.sqlite.prepare;
        },
      };
    };
    const header = "quantity,name\n";
    const measure = (rows: number) => {
      const spy = prepared();
      try {
        const preview = previewCollectionImport(connection, header + "1,Fixture Dawn\n".repeat(rows), {
          format: "generic-collection-csv",
        });
        return { statements: spy.count(), preview };
      } finally {
        spy.restore();
      }
    };
    // Warm the per-connection lot-defaults statement cache so both runs compare like with like.
    measure(1);
    const one = measure(1);
    const many = measure(200);
    expect(many.preview.summary.matchedRows).toBe(200);
    expect(many.statements).toBe(one.statements);
    expect(many.preview.rows[199]!.resolution).toEqual(one.preview.rows[0]!.resolution);
  });

  it("keeps unknown, ambiguous and retained-name results on a split catalog without per-row query compilation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-preview-split-"));
    temporaryDirectories.push(directory);
    const activeSource = "preview-active-source";
    const activePath = join(directory, "active.sqlite");
    const retainedPath = join(directory, "retained.sqlite");
    seedPreviewComponent(
      activePath,
      [{ id: activeSource, status: "active" }],
      [
        { oracleId: "10000000-0000-4000-8000-000000000101", name: "Fixture Known", sourceId: activeSource },
        { oracleId: "10000000-0000-4000-8000-000000000102", name: "Fixture Twin", sourceId: activeSource },
        { oracleId: "10000000-0000-4000-8000-000000000103", name: "Fixture Twin", sourceId: activeSource },
      ],
    );
    // A retained component can carry rows from the active source snapshot; exact
    // names still fall back to it, while the active view keeps only the head component.
    seedPreviewComponent(
      retainedPath,
      [
        { id: "legacy-source", status: "superseded" },
        { id: activeSource, status: "superseded" },
      ],
      [{ oracleId: "10000000-0000-4000-8000-000000000104", name: "Fixture Retired", sourceId: activeSource }],
    );
    const openView = (name: string): DatabaseConnection => {
      const mainPath = join(directory, `${name}.sqlite`);
      const main = openDatabase(mainPath);
      migrateDatabase(main);
      main.close();
      const user = openDatabase(mainPath, { readonly: true, fileMustExist: true });
      return createCatalogReadView(
        user.sqlite,
        [
          { generationId: "active", path: activePath, sourceSnapshotIds: [activeSource] },
          { generationId: "retained", path: retainedPath, sourceSnapshotIds: ["legacy-source"] },
        ],
        activeSource,
      );
    };
    const countPrepared = (view: DatabaseConnection) => {
      let count = 0;
      const original = view.sqlite.prepare.bind(view.sqlite);
      view.sqlite.prepare = ((source: string) => {
        count += 1;
        return original(source);
      }) as typeof view.sqlite.prepare;
      return () => count;
    };
    const unknownNames = Array.from({ length: 150 }, (_, index) => `Missing Preview Card ${index + 1}`);
    const single = openView("user-single");
    const many = openView("user-many");
    try {
      const singlePrepared = countPrepared(single);
      const singlePreview = previewCollectionImport(single, "quantity,name\n1,Missing Preview Card 0", {
        format: "generic-collection-csv",
      });
      expect(singlePreview.summary.unresolvedRows).toBe(1);
      const manyPrepared = countPrepared(many);
      const unknownPreview = previewCollectionImport(
        many,
        ["quantity,name", ...unknownNames.map((name) => `1,${name}`)].join("\n"),
        { format: "generic-collection-csv" },
      );
      // One compiled lookup per shape for the request's read connection, not one per row.
      expect(manyPrepared()).toBe(singlePrepared());
      expect(unknownPreview.summary.unresolvedRows).toBe(150);
      for (const name of unknownNames) {
        const unknown = unknownPreview.rows.find((candidate) => candidate.value?.name === name)!;
        expect(unknown).toMatchObject({
          state: "unresolved",
          issues: [],
          resolution: { state: "unresolved", reason: "name-not-found" },
        });
      }
      const preview = previewCollectionImport(
        many,
        ["quantity,name", "1,Fixture Known", "1,Fixture Twin", "1,Fixture Retired"].join("\n"),
        { format: "generic-collection-csv" },
      );
      const row = (name: string) => preview.rows.find((candidate) => candidate.value?.name === name)!;
      expect(row("Fixture Known")).toMatchObject({
        state: "matched",
        issues: [],
        resolution: {
          state: "matched",
          canonicalName: "Fixture Known",
          oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000101" },
        },
      });
      expect(row("Fixture Twin").resolution).toMatchObject({
        state: "ambiguous",
        candidates: [
          { oracleId: "10000000-0000-4000-8000-000000000102", canonicalName: "Fixture Twin" },
          { oracleId: "10000000-0000-4000-8000-000000000103", canonicalName: "Fixture Twin" },
        ],
      });
      expect(row("Fixture Retired")).toMatchObject({
        state: "matched",
        resolution: { state: "matched", canonicalName: "Fixture Retired" },
      });
      expect(preview.summary).toMatchObject({ matchedRows: 2, ambiguousRows: 1, unresolvedRows: 0 });
    } finally {
      single.close();
      many.close();
    }
  });

  it("reuses reviewed resolutions without any catalog statement", async () => {
    const csv = await readFile(manaBoxFixturePath, "utf8");
    const resolutions = new Map<string, CollectionImportResolution>();
    const first = previewCollectionImport(connection, csv, { format: "manabox-collection-csv", resolutions });
    expect(first.summary.matchedRows).toBeGreaterThan(0);
    expect(resolutions.size).toBeGreaterThan(0);
    const original = connection.sqlite.prepare.bind(connection.sqlite);
    let statements = 0;
    connection.sqlite.prepare = ((source: string) => {
      statements += 1;
      return original(source);
    }) as typeof connection.sqlite.prepare;
    try {
      const reused = previewCollectionImport(connection, csv, { format: "manabox-collection-csv", resolutions });
      expect(statements).toBe(0);
      expect(reused.summary).toEqual(first.summary);
      expect(reused.rows.map((row) => row.resolution)).toEqual(first.rows.map((row) => row.resolution));
    } finally {
      connection.sqlite.prepare = original as typeof connection.sqlite.prepare;
    }
  });

  it("yields between row batches without changing the preview or its row progress", async () => {
    const csv = `quantity,name\n${"1,Fixture Dawn\n".repeat(250)}`;
    const options = { format: "generic-collection-csv" as const };
    const synchronous = previewCollectionImport(connection, csv, options);
    const seen: Array<{ completed: number; total: number }> = [];
    const progressive = await previewCollectionImportProgressive(connection, csv, options, (progress) =>
      seen.push(progress),
    );
    expect(progressive).toEqual(synchronous);
    expect(seen[0]).toEqual({ completed: 0, total: 250 });
    expect(seen.at(-1)).toEqual({ completed: 250, total: 250 });
    expect(seen.length).toBeGreaterThan(1);
    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]!.completed).toBeGreaterThanOrEqual(seen[index - 1]!.completed);
      expect(seen[index]!.total).toBe(250);
    }
  });
});

describe("collection import review preview", () => {
  it("manabox-v3: auto and explicit format resolve English reference to Japanese printing", async () => {
    addEnglishReference(connection, "20000000-0000-4000-8000-000000000004");
    const fixture = await readFile(manaBoxFixturePath, "utf8");
    const csv = fixture.replace("20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000004");

    const auto = previewCollectionImport(connection, csv);
    expect(auto).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-v3",
      state: "ready",
      summary: {
        sourceRows: 2,
        parsedQuantity: 3,
        matchedRows: 2,
        matchedQuantity: 3,
        invalidRows: 0,
        reviewQuantity: 0,
      },
      rows: [
        {
          state: "matched",
          resolution: {
            state: "matched",
            printingId: "20000000-0000-4000-8000-000000000001",
          },
          issues: [],
        },
        { state: "matched" },
      ],
    });
    expect(auto.rows[0]).not.toHaveProperty("correction");
    expect(auto.rows[0]).toMatchObject({
      raw: { scryfall_id: "20000000-0000-4000-8000-000000000004", language: "ja" },
      value: { scryfallId: "20000000-0000-4000-8000-000000000004", language: "ja" },
    });
    expect(auto.sourceContentSha256).toBe(createHash("sha256").update(csv, "utf8").digest("hex"));
    expect(auto.contentSha256).toBe(auto.sourceContentSha256);

    const explicit = previewCollectionImport(connection, csv, {
      format: "manabox-collection-csv",
    });
    expect(explicit).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-v3",
      state: "ready",
      summary: { matchedQuantity: 3, invalidRows: 0, reviewQuantity: 0 },
      rows: [
        {
          state: "matched",
          resolution: {
            printingId: "20000000-0000-4000-8000-000000000001",
          },
        },
        { state: "matched" },
      ],
    });
    expect(explicit.contentSha256).toBe(auto.contentSha256);
  });

  it("keeps a generic CSV language-only printing conflict explicit", () => {
    addEnglishReference(connection, "20000000-0000-4000-8000-000000000004");
    const csv =
      "quantity,name,scryfall_id,set_code,collector_number,language,finish\n" +
      "2,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000004,TST,001★,ja,etched\n";
    const preview = previewCollectionImport(connection, csv, { format: "generic-collection-csv" });
    expect(preview).toMatchObject({
      format: "generic-collection-csv",
      state: "needs-review",
      summary: { invalidRows: 1, matchedRows: 0, reviewQuantity: 2 },
    });
    expect(preview.rows[0]!.state).toBe("invalid");
    expect(preview.rows[0]!.resolution).toMatchObject({ reason: "printing-detail-conflict" });
  });

  it("manabox-v3: bad name/set/collector/reference-finish keep the row invalid", async () => {
    addEnglishReference(connection, "20000000-0000-4000-8000-000000000004");
    const fixture = await readFile(manaBoxFixturePath, "utf8");
    const base = fixture.replace("20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000004");

    const cases: Array<[string, string]> = [
      ["bad-name", base.replace("Fixture Dawn // Fixture Dusk", "Missing Fixture")],
      ["bad-set", base.replace(",TST,", ",BAD,")],
      ["bad-collector", base.replace(",001★,", ",999★,")],
      ["bad-finish", base.replace(",etched,", ",glossy,")],
    ];

    for (const [label, csv] of cases) {
      const preview = previewCollectionImport(connection, csv);
      expect(preview.rows[0], label).toMatchObject({ state: "invalid" });
      expect(preview.summary.matchedRows, label).toBeLessThan(2);
    }
    connection.sqlite
      .prepare("DELETE FROM printing_finishes WHERE printing_id=? AND finish='etched'")
      .run("20000000-0000-4000-8000-000000000004");
    expect(previewCollectionImport(connection, base).rows[0]).toMatchObject({ state: "invalid" });
  });

  it("manabox-v3: no/multiple Japanese candidates and unknown oracle keep invalid", async () => {
    addEnglishReference(connection, "20000000-0000-4000-8000-000000000004");
    const fixture = await readFile(manaBoxFixturePath, "utf8");
    const csv = fixture.replace("20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000004");

    expect(previewCollectionImport(connection, csv.replace(",ja,", ",ko,")).rows[0]).toMatchObject({
      state: "invalid",
    });

    // No Japanese candidate: mark the only ja printing's oracle as unknown.
    connection.sqlite.exec(`
    UPDATE printings
    SET oracle_id = NULL, oracle_id_state = 'unknown', oracle_id_reason = 'authored'
    WHERE printing_id = '20000000-0000-4000-8000-000000000001';
  `);
    const noJa = previewCollectionImport(connection, csv);
    expect(noJa.rows[0]).toMatchObject({ state: "invalid" });

    // Restore oracle, then add a second Japanese candidate via the same helper.
    connection.sqlite.exec(`
    UPDATE printings
    SET oracle_id = '10000000-0000-4000-8000-000000000001',
        oracle_id_state = 'known', oracle_id_reason = NULL
    WHERE printing_id = '20000000-0000-4000-8000-000000000001';
  `);
    addEnglishReference(connection, "20000000-0000-4000-8000-000000000006");
    connection.sqlite.exec(`
    UPDATE printings SET language = 'ja'
    WHERE printing_id = '20000000-0000-4000-8000-000000000006';
  `);
    const multipleJa = previewCollectionImport(connection, csv);
    expect(multipleJa.rows[0]).toMatchObject({ state: "invalid" });
    connection.sqlite.exec(`
      UPDATE printings SET oracle_id = NULL, oracle_id_state = 'unknown', oracle_id_reason = 'authored'
      WHERE printing_id = '20000000-0000-4000-8000-000000000004';
    `);
    expect(previewCollectionImport(connection, csv).rows[0]).toMatchObject({ state: "invalid" });
  });

  it("manabox-v3: explicit correction to 001 warns; correction to 004 stays invalid", async () => {
    addEnglishReference(connection, "20000000-0000-4000-8000-000000000004");
    const fixture = await readFile(manaBoxFixturePath, "utf8");
    const csv = fixture.replace("20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000004");

    const to001 = previewCollectionImport(connection, csv, {
      corrections: [
        {
          rowNumber: 2,
          printingId: "20000000-0000-4000-8000-000000000001",
        },
      ],
    });
    expect(to001).toMatchObject({
      state: "needs-review",
      rows: [
        {
          state: "matched",
          correction: { rowNumber: 2, printingId: "20000000-0000-4000-8000-000000000001" },
          resolution: { printingId: "20000000-0000-4000-8000-000000000001" },
          issues: [
            expect.objectContaining({
              code: "explicit-printing-correction",
              severity: "warning",
            }),
          ],
        },
        { state: "matched" },
      ],
    });

    const to004 = previewCollectionImport(connection, csv, {
      corrections: [
        {
          rowNumber: 2,
          printingId: "20000000-0000-4000-8000-000000000004",
        },
      ],
    });
    expect(to004.rows[0]).toMatchObject({ state: "invalid" });
  });

  it("auto-detects and fully resolves the synthetic ManaBox export", async () => {
    const preview = previewCollectionImport(connection, await readFile(manaBoxFixturePath, "utf8"));
    expect(preview).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-v3",
      contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      state: "ready",
      summary: {
        sourceRows: 2,
        parsedQuantity: 3,
        matchedRows: 2,
        matchedQuantity: 3,
        ambiguousRows: 0,
        unresolvedRows: 0,
        invalidRows: 0,
        reviewQuantity: 0,
      },
      rows: [
        {
          state: "matched",
          resolution: {
            state: "matched",
            oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
            printingId: "20000000-0000-4000-8000-000000000001",
          },
        },
        { state: "matched", resolution: { state: "matched" } },
      ],
    });
  });

  it("previews four same-printing Signed/Proxy rows as independent matched lots", async () => {
    const preview = previewCollectionImport(connection, await readFile(manaBoxFlagsFixturePath, "utf8"));
    expect(preview).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-v3",
      state: "ready",
      summary: {
        sourceRows: 4,
        parsedQuantity: 4,
        matchedRows: 4,
        matchedQuantity: 4,
        ambiguousRows: 0,
        unresolvedRows: 0,
        invalidRows: 0,
        reviewQuantity: 0,
      },
    });
    expect(preview.issues).toEqual([]);
    expect(
      preview.rows.map((row) => ({
        state: row.state,
        printingId: row.resolution?.state === "matched" ? row.resolution.printingId : undefined,
        signed: row.value?.signed,
        proxy: row.value?.proxy,
        rawSigned: row.raw.signed,
        rawProxy: row.raw.proxy,
      })),
    ).toEqual([
      {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000002",
        signed: false,
        proxy: false,
        rawSigned: "false",
        rawProxy: "false",
      },
      {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000002",
        signed: true,
        proxy: false,
        rawSigned: "true",
        rawProxy: "false",
      },
      {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000002",
        signed: false,
        proxy: true,
        rawSigned: "false",
        rawProxy: "true",
      },
      {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000002",
        signed: true,
        proxy: true,
        rawSigned: "true",
        rawProxy: "true",
      },
    ]);
  });

  it("resolves name-only rows to a sourced default printing without inventing lot details", () => {
    const nameOnly = previewCollectionImport(connection, "quantity,name\n3,Fixture Dusk\n");
    expect(nameOnly.rows[0]).toMatchObject({
      state: "matched",
      raw: { quantity: "3", name: "Fixture Dusk" },
      value: { quantity: 3, name: "Fixture Dusk" },
      resolution: {
        state: "matched",
        oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
        printingId: "20000000-0000-4000-8000-000000000002",
        defaultPrinting: {
          state: "selected",
          policy: "catalog-representative-v1",
          requestedLanguage: "en",
          languageDefaulted: true,
          printingId: "20000000-0000-4000-8000-000000000002",
          setCode: "tst",
          collectorNumber: "002a",
          language: "en",
        },
      },
    });
    expect(nameOnly.rows[0]!.value).toEqual({ quantity: 3, name: "Fixture Dusk" });
    expect(nameOnly.sourceContentSha256).toBe(
      createHash("sha256").update("quantity,name\n3,Fixture Dusk\n", "utf8").digest("hex"),
    );
    expect(nameOnly.contentSha256).toBe(nameOnly.sourceContentSha256);
    expect(previewCollectionImport(connection, "quantity,name\n3,Fixture Dusk\n")).toEqual(nameOnly);

    const exactPrinting = previewCollectionImport(
      connection,
      "quantity,name,set_code,collector_number,language,finish\n" + "1,Fixture Dusk,TST,001★,ja,foil\n",
    );
    expect(exactPrinting.rows[0]).toMatchObject({
      state: "matched",
      resolution: {
        printingId: "20000000-0000-4000-8000-000000000001",
      },
    });
    expect(exactPrinting.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");

    connection.sqlite
      .prepare("UPDATE printings SET language = 'en' WHERE printing_id = ?")
      .run("20000000-0000-4000-8000-000000000001");
    const afterCatalogChange = previewCollectionImport(connection, "quantity,name\n3,Fixture Dusk\n");
    expect(afterCatalogChange.rows[0]!.resolution).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000001",
    });
    expect(afterCatalogChange.sourceContentSha256).toBe(nameOnly.sourceContentSha256);
    expect(afterCatalogChange.contentSha256).toBe(nameOnly.contentSha256);
  });

  it("uses the single English printing for set and number without a language and keeps all candidates otherwise", () => {
    const addLanguageCopy = (printingId: string, language: string, collectorNumber: string) => {
      connection.sqlite.exec(`
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, released_at_reason,
          games_json, schema_version, source_snapshot_id
        ) SELECT
          '${printingId}', oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          '${collectorNumber}', '${language}', released_at, released_at_state, released_at_reason,
          games_json, schema_version, source_snapshot_id
        FROM printings WHERE printing_id = '20000000-0000-4000-8000-000000000001';
        INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
        SELECT '${printingId}', name, normalized_name, '${language}', source_snapshot_id
        FROM printing_name_aliases WHERE printing_id = '20000000-0000-4000-8000-000000000001';
        INSERT INTO printing_finishes (printing_id, finish)
        SELECT '${printingId}', finish FROM printing_finishes WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      `);
    };
    addLanguageCopy("20000000-0000-4000-8000-000000000004", "en", "001★");
    const header = "quantity,name,set_code,collector_number";
    const noLanguage = previewCollectionImport(connection, `${header}\n1,Fixture Dawn // Fixture Dusk,TST,001★\n`);
    expect(noLanguage.rows[0]).toMatchObject({
      state: "matched",
      raw: { quantity: "1", name: "Fixture Dawn // Fixture Dusk", set_code: "TST", collector_number: "001★" },
      value: { quantity: 1, name: "Fixture Dawn // Fixture Dusk", setCode: "tst", collectorNumber: "001★" },
      resolution: {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000004",
      },
    });
    expect(noLanguage.rows[0]!.value).not.toHaveProperty("language");
    for (const [language, printingId] of [
      ["ja", "20000000-0000-4000-8000-000000000001"],
      ["en", "20000000-0000-4000-8000-000000000004"],
    ] as const) {
      const supplied = previewCollectionImport(
        connection,
        `${header},language\n1,Fixture Dawn // Fixture Dusk,TST,001★,${language}\n`,
      );
      expect(supplied.rows[0]).toMatchObject({
        state: "matched",
        value: { language },
        resolution: { state: "matched", printingId },
      });
    }

    addLanguageCopy("20000000-0000-4000-8000-000000000005", "ja", "009★");
    addLanguageCopy("20000000-0000-4000-8000-000000000006", "fr", "009★");
    const onlyNonEnglish = previewCollectionImport(connection, `${header}\n1,Fixture Dawn // Fixture Dusk,TST,009★\n`);
    expect(onlyNonEnglish.rows[0]).toMatchObject({
      state: "ambiguous",
      resolution: {
        state: "ambiguous",
        reason: "printing-details-match-multiple-printings",
      },
    });
    const nonEnglishResolution = onlyNonEnglish.rows[0]!.resolution;
    expect(nonEnglishResolution?.state).toBe("ambiguous");
    if (nonEnglishResolution?.state === "ambiguous") {
      expect(nonEnglishResolution.candidates.map((candidate) => candidate.printingId)).toEqual([
        "20000000-0000-4000-8000-000000000006",
        "20000000-0000-4000-8000-000000000005",
      ]);
    }

    addLanguageCopy("20000000-0000-4000-8000-000000000007", "en", "010★");
    addLanguageCopy("20000000-0000-4000-8000-000000000008", "en", "010★");
    const twoEnglish = previewCollectionImport(connection, `${header}\n1,Fixture Dawn // Fixture Dusk,TST,010★\n`);
    const twoEnglishResolution = twoEnglish.rows[0]!.resolution;
    expect(twoEnglishResolution?.state).toBe("ambiguous");
    if (twoEnglishResolution?.state === "ambiguous") {
      expect(twoEnglishResolution.candidates.map((candidate) => candidate.printingId)).toEqual([
        "20000000-0000-4000-8000-000000000007",
        "20000000-0000-4000-8000-000000000008",
      ]);
    }
  });

  it("keeps incomplete printing references explicit without inventing a default", () => {
    const setOnlyCsv = "quantity,name,set_code\n2,Fixture Dusk,zzz\n";
    const setOnly = previewCollectionImport(connection, setOnlyCsv);
    expect(setOnly).toMatchObject({
      state: "needs-review",
      rows: [
        {
          state: "matched",
          raw: { quantity: "2", name: "Fixture Dusk", set_code: "zzz" },
          value: { quantity: 2, name: "Fixture Dusk", setCode: "zzz" },
          issues: [expect.objectContaining({ code: "incomplete-printing-reference", severity: "warning" })],
          resolution: {
            state: "matched",
            oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
          },
        },
      ],
    });
    expect(setOnly.rows[0]!.resolution).not.toHaveProperty("printingId");
    expect(setOnly.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");
    expect(setOnly.sourceContentSha256).toBe(createHash("sha256").update(setOnlyCsv, "utf8").digest("hex"));
    expect(setOnly.contentSha256).toBe(setOnly.sourceContentSha256);

    const collectorOnlyCsv = "quantity,name,collector_number\n3,Fixture Dusk,999\n";
    const collectorOnly = previewCollectionImport(connection, collectorOnlyCsv);
    expect(collectorOnly).toMatchObject({
      state: "needs-review",
      rows: [
        {
          state: "matched",
          raw: { quantity: "3", name: "Fixture Dusk", collector_number: "999" },
          value: { quantity: 3, name: "Fixture Dusk", collectorNumber: "999" },
          issues: [expect.objectContaining({ code: "incomplete-printing-reference", severity: "warning" })],
          resolution: {
            state: "matched",
            oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
          },
        },
      ],
    });
    expect(collectorOnly.rows[0]!.resolution).not.toHaveProperty("printingId");
    expect(collectorOnly.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");
    expect(collectorOnly.sourceContentSha256).toBe(createHash("sha256").update(collectorOnlyCsv, "utf8").digest("hex"));
    expect(collectorOnly.contentSha256).toBe(collectorOnly.sourceContentSha256);
  });

  it("validates partial printing hints against a printed-name exact printing", () => {
    const alias = "フィクスチャーの夜明け";
    const unconstrained = previewCollectionImport(connection, `quantity,name\n1,${alias}\n`);
    expect(unconstrained.rows[0]).toMatchObject({
      state: "matched",
      raw: { quantity: "1", name: alias },
      value: { quantity: 1, name: alias },
      resolution: {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000001",
      },
    });
    expect(unconstrained.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");
    expect(unconstrained.rows[0]!.issues).toEqual([]);

    const setConflictCsv = `quantity,name,set_code\n2,${alias},zzz\n`;
    const setConflict = previewCollectionImport(connection, setConflictCsv);
    expect(setConflict.rows[0]).toMatchObject({
      state: "invalid",
      raw: { quantity: "2", name: alias, set_code: "zzz" },
      value: { quantity: 2, name: alias, setCode: "zzz" },
      issues: [
        expect.objectContaining({ code: "incomplete-printing-reference", severity: "warning" }),
        expect.objectContaining({ code: "printing-detail-conflict", severity: "error" }),
      ],
      resolution: {
        state: "invalid",
        reason: "printing-detail-conflict",
        detail: expect.stringContaining('set code "zzz"'),
      },
    });
    expect(setConflict.sourceContentSha256).toBe(createHash("sha256").update(setConflictCsv, "utf8").digest("hex"));
    expect(setConflict.contentSha256).toBe(setConflict.sourceContentSha256);

    const collectorConflictCsv = `quantity,name,collector_number\n3,${alias},999\n`;
    const collectorConflict = previewCollectionImport(connection, collectorConflictCsv);
    expect(collectorConflict.rows[0]).toMatchObject({
      state: "invalid",
      raw: { quantity: "3", name: alias, collector_number: "999" },
      value: { quantity: 3, name: alias, collectorNumber: "999" },
      issues: [
        expect.objectContaining({ code: "incomplete-printing-reference", severity: "warning" }),
        expect.objectContaining({ code: "printing-detail-conflict", severity: "error" }),
      ],
      resolution: {
        state: "invalid",
        reason: "printing-detail-conflict",
        detail: expect.stringContaining('collector number "999"'),
      },
    });
    expect(collectorConflict.sourceContentSha256).toBe(
      createHash("sha256").update(collectorConflictCsv, "utf8").digest("hex"),
    );
    expect(collectorConflict.contentSha256).toBe(collectorConflict.sourceContentSha256);

    const compatibleSetCsv = `quantity,name,set_code\n1,${alias},TST\n`;
    const compatibleSet = previewCollectionImport(connection, compatibleSetCsv);
    expect(compatibleSet.rows[0]).toMatchObject({
      state: "matched",
      raw: { quantity: "1", name: alias, set_code: "TST" },
      value: { quantity: 1, name: alias, setCode: "tst" },
      issues: [expect.objectContaining({ code: "incomplete-printing-reference", severity: "warning" })],
      resolution: {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000001",
      },
    });
    expect(compatibleSet.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");

    const compatibleCollectorCsv = `quantity,name,collector_number\n1,${alias},001★\n`;
    const compatibleCollector = previewCollectionImport(connection, compatibleCollectorCsv);
    expect(compatibleCollector.rows[0]).toMatchObject({
      state: "matched",
      raw: { quantity: "1", name: alias, collector_number: "001★" },
      value: { quantity: 1, name: alias, collectorNumber: "001★" },
      issues: [expect.objectContaining({ code: "incomplete-printing-reference", severity: "warning" })],
      resolution: {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000001",
      },
    });
    expect(compatibleCollector.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");
  });

  it("honors explicit language and finish for default selection without filling lot values", () => {
    const japanese = previewCollectionImport(connection, "quantity,name,language,finish\n2,Fixture Dusk,ja,foil\n");
    expect(japanese.rows[0]).toMatchObject({
      state: "matched",
      value: { quantity: 2, name: "Fixture Dusk", language: "ja", finish: "foil" },
      resolution: {
        printingId: "20000000-0000-4000-8000-000000000001",
        defaultPrinting: {
          state: "selected",
          requestedLanguage: "ja",
          languageDefaulted: false,
          printingId: "20000000-0000-4000-8000-000000000001",
          language: "ja",
        },
      },
    });

    const unsupportedLanguage = previewCollectionImport(connection, "quantity,name,language\n1,Fixture Dusk,ko\n");
    expect(unsupportedLanguage.rows[0]).toMatchObject({
      state: "matched",
      resolution: {
        state: "matched",
        oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
        defaultPrinting: {
          state: "unavailable",
          reason: "language-not-supported",
          requestedLanguage: "ko",
          languageDefaulted: false,
        },
      },
    });
    expect(unsupportedLanguage.rows[0]!.resolution).not.toHaveProperty("printingId");
    expect(unsupportedLanguage.rows[0]!.value).toEqual({ quantity: 1, name: "Fixture Dusk", language: "ko" });

    const unsupportedFinish = previewCollectionImport(connection, "quantity,name,finish\n1,Fixture Dusk,foil\n");
    expect(unsupportedFinish.rows[0]).toMatchObject({
      state: "matched",
      resolution: {
        defaultPrinting: {
          state: "unavailable",
          reason: "finish-not-supported",
          requestedLanguage: "en",
          languageDefaulted: true,
          requestedFinish: "foil",
        },
      },
    });
    expect(unsupportedFinish.rows[0]!.resolution).not.toHaveProperty("printingId");
    expect(unsupportedFinish.rows[0]!.value).toEqual({ quantity: 1, name: "Fixture Dusk", finish: "foil" });

    const printedNameConflict = previewCollectionImport(
      connection,
      "quantity,name,language\n1,フィクスチャーの夜明け,en\n",
    );
    expect(printedNameConflict.rows[0]).toMatchObject({
      state: "invalid",
      resolution: {
        state: "invalid",
        reason: "printing-detail-conflict",
      },
    });
  });

  it("stores a digital-only card's default printing and keeps no-eligible selection explicit", () => {
    const source = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'normal', '[]', 1, ?)
    `)
      .run("10000000-0000-4000-8000-000000000020", "Digital Only Fixture", source.id);
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'primary', -1, ?, ?, ?)
    `)
      .run("10000000-0000-4000-8000-000000000020", "Digital Only Fixture", "digital only fixture", source.id);
    connection.sqlite
      .prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000020', '10000000-0000-4000-8000-000000000020',
        'known', NULL, 'Digital Only Fixture', 'dig', 'Digital Set', '001', 'en',
        '2020-01-01', 'known', NULL, '["mtgo"]', 1, ?
      )
    `)
      .run(source.id);
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
      .run("20000000-0000-4000-8000-000000000020");

    expect(previewCollectionImport(connection, "quantity,name\n1,Digital Only Fixture\n").rows[0]).toMatchObject({
      state: "matched",
      resolution: {
        state: "matched",
        printingId: "20000000-0000-4000-8000-000000000020",
        defaultPrinting: { state: "selected", setCode: "dig", collectorNumber: "001" },
      },
    });

    connection.sqlite.exec(`
      DELETE FROM printing_finishes WHERE printing_id = '20000000-0000-4000-8000-000000000020';
      DELETE FROM printings WHERE printing_id = '20000000-0000-4000-8000-000000000020';
    `);
    const preview = previewCollectionImport(connection, "quantity,name\n1,Digital Only Fixture\n");
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      resolution: {
        state: "matched",
        oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000020" },
        defaultPrinting: {
          state: "unavailable",
          reason: "no-eligible-printing",
          requestedLanguage: "en",
          languageDefaulted: true,
        },
      },
    });
    expect(preview.rows[0]!.resolution).not.toHaveProperty("printingId");
  });

  it("prefers an exact punctuated canonical collection name before normalized ambiguity", () => {
    const source = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'normal', '[]', 1, ?)
    `)
      .run("10000000-0000-4000-8000-000000000010", "Rampant Growth", source.id);
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'normal', '[]', 1, ?)
    `)
      .run("10000000-0000-4000-8000-000000000011", "Rampant, Growth", source.id);
    const insertAlias = connection.sqlite.prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'primary', -1, ?, 'rampant growth', ?)
    `);
    insertAlias.run("10000000-0000-4000-8000-000000000010", "Rampant Growth", source.id);
    insertAlias.run("10000000-0000-4000-8000-000000000011", "Rampant, Growth", source.id);

    const preview = previewCollectionImport(connection, "quantity,name\n1,Rampant Growth\n");
    expect(preview).toMatchObject({
      state: "ready",
      summary: { matchedRows: 1, ambiguousRows: 0, reviewQuantity: 0 },
      rows: [
        {
          state: "matched",
          resolution: {
            state: "matched",
            oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000010" },
            canonicalName: "Rampant Growth",
          },
        },
      ],
    });
    expect(preview.rows[0]?.resolution).not.toHaveProperty("printingId");
  });

  it("keeps unresolved cards and printing-detail conflicts in the review totals", () => {
    const preview = previewCollectionImport(
      connection,
      "quantity,name,scryfall_id,set_code\n" +
        "1,Missing Fixture,,\n" +
        "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001,wrong\n",
    );
    expect(preview).toMatchObject({
      state: "needs-review",
      summary: {
        sourceRows: 2,
        parsedQuantity: 2,
        matchedRows: 0,
        unresolvedRows: 1,
        invalidRows: 1,
        reviewQuantity: 2,
      },
      rows: [
        { state: "unresolved", resolution: { reason: "name-not-found" } },
        {
          state: "invalid",
          resolution: { reason: "printing-detail-conflict" },
          issues: expect.arrayContaining([expect.objectContaining({ code: "printing-detail-conflict" })]),
        },
      ],
    });
  });

  it("offers a compatible printing and records an explicit row correction", () => {
    connection.sqlite.exec(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) SELECT
        '20000000-0000-4000-8000-000000000004', oracle_id, oracle_id_state,
        oracle_id_reason, name, set_code, set_name, collector_number, 'en', released_at,
        released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
      FROM printings WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      INSERT INTO printing_name_aliases (
        printing_id, name, normalized_name, language, source_snapshot_id
      ) SELECT
        '20000000-0000-4000-8000-000000000004', name, normalized_name, 'en', source_snapshot_id
      FROM printing_name_aliases WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('20000000-0000-4000-8000-000000000004', 'nonfoil');
    `);
    const input =
      "quantity,name,scryfall_id,set_code,collector_number,language,finish\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000004,TST,001★,ja,nonfoil\n";
    const conflicted = previewCollectionImport(connection, input);
    expect(conflicted.rows[0]).toMatchObject({
      state: "invalid",
      resolution: {
        reason: "printing-detail-conflict",
        candidates: [
          expect.objectContaining({
            printingId: "20000000-0000-4000-8000-000000000001",
            language: "ja",
          }),
        ],
      },
    });

    const corrected = previewCollectionImport(connection, input, {
      corrections: [
        {
          rowNumber: 2,
          printingId: "20000000-0000-4000-8000-000000000001",
        },
      ],
    });
    expect(corrected).toMatchObject({
      state: "needs-review",
      sourceContentSha256: conflicted.sourceContentSha256,
      summary: { matchedRows: 1, matchedQuantity: 1, invalidRows: 0, reviewQuantity: 0 },
      rows: [
        {
          state: "matched",
          correction: {
            rowNumber: 2,
            printingId: "20000000-0000-4000-8000-000000000001",
          },
          resolution: {
            state: "matched",
            printingId: "20000000-0000-4000-8000-000000000001",
          },
          issues: [expect.objectContaining({ code: "explicit-printing-correction", severity: "warning" })],
        },
      ],
    });
    expect(corrected.contentSha256).not.toBe(corrected.sourceContentSha256);
  });

  it("preserves genuine name ambiguity for manual review", () => {
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) SELECT
        '10000000-0000-4000-8000-000000000002', 'Other Fixture', 'normal', '[]', 1, id
      FROM source_snapshots WHERE status = 'active';
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) SELECT
        '10000000-0000-4000-8000-000000000002', 'primary', -1,
        'Fixture Dawn // Fixture Dusk', 'fixture dawn fixture dusk', id
      FROM source_snapshots WHERE status = 'active';
    `);
    const preview = previewCollectionImport(connection, "quantity,name\n3,Fixture Dawn // Fixture Dusk\n");
    expect(preview).toMatchObject({
      state: "needs-review",
      summary: { ambiguousRows: 1, reviewQuantity: 3 },
      rows: [
        {
          state: "ambiguous",
          resolution: {
            state: "ambiguous",
            candidates: expect.arrayContaining([
              expect.objectContaining({ oracleId: "10000000-0000-4000-8000-000000000001" }),
              expect.objectContaining({ oracleId: "10000000-0000-4000-8000-000000000002" }),
            ]),
          },
        },
      ],
    });
    expect(preview.rows[0]!.resolution).not.toHaveProperty("defaultPrinting");
  });
});

function seedPreviewComponent(
  path: string,
  sources: Array<{ id: string; status: string }>,
  cards: Array<{ oracleId: string; name: string; sourceId: string }>,
): void {
  const connection = openDatabase(path);
  try {
    migrateDatabase(connection);
    const insertSource = connection.sqlite.prepare(
      `INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (?, 'fixture', 'all-cards', '2026-11-07T00:00:00.000Z', 'known', NULL,
        '2026-11-07T00:00:01.000Z', ?, 'fixture-v1', ?)`,
    );
    for (const source of sources) insertSource.run(source.id, "c".repeat(64), source.status);
    const insertOracle = connection.sqlite.prepare(
      "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, ?, 'normal', '[]', 1, ?)",
    );
    const insertAlias = connection.sqlite.prepare(
      "INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES (?, 'primary', -1, ?, ?, ?)",
    );
    for (const card of cards) {
      insertOracle.run(card.oracleId, card.name, card.sourceId);
      insertAlias.run(card.oracleId, card.name, normalizeCatalogName(card.name), card.sourceId);
    }
  } finally {
    connection.close();
  }
}

function bulkItem(compressedSize: number): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000007",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}

function addEnglishReference(
  connection: DatabaseConnection,
  printingId: string,
  sourcePrintingId = "20000000-0000-4000-8000-000000000001",
): void {
  connection.sqlite.exec(`
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at, released_at_state, released_at_reason,
      games_json, schema_version, source_snapshot_id
    ) SELECT
      '${printingId}', oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, 'en', released_at, released_at_state, released_at_reason,
      games_json, schema_version, source_snapshot_id
    FROM printings WHERE printing_id = '${sourcePrintingId}';

    INSERT INTO printing_name_aliases (
      printing_id, name, normalized_name, language, source_snapshot_id
    ) SELECT
      '${printingId}', name, normalized_name, 'en', source_snapshot_id
    FROM printing_name_aliases WHERE printing_id = '${sourcePrintingId}';

    INSERT INTO printing_finishes (printing_id, finish)
    SELECT '${printingId}', finish
    FROM printing_finishes WHERE printing_id = '${sourcePrintingId}';
  `);
}
