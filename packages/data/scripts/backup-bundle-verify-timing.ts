// Times verifyProductionCompositionBackup on an existing bundle COPY (never the live bundle), by stage.
// Authority comes from the copy's own backup.json: right for timing, not a trust check. Usage: <bundle-copy-dir>
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { assertTimingCopyUnderLocal } from "./backup-timing-path-guard.js";
import { verifyProductionCompositionBackup } from "./catalog-production-composition-backup.js";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: backup-bundle-verify-timing <bundle-copy-directory>");
assertTimingCopyUnderLocal(directory);
const { controls, legacy } = JSON.parse(await readFile(join(directory, "backup.json"), "utf8"));
if (!controls || !legacy) throw new Error("backup.json lacks controls or legacy; not a composition backup");
console.log("Authority taken from the copy's own backup.json (timing aid, not a trust check).");
const stages = new Map<string, number>();
const started = performance.now();
await verifyProductionCompositionBackup(directory, { controls, legacy }, (stage, ms) =>
  stages.set(stage, (stages.get(stage) ?? 0) + ms),
);
const wall = performance.now() - started;
console.log("| Stage | Seconds |\n| --- | ---: |");
for (const [stage, ms] of stages) console.log(`| ${stage} | ${(ms / 1000).toFixed(1)} |`);
console.log(`| **wall clock** | ${(wall / 1000).toFixed(1)} |`);
