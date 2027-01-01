import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditEvaluationDecks } from "../src/catalog-audit.js";
import { resolveCatalogReference, searchCatalog } from "../src/catalog-search.js";
import { openDatabase } from "../src/database.js";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const databasePath = join(projectRoot, ".local", "catalog", "catalog.sqlite");
const evaluationIndexPath = join(projectRoot, "data", "evaluation-decks", "index.json");
const connection = openDatabase(databasePath, { readonly: true, fileMustExist: true });

try {
  const audit = await auditEvaluationDecks(connection, evaluationIndexPath);
  const names = audit.entries.map(entry => entry.name);
  for (const name of names) searchCatalog(connection, name);

  const durations = names.map(name => {
    const startedAt = performance.now();
    searchCatalog(connection, name);
    return performance.now() - startedAt;
  }).sort((left, right) => left - right);

  const legacyExtra = connection.sqlite.prepare(`
    SELECT oracle.oracle_id
    FROM oracle_cards oracle
    JOIN source_snapshots source ON source.id = oracle.source_snapshot_id
    WHERE oracle.layout IN ('token', 'double_faced_token', 'emblem', 'art_series')
      AND source.status = 'superseded'
    LIMIT 1
  `).get() as { oracle_id: string } | undefined;
  const legacyExtraState = legacyExtra
    ? resolveCatalogReference(connection, { oracleId: legacyExtra.oracle_id }).state
    : "not-present";
  console.log(JSON.stringify({
    databasePath,
    queryCount: durations.length,
    warmSearchMilliseconds: {
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      maximum: durations.at(-1) ?? 0,
    },
    evaluationResolution: {
      resolved: audit.resolved,
      failures: audit.ambiguous + audit.unresolved + audit.conflicts,
    },
    legacyExtraOracleIdState: legacyExtraState,
  }, null, 2));
} finally {
  connection.close();
}

function percentile(sortedValues: number[], requestedPercentile: number): number {
  if (sortedValues.length === 0) return 0;
  const index = Math.ceil((requestedPercentile / 100) * sortedValues.length) - 1;
  return Number(sortedValues[Math.max(0, index)]!.toFixed(3));
}
