import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCatalogCardNames, migrateDatabase, openDatabase } from "@mtg-tool/data";
import { neutralSocialPolicy } from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { readDeckArt } from "./decks.js";

let app: FastifyInstance | undefined;
const directories: string[] = [];
afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const SNAPSHOT = "30000000-0000-4000-8000-000000000001";
const CARDS = 100;
const id = (kind: number, n: number, variant = 0) =>
  `${kind}0000000-0000-4000-8000-${String(n * 10 + variant).padStart(12, "0")}`;
const name = (n: number) => `Card ${String(n).padStart(3, "0")}`;
// Per card: aaa (2020) and bbb (2024) have images; ccc (2026) is paper with no image; ddd (2027) is Spanish.
const SETS = [
  ["aaa", "2020-01-01", "en", true],
  ["bbb", "2024-01-01", "en", true],
  ["ccc", "2026-01-01", "en", false],
  ["ddd", "2027-01-01", "es", true],
] as const;

function seed(databasePath: string) {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES ('${SNAPSHOT}', 'scryfall',
      'all_cards', '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
    const oracle = connection.sqlite.prepare(
      "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, ?, 'normal', '[]', 1, ?)",
    );
    const alias = connection.sqlite.prepare(
      "INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES (?, 'primary', -1, ?, ?, ?)",
    );
    const printing =
      connection.sqlite.prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code,
      set_name, collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
      VALUES (?, ?, 'known', ?, ?, ?, ?, ?, ?, 'known', '["paper"]', 1, ?)`);
    const printingAlias = connection.sqlite.prepare(
      "INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id) VALUES (?, ?, ?, ?, ?)",
    );
    const image =
      connection.sqlite.prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri,
      small_uri_state, normal_uri, normal_uri_state, source_snapshot_id) VALUES (?, ?, 'highres_scan', 'https://x/s.jpg', 'known', 'https://x/n.jpg', 'known', ?)`);
    connection.sqlite.exec("BEGIN");
    for (let n = 0; n < CARDS; n++) {
      oracle.run(id(1, n), name(n), SNAPSHOT);
      alias.run(id(1, n), name(n), name(n).toLowerCase(), SNAPSHOT);
      SETS.forEach(([set, released, language, hasImage], variant) => {
        const printingId = id(2, n, variant);
        printing.run(
          printingId,
          id(1, n),
          name(n),
          set,
          set.toUpperCase(),
          String(n).padStart(3, "0"),
          language,
          released,
          SNAPSHOT,
        );
        printingAlias.run(printingId, name(n), name(n).toLowerCase(), language, SNAPSHOT);
        // Card 0's bbb printing is two-faced: the whole-card image (-1) still wins over face 0.
        if (hasImage)
          for (const face of n === 0 && set === "bbb" ? [0, -1] : [-1]) image.run(printingId, face, SNAPSHOT);
      });
    }
    connection.sqlite.exec("COMMIT");
  } finally {
    connection.close();
  }
}

// The pre-#810 per-entry statement, kept here as the reference the batched read must equal.
function referenceArt(databasePath: string, oracleId: string, exactPrintingId?: string) {
  const connection = openDatabase(databasePath);
  try {
    return connection.sqlite
      .prepare(`
        WITH selected_printings AS MATERIALIZED (
          SELECT * FROM printings p WHERE p.oracle_id = ? AND instr(p.games_json, '"paper"') > 0
            ${exactPrintingId ? "AND p.printing_id = ?" : "AND p.language = 'en'"}
        ), selected_images AS MATERIALIZED (
          SELECT * FROM printing_images WHERE printing_id IN (SELECT printing_id FROM selected_printings)
            AND ((small_uri_state = 'known' AND small_uri IS NOT NULL) OR (normal_uri_state = 'known' AND normal_uri IS NOT NULL))
        )
        SELECT p.printing_id, p.set_code, p.collector_number, image.face_index
        FROM selected_printings p
        JOIN source_snapshots source ON source.id = p.source_snapshot_id AND source.status = 'active'
        JOIN selected_images image ON image.printing_id = p.printing_id
        ORDER BY CASE WHEN image.face_index = -1 THEN 0 ELSE image.face_index + 1 END,
          p.released_at DESC, p.set_code COLLATE NOCASE, p.collector_number COLLATE NOCASE, p.printing_id
        LIMIT 1`)
      .get(...(exactPrintingId ? [oracleId, exactPrintingId] : [oracleId]));
  } finally {
    connection.close();
  }
}

