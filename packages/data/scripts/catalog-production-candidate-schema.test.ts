import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sourceSnapshotRefSchema } from "@mtg-tool/shared";
import { openDatabase } from "../src/database.js";
import { experimentalStagingPrimitives as staging } from "../src/catalog-staging.js";
import { normalizeScryfallCard } from "../src/scryfall-normalize.js";
import { normalizeScryfallCommanderCatalogFacts } from "../src/commander-catalog-normalize.js";
import { SCRYFALL_CATALOG_SOURCE_SCHEMA } from "../src/catalog-source.js";
import { legacyCatalogTables } from "../src/catalog-legacy-component.js";
import { assertProductionCandidateSchema, checkProductionCandidate, installProductionCandidateSchema, inspectProductionCandidate } from "./catalog-production-candidate-schema.js";
import { catalogDigestsParallel, catalogDigestsSerial } from "../src/catalog-production-table-digests.js";
import { immutableCatalogUri } from "../src/catalog-verified-files.js";

const source = sourceSnapshotRefSchema.parse({schemaVersion: 1, snapshotId: "40000000-0000-4000-8000-000000000001",
  provider: "scryfall", feed: "all_cards", providerUpdatedAt: {state: "known", value: "2026-10-01T00:00:00.000Z"},
  retrievedAt: "2026-10-01T00:00:00.000Z", contentSha256: "a".repeat(64), sourceSchema: SCRYFALL_CATALOG_SOURCE_SCHEMA});
