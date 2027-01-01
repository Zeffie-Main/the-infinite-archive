// Authored fixture process-loss instrumentation, never an operator fault switch.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildProductionCandidate, type ProductionCandidateOptions } from "./catalog-production-candidate.js";
const [inputPath, boundary] = process.argv.slice(2);
assert(inputPath && boundary && process.argv.length===4);
const parent = fileURLToPath(new URL("../../../.local/production-candidate-tests/",import.meta.url));
assert(/^fixture-[^\\/]+[\\/]exit-options\.json$/u.test(relative(parent,inputPath)), "Authored fixture inputs only");
const options = JSON.parse(await readFile(inputPath,"utf8")) as ProductionCandidateOptions;
assert.equal(options.kind,"authored-offline-archive");
await buildProductionCandidate({...options,fault:point=>{if(point===boundary)process.exit(73);}});
throw Error("Requested candidate process-exit boundary was never reached");
