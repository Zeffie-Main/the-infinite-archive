// #1603 evidence: split-catalog binder page latency, held_printings CTE (before) vs indexed temp table (after).
// Run: pnpm --filter @mtg-tool/data exec tsx scripts/collection-page-perf-benchmark.ts [lots=9995]
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseConnection } from "../src/database.js";
import { getCollectionReviewPage } from "../src/collection-store.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { createWorkloadFixture, withHeldPrintingsPageJoin, workloadNamespace } from "./collection-page-workload.js";

const distinct = Number(process.argv[2] ?? 9995);
const root = await mkdtemp(join(tmpdir(), "mtg-collection-page-perf-"));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const fixture = await createWorkloadFixture(root, distinct);
try {
  const store = createSyntheticCatalogReadStore(fixture.handle);
  const options = { offset: 0, limit: 60, sort: "name", direction: "asc" } as const;
  const rows: Record<string, number | string>[] = [];
  for (const [label, wrap] of [["before (CTE)", withHeldPrintingsPageJoin], ["after (temp table)", (c: DatabaseConnection) => c]] as const) {
    const cold: number[] = [];
    const warm: number[] = [];
    let page = "";
    for (let sample = 0; sample < 5; sample++) {
      const lease = await store.acquire();
      try {
        const connection = wrap(lease.connection);
        let started = performance.now();
        const first = getCollectionReviewPage(connection, workloadNamespace, options);
        cold.push(performance.now() - started);
        for (let repeat = 0; repeat < 5; repeat++) {
          started = performance.now();
          getCollectionReviewPage(connection, workloadNamespace, options);
          warm.push(performance.now() - started);
        }
        page = `${first.totalLots} lots, ${first.items.length} items, first ${first.items[0]?.cardName}`;
      } finally { lease.release(); }
    }
    rows.push({ variant: label, "cold ms (median of 5 leases)": Math.round(median(cold)), "warm ms (median of 25)": Math.round(median(warm)), page });
  }
  console.table(rows);
} finally {
  fixture.db.close();
  await rm(root, { recursive: true, force: true });
}