const raw = readFileSync(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map(line => JSON.parse(line) as unknown);

describe("independent production candidate schema", () => {
  it("contains only the thirteen catalog tables and independent version metadata", () => {
    const connection = openDatabase(":memory:");
    try {
      installProductionCandidateSchema(connection, false);
      expect(assertProductionCandidateSchema(connection, false)).toMatch(/^[a-f0-9]{64}$/u);
      expect((connection.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name: string}[])
        .map(row => row.name).sort()).toEqual([...legacyCatalogTables, "catalog_candidate_schema"].sort());
      expect(() => installProductionCandidateSchema(connection, false)).toThrow(/empty/u);
    } finally { connection.close(); }
  });
  it("keeps the frozen version 1 shape verifiable and adds flavor columns in version 2 and printing kinds in version 3", () => {
    const columns = (version: 1 | 2 | 3) => {
      const connection = openDatabase(":memory:");
      try {
        installProductionCandidateSchema(connection, false, version);
        expect(assertProductionCandidateSchema(connection, false)).toMatch(/^[a-f0-9]{64}$/u);
        const names = (table: string) =>
          (connection.sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name);
        return { printings: names("printings"), aliases: names("printing_name_aliases") };
      } finally { connection.close(); }
    };
    const [v1, v2, v3] = [columns(1), columns(2), columns(3)];
    expect(v1.printings).not.toContain("flavor_name");
    expect(v1.aliases).not.toContain("alias_kind");
    expect(v2.printings).toContain("flavor_name");
    expect(v2.aliases).toContain("alias_kind");
    expect(v2.printings.filter(name => name !== "flavor_name")).toEqual(v1.printings);
    expect(v3.printings).toEqual([...v2.printings,
      "promo", "promo_types_json", "full_art", "border_color", "frame_effects_json", "set_type", "variation"]);
    expect(v3.aliases).toEqual(v2.aliases);
    for (const [actual, claimed] of [[2, 1], [2, 3], [3, 2]] as const) {
      const mislabeled = openDatabase(":memory:");
      try {
        installProductionCandidateSchema(mislabeled, false, actual);
        mislabeled.sqlite.pragma(`user_version=${claimed}`);
        expect(() => assertProductionCandidateSchema(mislabeled, false)).toThrow();
      } finally { mislabeled.close(); }
    }
  });
  it.each(["CREATE TABLE unexpected(id TEXT)", "CREATE TABLE app_metadata(key TEXT,value TEXT)",
    "PRAGMA user_version=4", "DROP INDEX idx_oracle_name_aliases_normalized"])("refuses unknown/newer or changed DDL: %s", sql => {
    const connection = openDatabase(":memory:");
    try {
      installProductionCandidateSchema(connection, false);
      // The index mutation selects a real reviewed index rather than relying on its name.
      if (sql.startsWith("DROP INDEX")) {
        const name = connection.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL LIMIT 1").pluck().get() as string;
        connection.sqlite.exec(`DROP INDEX "${name}"`);
      } else connection.sqlite.exec(sql);
      expect(() => assertProductionCandidateSchema(connection, false)).toThrow();
    } finally { connection.close(); }
  });
  it("normalizes a complete offline archive and rejects incomplete Commander facts or counts", () => {
    const connection = openDatabase(":memory:");
    try {
      installProductionCandidateSchema(connection, true);
      staging.insertStagingSnapshot(connection, source);
      staging.createBatchWriter(connection)(raw.map(card => ({...normalizeScryfallCard(card, source),
        commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(card, source) ?? undefined})));
      staging.resolveRelatedParts(connection);
      staging.finalizeCommanderCatalogFacts(connection, source.snapshotId);
      const proof = inspectProductionCandidate(connection, raw.length, source.snapshotId, true);
      expect(proof.rows.map(row => row.table)).toEqual(legacyCatalogTables);
      expect(proof.oracleCount).toBeGreaterThan(0);
      expect(() => inspectProductionCandidate(connection, raw.length + 1, source.snapshotId, true)).toThrow(/count/u);
      expect(() => inspectProductionCandidate(connection, 0, source.snapshotId, true)).toThrow(/record count/u);
      connection.sqlite.prepare("DELETE FROM commander_catalog_facts WHERE rowid=(SELECT rowid FROM commander_catalog_facts LIMIT 1)").run();
      expect(() => inspectProductionCandidate(connection, raw.length, source.snapshotId, true)).toThrow();
    } finally { connection.close(); }
  });
  // The expected-schema hash is memoized per version; a later changed file must still be refused.
  it("keeps refusing a changed schema after the expected hash is cached", () => {
    const good = () => { const c = openDatabase(":memory:"); installProductionCandidateSchema(c, false); return c; };
    const first = good(), changed = good(), last = good();
    try {
      const hash = assertProductionCandidateSchema(first, false);
      changed.sqlite.exec("CREATE TABLE unexpected(id TEXT)");
      expect(() => assertProductionCandidateSchema(changed, false)).toThrow(/changed or unclassified/u);
      expect(assertProductionCandidateSchema(last, false)).toBe(hash);
    } finally { first.close(); changed.close(); last.close(); }
  });
  describe("with a staged fixture file", () => {
    const loaded = () => {
      const directory = mkdtempSync(join(tmpdir(), "candidate-digests-")), path = join(directory, "catalog.sqlite");
      const connection = openDatabase(path);
      installProductionCandidateSchema(connection, false);
      staging.insertStagingSnapshot(connection, source);
      staging.createBatchWriter(connection)(raw.map(card => ({...normalizeScryfallCard(card, source),
        commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(card, source) ?? undefined})));
      staging.resolveRelatedParts(connection);
      staging.finalizeCommanderCatalogFacts(connection, source.snapshotId);
      return { directory, path, connection };
    };
    it("worker-pool digests equal the inline digests and unknown tables fail", async () => {
      const { directory, path, connection } = loaded();
      try {
        const proof = inspectProductionCandidate(connection, raw.length, source.snapshotId, false);
        connection.close();
        const uri = immutableCatalogUri(path);
        const parallel = await catalogDigestsParallel(uri, legacyCatalogTables, 3);
        expect(parallel.rows).toEqual(proof.rows);
        expect(parallel.sequencesSha256).toBe(proof.sequencesSha256);
        expect(catalogDigestsSerial(uri, legacyCatalogTables)).toEqual(parallel);
        await expect(catalogDigestsParallel(uri, ["no_such_table"], 2)).rejects.toThrow();
      } finally { rmSync(directory, { recursive: true, force: true }); }
    }, 60_000);
    it("the structural check without the integrity pass still refuses wrong counts and mixed provenance", () => {
      const { directory, connection } = loaded();
      try {
        const full = inspectProductionCandidate(connection, raw.length, source.snapshotId, false);
        const light = checkProductionCandidate(connection, raw.length, source.snapshotId, false, { integrity: false });
        expect(light).toEqual({ schemaSha256: full.schemaSha256, oracleCount: full.oracleCount });
        expect(() => checkProductionCandidate(connection, raw.length + 1, source.snapshotId, false, { integrity: false })).toThrow(/count/u);
        connection.sqlite.pragma("foreign_keys=OFF");
        connection.sqlite.prepare("UPDATE printings SET source_snapshot_id='other' WHERE rowid=(SELECT min(rowid) FROM printings)").run();
        expect(() => checkProductionCandidate(connection, raw.length, source.snapshotId, false, { integrity: false })).toThrow(/provenance/u);
      } finally { connection.close(); rmSync(directory, { recursive: true, force: true }); }
    });
  });
});
