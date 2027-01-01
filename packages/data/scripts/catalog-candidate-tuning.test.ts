import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceSnapshotRefSchema } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { inspectProductionCandidate, installProductionCandidateSchema } from "../src/catalog-production-candidate-schema.js";
import { experimentalStagingPrimitives as staging, type StagedNormalizedScryfallCard } from "../src/catalog-staging.js";
import { normalizeScryfallCommanderCatalogFacts } from "../src/commander-catalog-normalize.js";
import { openDatabase } from "../src/database.js";
import { normalizeScryfallCard } from "../src/scryfall-normalize.js";
import { tuneCandidateBuilder } from "./catalog-production-candidate.js";

const source = sourceSnapshotRefSchema.parse({
  schemaVersion: 1,
  snapshotId: "11111111-1111-4111-8111-111111111111",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: { state: "known", value: "2026-12-15T00:00:00.000Z" },
  retrievedAt: "2026-12-15T00:00:00.000Z",
  contentSha256: "a".repeat(64),
  sourceSchema: "scryfall-card-object-v11",
});
const records: StagedNormalizedScryfallCard[] = readFileSync(
  new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
  "utf8",
)
  .split(/\r?\n/u)
  .filter(Boolean)
  .map((line) => {
    const raw: unknown = JSON.parse(line);
    return {
      ...normalizeScryfallCard(raw, source),
      commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(raw, source) ?? undefined,
    };
  });

function stage(batchSize: number, tune: boolean) {
  // A real file, so WAL and the checkpoint threshold are exercised.
  const directory = mkdtempSync(join(tmpdir(), "candidate-tuning-"));
  const connection = openDatabase(join(directory, "builder.sqlite"));
  try {
    if (tune) tuneCandidateBuilder(connection.sqlite);
    installProductionCandidateSchema(connection, false);
    staging.insertStagingSnapshot(connection, source);
    const write = staging.createBatchWriter(connection);
    for (let at = 0; at < records.length; at += batchSize) write(records.slice(at, at + batchSize));
    staging.resolveRelatedParts(connection);
    staging.finalizeCommanderCatalogFacts(connection, source.snapshotId);
    const { rows, sequencesSha256 } = inspectProductionCandidate(connection, records.length, source.snapshotId, false);
    return { rows, sequencesSha256 };
  } finally {
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("candidate builder tuning (#1581)", () => {
  it("stages byte-identical table digests whatever the batch size or cache/checkpoint tuning", () => {
    const untuned = stage(1_000, false);
    expect(untuned.rows.every((row) => /^[0-9a-f]{64}$/u.test(row.sha256))).toBe(true);
    expect(stage(2, true)).toEqual(untuned);
    expect(stage(5_000, true)).toEqual(untuned);
  });
});
