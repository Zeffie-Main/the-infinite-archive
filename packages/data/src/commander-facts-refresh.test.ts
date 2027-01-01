import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { createVerifiedBackup, restoreVerifiedBackup } from "./backup.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { CURRENT_SCHEMA_VERSION, migrateDatabase, migrateSchema15Fixture, getSchemaVersion } from "./migrations.js";
import { refreshCommanderFacts } from "./commander-facts-refresh.js";
import { commanderFactsStatus, readIndependentCommanderFacts } from "./commander-facts-store.js";
import { getActiveCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import { ScryfallClient } from "./scryfall-client.js";

const roots: string[] = [];
const connections: DatabaseConnection[] = [];
afterEach(async () => {
  for (const db of connections.splice(0)) db.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup(historical = false) {
  const root = await mkdtemp(join(tmpdir(), "mtg-rules-facts-"));
  roots.push(root);
  const db = openDatabase(join(root, "main.sqlite"));
  connections.push(db);
  if (historical) migrateSchema15Fixture(db);
  else migrateDatabase(db);
  const raw = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const cards = [
    ...new Map(
      raw
        .filter(
          (card) => card.oracle_id && !["token", "double_faced_token", "emblem", "art_series"].includes(card.layout),
        )
        .map((card) => [card.oracle_id, card]),
    ).values(),
  ];
  return { root, db, cards };
}
async function archive(root: string, cards: unknown[], time = "2026-10-01T00:00:00Z") {
  const bytes = gzipSync(cards.map((card) => JSON.stringify(card)).join("\n") + "\n");
  const path = join(root, createHash("sha256").update(bytes).digest("hex") + ".gz");
  await writeFile(path, bytes);
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bulkItem: {
      id: "40000000-0000-4000-8000-000000000002",
      type: "oracle_cards",
      name: "Offline Oracle facts",
      updated_at: time,
      jsonl_download_uri: "https://data.scryfall.io/offline-oracle.jsonl.gz",
      compressed_size: bytes.length,
    },
  };
}
it("migrates schema 15 without relabeling old catalog data and keeps printing and price tables empty", async () => {
  const { db, root, cards } = await setup(true);
  expect(commanderFactsStatus(db).supported).toBe(false);
  expect(migrateDatabase(db)).toBe(CURRENT_SCHEMA_VERSION);
  expect(commanderFactsStatus(db).active).toBeNull();
  const input = await archive(root, cards);
  const report = await refreshCommanderFacts({ main: db, workingDirectory: root, archive: input, minimumRecords: 1 });
  expect(commanderFactsStatus(db).active).toMatchObject({
    snapshotId: report.snapshotId,
    feed: "oracle_cards",
    contentSha256: input.sha256,
    factCount: cards.length,
  });
  expect(getActiveCommanderCatalogFactSnapshot(db)).toMatchObject({
    snapshotId: report.snapshotId,
    state: "available",
  });
  const read = readIndependentCommanderFacts(db, [cards[0].oracle_id, "ffffffff-ffff-4fff-8fff-ffffffffffff"]);
  expect(read).toMatchObject({ state: "available", unavailableOracleIds: ["ffffffff-ffff-4fff-8fff-ffffffffffff"] });
  for (const table of ["source_snapshots", "oracle_cards", "printings", "price_observations"]) {
    expect(db.sqlite.prepare(`SELECT count(*) count FROM ${table}`).get()).toEqual({ count: 0 });
  }
  expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
});
it("rolls back migration 16 completely on a conflicting table while retaining schema 15 data", async () => {
  const { db } = await setup(true);
  db.sqlite.exec(
    "CREATE TABLE commander_fact_snapshots (sentinel TEXT); INSERT INTO commander_fact_snapshots VALUES ('retained')",
  );
  expect(() => migrateDatabase(db)).toThrow();
  expect(getSchemaVersion(db)).toBe(15);
  expect(db.sqlite.prepare("SELECT count(*) count FROM __drizzle_migrations").get()).toEqual({ count: 15 });
  expect(db.sqlite.prepare("SELECT sentinel FROM commander_fact_snapshots").get()).toEqual({ sentinel: "retained" });
  expect(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='commander_facts'").get()).toBeUndefined();
});
it("preserves last-good facts through malformed, duplicate, bounded, cancelled and failed activation paths", async () => {
  const { db, root, cards } = await setup();
  const original = await archive(root, cards);
  const run = (input = original, extra = {}) =>
    refreshCommanderFacts({ main: db, workingDirectory: root, archive: input, minimumRecords: 1, ...extra });
  const first = await run();
  expect(await run()).toMatchObject({ outcome: "unchanged", snapshotId: first.snapshotId });
  const next = await archive(root, cards, "2026-10-02T00:00:00Z");
  await expect(
    run(next, {
      beforeActivation() {
        throw new Error("Injected activation failure");
      },
    }),
  ).rejects.toThrow(/Injected/);
  const aborted = new AbortController();
  await expect(
    run(next, {
      signal: aborted.signal,
      onProgress(progress: { phase: string }) {
        if (progress.phase === "activating") aborted.abort();
      },
    }),
  ).rejects.toThrow();
  await expect(run(await archive(root, [cards[0], cards[0]], "2026-10-02T00:00:00Z"))).rejects.toThrow(/UNIQUE/);
  await expect(run(await archive(root, [{}], "2026-10-02T00:00:00Z"))).rejects.toThrow();
  await expect(run(next, { minimumRecords: cards.length + 1 })).rejects.toThrow(/incomplete/);
  await expect(run(next, { maximumUncompressedBytes: 2 })).rejects.toThrow();
  expect(commanderFactsStatus(db).active?.snapshotId).toBe(first.snapshotId);
  const second = await run(next);
  expect(second.snapshotId).not.toBe(first.snapshotId);
  expect(readIndependentCommanderFacts(db, [cards[0].oracle_id], first.snapshotId)).toMatchObject({
    state: "available",
    snapshotId: first.snapshotId,
  });
  expect(() => db.sqlite.prepare("DELETE FROM commander_facts").run()).toThrow(/immutable/);
});
it("uses bounded mocked discovery/download, skips unchanged downloads, and restages a verified cached archive", async () => {
  const { db, root, cards } = await setup();
  const input = await archive(root, cards);
  const bytes = await readFile(input.path);
  let downloads = 0;
  const client = new ScryfallClient({
    maximumAttempts: 1,
    fetch: async (url) => {
      if (String(url).includes("/bulk-data")) return new Response(JSON.stringify({ data: [input.bulkItem] }));
      downloads++;
      return new Response(bytes);
    },
  });
  const run = () => refreshCommanderFacts({ main: db, workingDirectory: root, client, minimumRecords: 1 });
  const first = await run();
  expect(first.outcome).toBe("network-refresh");
  expect((await run()).outcome).toBe("unchanged");
  expect(downloads).toBe(1);
  db.sqlite.exec("DROP TRIGGER commander_facts_update_immutable");
  db.sqlite.prepare("UPDATE commander_facts SET facts_json='{}' WHERE oracle_id=?").run(cards[0].oracle_id);
  expect(readIndependentCommanderFacts(db, [cards[0].oracle_id]).state).toBe("unavailable");
  expect((await run()).outcome).toBe("cached-restage");
  expect(downloads).toBe(1);
});
it("rebuilds old Partner facts and refuses unknown normalization versions", async () => {
  const { db, root, cards } = await setup();
  cards[0].card_faces[0].oracle_text = "Friends forever";
  const input = await archive(root, cards);
  const run = () => refreshCommanderFacts({ main: db, workingDirectory: root, archive: input, minimumRecords: 1 });
  const first = await run();
  const triggers = db.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name IN ('commander_fact_snapshot_provenance_immutable','commander_facts_update_immutable')",
    )
    .all() as { sql: string }[];
  expect(triggers).toHaveLength(2);
  db.sqlite.exec(
    "DROP TRIGGER commander_fact_snapshot_provenance_immutable; DROP TRIGGER commander_facts_update_immutable",
  );
  const old = db.sqlite
    .prepare("SELECT facts_json FROM commander_facts WHERE source_snapshot_id=? AND oracle_id=?")
    .get(first.snapshotId, cards[0].oracle_id) as { facts_json: string };
  const stale = JSON.parse(old.facts_json);
  stale.pairing = { state: "known", value: [] };
  db.sqlite
    .prepare("UPDATE commander_facts SET facts_json=? WHERE source_snapshot_id=? AND oracle_id=?")
    .run(JSON.stringify(stale), first.snapshotId, cards[0].oracle_id);
  db.sqlite
    .prepare("UPDATE commander_fact_snapshots SET source_schema='scryfall-oracle-cards-commander-v1' WHERE id=?")
    .run(first.snapshotId);
  expect(readIndependentCommanderFacts(db, [cards[0].oracle_id]).state).toBe("unavailable");
  for (const schema of ["unknown", "scryfall-oracle-cards-commander-v3"]) {
    db.sqlite.prepare("UPDATE commander_fact_snapshots SET source_schema=? WHERE id=?").run(schema, first.snapshotId);
    await expect(run()).rejects.toThrow(/Unsupported active Commander facts normalization/);
  }
  db.sqlite
    .prepare("UPDATE commander_fact_snapshots SET source_schema='scryfall-oracle-cards-commander-v1' WHERE id=?")
    .run(first.snapshotId);
  for (const trigger of triggers) db.sqlite.exec(trigger.sql);
  expect(() =>
    db.sqlite.prepare("UPDATE commander_fact_snapshots SET source_schema='unknown' WHERE id=?").run(first.snapshotId),
  ).toThrow(/immutable/);
  const rebuilt = await run();
  expect(rebuilt.snapshotId).not.toBe(first.snapshotId);
  const read = readIndependentCommanderFacts(db, [cards[0].oracle_id]);
  expect(read.state).toBe("available");
  if (read.state !== "available") throw new Error("Expected rebuilt facts");
  expect(read.projections[0]?.pairing).toEqual({ state: "known", value: [{ kind: "friends-forever" }] });
  expect((await run()).outcome).toBe("unchanged");
});
it("backs up and restores independent history and refuses newer schemas", async () => {
  const { db, root, cards } = await setup();
  const first = await refreshCommanderFacts({
    main: db,
    workingDirectory: root,
    archive: await archive(root, cards),
    minimumRecords: 1,
  });
  const backup = join(root, "backup.sqlite");
  await createVerifiedBackup(db, backup);
  const restored = join(root, "restored.sqlite");
  await restoreVerifiedBackup(backup, restored);
  const copy = openDatabase(restored);
  connections.push(copy);
  expect(readIndependentCommanderFacts(copy, [cards[0].oracle_id])).toMatchObject({
    state: "available",
    snapshotId: first.snapshotId,
  });
  copy.sqlite
    .prepare("UPDATE app_metadata SET value=? WHERE key='schema_version'")
    .run(String(CURRENT_SCHEMA_VERSION + 1));
  expect(() => migrateDatabase(copy)).toThrow(/newer/);
});