describe("deck facts art and plain-text printing lines (#810)", () => {
  it("names the same art as the per-entry reads for 96 no-printing entries, and imports (SET) number exactly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-facts-art-"));
    directories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seed(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const post = (url: string, payload: object) => app!.inject({ method: "POST", url, headers, payload });

    // 96 no-printing lines, then exact AAA (older), BBB (newest) and CCC (no image), then one more plain line.
    const lines = Array.from({ length: 96 }, (_, n) => `1 ${name(n)}`);
    lines.push(`1 ${name(96)} (AAA) 096`, `1 ${name(97)} (BBB) 097`, `1 ${name(98)} (CCC) 098`, `1 ${name(99)}`);
    const text = lines.join("\n");
    const preview = (await post("/api/decks/import/preview", { text })).json();
    expect(preview.state).toBe("ready");
    expect(preview.rows[96]).toMatchObject({ state: "matched", value: { name: name(96) } });

    // An unknown printing is a review problem and never part of the card name.
    const bad = (await post("/api/decks/import/preview", { text: `1 ${name(0)} (ZZZ) 999` })).json();
    expect(bad.state).toBe("needs-review");
    expect(bad.rows[0]).toMatchObject({
      state: "unresolved",
      value: { name: name(0) },
      resolution: { reason: "printing-reference-not-found" },
    });

    const created = await post("/api/decks/import/apply", {
      text,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: preview.expectedCatalogSnapshotId,
      title: "Art fixture",
      notes: "",
      preferences: preferences(),
      choices: [],
    });
    expect(created.statusCode, created.body).toBe(201);
    const { deckId, version } = created.json().document;
    const printed = version.entries.filter(
      (entry: { printing: { state: string } }) => entry.printing.state === "printing",
    );
    expect(printed.map((entry: { name: string }) => entry.name)).toEqual([name(96), name(97), name(98)]);

    const started = performance.now();
    const response = await app.inject({
      url: `/api/decks/${deckId}/versions/${version.versionId}/facts`,
      headers: { host },
    });
    const elapsed = performance.now() - started;
    expect(response.statusCode, response.body).toBe(200);
    if (process.env.DECK_FACTS_TIMING) process.stdout.write(`deck facts ${CARDS} entries: ${elapsed.toFixed(1)} ms\n`);
    const facts = response.json().facts as Array<{ entryId: string; art: Record<string, unknown> }>;
    expect(facts).toHaveLength(CARDS);
    for (const [index, entry] of version.entries.entries()) {
      const expected = referenceArt(
        databasePath,
        entry.identity.oracleId,
        entry.printing.state === "printing" ? entry.printing.printingId : undefined,
      ) as { printing_id: string; set_code: string; collector_number: string; face_index: number } | undefined;
      expect(facts[index]!.entryId).toBe(entry.entryId);
      if (!expected) {
        expect(facts[index]!.art).toEqual({ state: "unknown", reason: "not-in-source" });
        continue;
      }
      expect(facts[index]!.art).toMatchObject({
        state: "known",
        printingId: expected.printing_id,
        setCode: expected.set_code,
        collectorNumber: expected.collector_number,
        faceIndex: expected.face_index,
        previewKind: entry.printing.state === "printing" ? "assigned" : "illustrative",
      });
    }
    // The documented default: the newest English paper printing that has an image (not ccc: no image, not ddd: Spanish).
    expect(facts[0]!.art).toMatchObject({ setCode: "bbb", faceIndex: -1, previewKind: "illustrative" });
    expect(facts[96]!.art).toMatchObject({ setCode: "aaa", previewKind: "assigned" });
    // CCC has no image: an exact entry with no art is unknown, never swapped for another printing.
    expect(facts[98]!.art).toEqual({ state: "unknown", reason: "not-in-source" });
  });
});

describe("deck art prefers sharp pictures (#2007)", () => {
  it("picks the Cards tab's printing for every card and keeps an exact low-resolution printing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-art-sharp-"));
    directories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seed(databasePath);
    const connection = openDatabase(databasePath);
    try {
      // Card 1's oldest printing (aaa) and card 2's newest one (bbb) are soft; both of card 3's are.
      const soften = connection.sqlite.prepare(
        "UPDATE printing_images SET image_status = 'lowres' WHERE printing_id = ?",
      );
      for (const printingId of [id(2, 1, 0), id(2, 2, 1), id(2, 3, 0), id(2, 3, 1)]) soften.run(printingId);
      const cards = listCatalogCardNames(connection, { limit: CARDS }).cards;
      expect(cards).toHaveLength(CARDS);
      const oracleIds = cards.map((card) => card.oracleId);
      const cardsTab = readDeckArt(connection, "cards-tab", oracleIds);
      expect(oracleIds.map((oracleId) => cardsTab.get(oracleId)?.printing_id)).toEqual(
        cards.map((card) => card.printingId),
      );
      expect(cardsTab.get(id(1, 1))?.set_code).toBe("bbb");
      expect(cardsTab.get(id(1, 3))?.set_code).toBe("aaa");
      const newest = readDeckArt(connection, "newest", oracleIds);
      expect(newest.get(id(1, 2))?.set_code).toBe("aaa");
      expect(newest.get(id(1, 3))?.set_code).toBe("bbb");
      expect(readDeckArt(connection, "exact", [id(2, 1, 0)]).get(id(2, 1, 0))?.set_code).toBe("aaa");
    } finally {
      connection.close();
    }
  });
});

function preferences() {
  const unknown = { state: "unknown", reason: "not-provided" } as const;
  return {
    schemaVersion: 1,
    budget: unknown,
    collectionMode: { state: "known", value: "owned-only" },
    availability: { state: "known", value: "preserve-assembled" },
    strategy: unknown,
    normalizedStrategyTags: unknown,
    powerIntent: unknown,
    complexity: unknown,
    proxies: { state: "known", value: "disallow" },
    infiniteCombos: unknown,
    tutors: unknown,
    reservedList: unknown,
    protectedCards: [],
    dislikedCards: [],
    printingChoices: {
      gameMedium: "paper",
      preferredLanguages: { state: "known", value: ["en"] },
      allowedFinishes: unknown,
      conditions: unknown,
    },
    socialPolicy: neutralSocialPolicy(),
  };
}
