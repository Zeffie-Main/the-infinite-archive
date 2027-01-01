import { cpus, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { GenerationExperiment, experimentVersion, fixtureHash, type Layout } from "./catalog-generation-prototype.js";

const samples = 5;
const results: unknown[] = [];
function measure(run: () => void): number {
  const start = performance.now(); run(); return performance.now() - start;
}
function summary(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const round = (n: number) => Number(n.toFixed(3));
  return { median: round(sorted[Math.floor(sorted.length / 2)]!), p95: round(sorted[Math.ceil(sorted.length * 0.95) - 1]!),
    min: round(sorted[0]!), max: round(sorted.at(-1)!) };
}
let sqliteVersion: unknown;
let sqliteCompileOptions: unknown;
for (const count of [3_000, 30_000]) {
  const runs: Record<Layout, Record<string, number>[]> = { separate: [], snapshot: [] };
  // One unreported warmup per layout/size; alternate order to reduce run-order bias.
  for (let sample = -1; sample < samples; sample += 1) {
    const order: Layout[] = sample % 2 === 0 ? ["snapshot", "separate"] : ["separate", "snapshot"];
    for (const layout of order) {
      const x = new GenerationExperiment(layout);
      try {
        sqliteVersion = x.user.prepare("SELECT sqlite_version() version").get();
        sqliteCompileOptions = x.user.pragma("compile_options");
        const times: Record<string, number> = {};
        for (let g = 1; g <= 4; g += 1) {
          const setup = measure(() => x.begin(g, count));
          const build = measure(() => x.build(g));
          const validate = measure(() => x.validate(g));
          const seal = measure(() => x.seal(g));
          const attach = x.attach(g);
          const references = measure(() => x.validateReferences(g, attach));
          x.detach();
          const activate = measure(() => x.activate(g, g - 1));
          if (g === 1) x.seedReferences(Math.min(count, 1000));
          if (g === 2 || g === 4) {
            const schema = x.attach(g);
            const query = x.user.prepare(`SELECT p.id,i.face FROM user_refs r
              JOIN ${schema}.printings p ON p.g=? AND p.id=r.printing_id AND p.oracle_id=r.oracle_id
              JOIN ${schema}.images i ON i.g=? AND i.id=p.id AND i.face=r.face ORDER BY r.id LIMIT 60`);
            query.all(g, g);
            const reads = Array.from({ length: 20 }, () => measure(() => { query.all(g, g); }));
            x.detach();
            const bytes = x.bytes();
            Object.assign(times, {
              [`g${g}.setupMs`]: setup, [`g${g}.buildMs`]: build, [`g${g}.validateMs`]: validate,
              [`g${g}.sealMs`]: seal, [`g${g}.referencesMs`]: references, [`g${g}.activationMs`]: activate,
              [`g${g}.readMedianMs`]: summary(reads).median, [`g${g}.databaseBytes`]: bytes.database,
              [`g${g}.walBytes`]: bytes.wal, [`g${g}.totalMs`]: setup + build + validate + seal + activate,
            });
          }
        }
        if (sample >= 0) runs[layout].push(times);
      } finally { x.dispose(); }
    }
  }
  for (const layout of ["separate", "snapshot"] as const) {
    results.push({ layout, recordsPerGeneration: count, retainedGenerations: [2, 4], samples,
      metrics: Object.fromEntries(Object.keys(runs[layout][0]!).map(key => [key, summary(runs[layout].map(run => run[key]!))])),
      rawSamples: runs[layout] });
  }
}
console.log(JSON.stringify({ experimentVersion, fixtureHash,
  runtime: { node: process.version, platform: process.platform, arch: process.arch, os: release(),
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(), sqliteVersion, sqliteCompileOptions },
  method: { batchSize: 1000, userReferences: 1000, journal: "WAL", synchronous: "FULL",
    warmupRunsPerLayoutAndSize: 1, cache: "warm OS cache; fresh files per sample; no cache flush",
    schema: "reduced relational projection; identical generation-prefixed keys in both layouts",
    excludes: "provider, decompression, normalization, full production schemas, historical carry-forward, backup, filesystem hash/durability, epoch coordination" },
  results }, null, 2));
