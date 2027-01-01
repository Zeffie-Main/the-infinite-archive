import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { assertProductionCandidateLease, buildProductionCandidate, createProductionCandidateCache, verifyProductionCandidate, type ProductionCandidateOptions } from "./catalog-production-candidate.js";
import { productionCandidateIdentity } from "../src/catalog-production-candidate.js";
import { startReplayWorker } from "./catalog-production-candidate-replay.js";

assert.equal(process.argv.length,2,"No private paths; authored offline fixtures only");
const parent = fileURLToPath(new URL("../../../.local/production-candidate-tests/",import.meta.url));
await mkdir(parent,{recursive:true}); const root = await mkdtemp(join(parent,"fixture-"));
const cases: string[] = [];
try {
  const bytes = gzipSync(await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl",import.meta.url)));
  const archive = join(root,"archive.gz"); await writeFile(archive,bytes,{flag:"wx"});
  const options: ProductionCandidateOptions = {kind:"authored-offline-archive", directory:join(root,"clean"), generationId:"production-test",
    compressedFilePath:archive, compressedSha256:createHash("sha256").update(bytes).digest("hex"),batchSize:2,
    retrievedAt:"2026-10-01T00:00:00.000Z",bulkItem:{id:"40000000-0000-4000-8000-000000000001", type:"all_cards",
      name:"Authored offline production format",updated_at:"2026-10-01T00:00:00.000Z",compressed_size:bytes.length,
      jsonl_download_uri:"https://data.scryfall.io/never-requested-production.gz"}};
  const clean = await buildProductionCandidate(options);
  assert(
    (await readdir(options.directory)).includes("catalog.sqlite.verified.json"),
    "activation must retain a sealed marker",
  );
  const retained = await buildProductionCandidate({ ...options, directory: join(root, "retained") }, { retainProof: true });
  assert(retained.proof);
  try {
    assertProductionCandidateLease(retained.proof, retained.manifest);
    await assert.rejects(writeFile(retained.identity.path, "attempt"));
    assert.deepEqual(retained.manifest, clean.manifest);
  } finally { retained.proof.release(); }
  assert.throws(() => assertProductionCandidateLease(retained.proof!, retained.manifest), /released/u);
  cases.push("fresh candidate hands off a still-held verified proof without releasing native protection");
  const retainedAgain = await buildProductionCandidate({ ...options, directory: join(root, "retained") }, { retainProof: true });
  assert(retainedAgain.proof);
  try { assertProductionCandidateLease(retainedAgain.proof, clean.manifest); }
  finally { retainedAgain.proof.release(); }
  cases.push("published candidate reuse hands off exact manifest authority and releases cleanly");
  assert.equal(clean.manifest.schemaVersion,3);
  assert.deepEqual(await verifyProductionCandidate(options.directory),clean.manifest);
  assert.equal((await buildProductionCandidate(options)).outcome,"reused"); cases.push("independent format/full proof/reuse");
  for (const point of ["before-batch-commit","after-batch-commit","after-validation","after-seal","before-publication","after-publication"] as const) {
    const changed = {...options,directory:join(root,point)};
    await assert.rejects(buildProductionCandidate({...changed,fault:at=>{if(at===point)throw Error("authored interruption");}}),/authored interruption/u);
    if(point!=="after-publication") assert(!(await readdir(changed.directory)).includes("production-candidate.json"));
    const resumed = await buildProductionCandidate(changed);
    assert.deepEqual(resumed.manifest,clean.manifest,"Clean/resumed production bytes and logical closure differ"); cases.push(`${point}/resume`);
  }
  for (const point of ["before-batch-commit","after-batch-commit","after-validation","after-seal","before-publication","after-publication"] as const) {
    const changed = {...options,directory:join(root,`exit-${point}`)}, inputPath=join(root,"exit-options.json");
    await writeFile(inputPath,JSON.stringify(changed));
    const exited = spawnSync(process.execPath,["--import","tsx",fileURLToPath(new URL("./catalog-production-candidate-exit-harness.ts",import.meta.url)),inputPath,point],
      {env:{...process.env,SQLITE_USE_URI:"1"},windowsHide:true,encoding:"utf8",timeout:60_000});
    assert.equal(exited.status,73,exited.stderr||exited.stdout);
    if(point!=="after-publication")assert(!(await readdir(changed.directory)).includes("production-candidate.json"));
    assert.deepEqual((await buildProductionCandidate(changed)).manifest,clean.manifest);cases.push(`${point}/actual process exit/resume`);
  }
  const tampered = {...options,directory:join(root,"tampered-prefix")};
  await assert.rejects(buildProductionCandidate({...tampered,fault:point=>{if(point==="after-validation")throw Error("stop validated builder");}}),/stop validated/u);
  const changedRows = new Database(join(tampered.directory,"builder.sqlite"));
  try { changedRows.prepare("UPDATE oracle_cards SET name='Coherent unauthorized SQL edit'").run(); } finally { changedRows.close(); }
  await assert.rejects(buildProductionCandidate(tampered),/canonical archive replay/u);
  assert(!(await readdir(tampered.directory)).includes("production-candidate.json"));cases.push("valid SQL journal tampering fails canonical source reconciliation");
  // The repeated builder inspections are gone: the one sealed-file inspection and its exact match to the canonical replay remain.
  const editBuilder = (directory: string, sql: string) => {
    const edit = new Database(join(directory, "builder.sqlite"));
    try { edit.pragma("foreign_keys=OFF"); edit.prepare(sql).run(); } finally { edit.close(); }
  };
  const loseRow = "DELETE FROM printings WHERE rowid=(SELECT min(rowid) FROM printings)";
  const inRunEdit = {...options,directory:join(root,"in-run-edit")};
  await assert.rejects(buildProductionCandidate({...inRunEdit,fault:point=>{if(point==="after-validation")editBuilder(inRunEdit.directory,"UPDATE oracle_cards SET name='In-run unauthorized SQL edit'");}}),/canonical archive replay/u);
  assert(!(await readdir(inRunEdit.directory)).includes("production-candidate.json"));cases.push("in-run builder edit after validation fails the sealed-file comparison");
  const inRunLoss = {...options,directory:join(root,"in-run-loss")};
  await assert.rejects(buildProductionCandidate({...inRunLoss,fault:point=>{if(point==="after-validation")editBuilder(inRunLoss.directory,loseRow);}}),/foreign-key check|printing count differs/u);
  assert(!(await readdir(inRunLoss.directory)).includes("production-candidate.json"));cases.push("in-run row loss fails the sealed-file structural check");
  const resumedLoss = {...options,directory:join(root,"resumed-loss")};
  await assert.rejects(buildProductionCandidate({...resumedLoss,fault:point=>{if(point==="after-validation")throw Error("stop validated builder");}}),/stop validated/u);
  editBuilder(resumedLoss.directory,loseRow);
  await assert.rejects(buildProductionCandidate(resumedLoss),/Resume row\/cursor mismatch/u);cases.push("resumed validated builder with a lost row fails the resume cursor");
  const resumedEdit = {...options,directory:join(root,"resumed-edit")};
  await assert.rejects(buildProductionCandidate({...resumedEdit,fault:point=>{if(point==="after-validation")throw Error("stop validated builder");}}),/stop validated/u);
  editBuilder(resumedEdit.directory,"UPDATE oracle_cards SET name='Resumed unauthorized SQL edit'");
  await assert.rejects(buildProductionCandidate(resumedEdit),/canonical archive replay/u);cases.push("resumed validated builder with an edited row fails the sealed-file comparison");
  const stages: string[] = [];
  const parallelBuild = await buildProductionCandidate({...options,directory:join(root,"parallel")},{parallelDigestMinimumRecords:1,onStage:stage=>stages.push(stage)});
  assert.deepEqual(parallelBuild.manifest,clean.manifest,"Worker-pool digests must equal the inline digests");
  assert.deepEqual(stages,["candidate-staging","candidate-archive-rehash","candidate-staged-inspection","candidate-replay-write","candidate-vacuum","candidate-seal-hash","candidate-sealed-inspect-and-compare","candidate-seal-proof"]);cases.push("worker-pool digests build the identical manifest");
  // The replay in its own thread. Digests stay inline on this fixture, so every worker started here is a replay.
  const workers: Worker[] = [];
  process.on("worker", worker => workers.push(worker));
  const threaded = {parallelReplayMinimumBytes:1};
  const assertOneStoppedWorker = () => {
    assert.equal(workers.length,1,"Expected exactly one replay thread");
    assert.equal(workers.pop()!.threadId,-1,"Replay thread outlived its build");
  };
  type StepCall = { step: string; completed?: number; total?: number };
  const collectSteps = () => {
    const calls: StepCall[] = [];
    return {
      calls,
      onStep: (step: "rebuilding" | "packing" | "inspecting", counter?: { completed: number; total: number }) =>
        calls.push(counter ? { step, completed: counter.completed, total: counter.total } : { step }),
    };
  };
  const assertSteps = (calls: StepCall[], label: string, expectedRecords: number) => {
    const phases = calls.map((call) => call.step);
    const collapsed = phases.filter((step, index) => index === 0 || step !== phases[index - 1]);
    assert.deepEqual(collapsed, ["rebuilding", "packing", "inspecting"], `${label}: ${JSON.stringify(calls)}`);
    assert(calls.some((call) => call.step === "rebuilding" && call.completed !== undefined), label);
    let last = -1;
    for (const call of calls) {
      if (call.completed === undefined) {
        assert(call.total === undefined, label);
      } else {
        assert.equal(call.step, "rebuilding", label);
        assert.equal(call.total, expectedRecords, label);
        assert(call.completed <= call.total!, label);
        assert(call.completed >= last, label);
        last = call.completed;
      }
    }
  };
  const inlineSteps = collectSteps();
  await buildProductionCandidate({...options,directory:join(root,"inline")},{onStep:inlineSteps.onStep});
  assert.equal(workers.length,0,"A small archive must replay in the caller's thread");
  assertSteps(inlineSteps.calls,"inline step progress",clean.manifest.inspection.records);
  const replayStages: string[] = [], threadedSteps = collectSteps();
  const inThread = await buildProductionCandidate({...options,directory:join(root,"threaded")},{...threaded,onStage:stage=>replayStages.push(stage),onStep:threadedSteps.onStep});
  assert.deepEqual(inThread.manifest,clean.manifest,"Threaded replay must give the same inspection and digests");
  assert.deepEqual(replayStages,stages); assertSteps(threadedSteps.calls,"threaded step progress",clean.manifest.inspection.records);
  assertOneStoppedWorker(); cases.push("threaded replay builds the identical manifest");
  cases.push("inline and threaded builds report rebuilding, packing and inspecting steps with bounded non-falling counts");
  const throwingObserver = await buildProductionCandidate({...options,directory:join(root,"throwing-observer")},{
    onStep: () => { throw Error("authored step observer failure"); },
    onRecordsStaged: () => { throw Error("authored staging observer failure"); },
    onStage: () => { throw Error("authored stage observer failure"); },
  });
  assert.deepEqual(throwingObserver.manifest,clean.manifest,"A throwing observer must not change the build");
  cases.push("throwing progress observers do not fail or change the build");
  const countedMessages: number[] = [];
  const countedExit = new Promise<void>((resolve) => process.once("worker", worker => worker.once("exit", () => resolve())));
  const countedReplay = startReplayWorker({archive,replayPath:join(root,"counted.sqlite"),source:clean.manifest.source,
    limits:{batchSize:1,maximumLineBytes:4*1024*1024,maximumUncompressedBytes:8*1024*1024*1024}},
    records => countedMessages.push(records));
  assert.equal((await countedReplay.done).records, 3);
  assert.deepEqual(countedMessages, [1,2,3]);
  assert.equal(countedReplay.latestRecords(), 3);
  await countedExit; assertOneStoppedWorker();
  cases.push("replay worker reports every batch count and still returns its result");
  const threadedEdit = {...options,directory:join(root,"threaded-edit")};
  await assert.rejects(buildProductionCandidate({...threadedEdit,fault:point=>{if(point==="after-validation")editBuilder(threadedEdit.directory,"UPDATE oracle_cards SET name='Threaded unauthorized SQL edit'");}},threaded),/canonical archive replay/u);
  assert(!(await readdir(threadedEdit.directory)).includes("production-candidate.json")); assertOneStoppedWorker();
  cases.push("threaded replay catches a coherent builder edit");
  const stopping = {...options,directory:join(root,"threaded-abort")}, abortReplay = new AbortController();
  await assert.rejects(buildProductionCandidate({...stopping,signal:abortReplay.signal,fault:point=>{if(point==="after-validation")abortReplay.abort(Error("cancelled during replay"));}},threaded),/cancelled during replay/u);
  assertOneStoppedWorker();
  assert.deepEqual((await buildProductionCandidate(stopping,threaded)).manifest,clean.manifest); assertOneStoppedWorker();
  cases.push("abort during threaded replay/no running worker/resume");
  const stopped = startReplayWorker({archive,replayPath:join(root,"stopped.sqlite"),source:clean.manifest.source,
    limits:{batchSize:2,maximumLineBytes:4*1024*1024,maximumUncompressedBytes:8*1024*1024*1024}});
  const stoppedResult = assert.rejects(stopped.done,/Candidate replay stopped/u);
  await stopped.stop(); await stoppedResult; assertOneStoppedWorker(); cases.push("stop ends a running replay without a result");
  // Enough records for many read chunks, so a failed replay can reach staging while it is still running.
  const card = JSON.parse((await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl",import.meta.url),"utf8")).trim().split("\n")[1]!) as Record<string,unknown>;
  const uuid = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12,"0")}`;
  const manyBytes = gzipSync(Array.from({length:200},(_,index)=>JSON.stringify({...card,id:uuid(2,index),oracle_id:uuid(1,index)})).join("\n"));
  const manyArchive = join(root,"many.gz"); await writeFile(manyArchive,manyBytes,{flag:"wx"});
  const failing = {...options,directory:join(root,"replay-failure"),compressedFilePath:manyArchive,
    compressedSha256:createHash("sha256").update(manyBytes).digest("hex"),bulkItem:{...options.bulkItem,compressed_size:manyBytes.length}};
  // A folder where the replay database belongs fails the replay thread only.
  process.once("worker",()=>mkdirSync(join(failing.directory,"replay.sqlite")));
  const pause = new Int32Array(new SharedArrayBuffer(4));
  await assert.rejects(buildProductionCandidate({...failing,fault:point=>{if(point==="after-batch-commit")Atomics.wait(pause,0,0,100);}},threaded),/regular, unlinked file/u);
  assertOneStoppedWorker();
  const partial = new Database(join(failing.directory,"builder.sqlite"),{readonly:true});
  try {
    const journal = partial.prepare("SELECT records,phase FROM catalog_candidate_build_journal").get() as {records:number;phase:string};
    assert(journal.phase==="reading" && journal.records<200,`Staging outlived the failed replay: ${JSON.stringify(journal)}`);
  } finally { partial.close(); }
  await rmdir(join(failing.directory,"replay.sqlite"));
  assert.equal((await buildProductionCandidate(failing,threaded)).manifest.inspection.records,200); assertOneStoppedWorker();
  cases.push("replay failure stops staging with its error and resumes");
  process.removeAllListeners("worker");
  const cancel = new AbortController(), cancelled = {...options,directory:join(root,"cancel")};
  await assert.rejects(buildProductionCandidate({...cancelled,signal:cancel.signal,fault:point=>{if(point==="after-batch-commit")cancel.abort(Error("cancelled"));}}),/cancelled/u);
  assert.deepEqual((await buildProductionCandidate(cancelled)).manifest,clean.manifest); cases.push("cancelled batch/resume");
  await assert.rejects(buildProductionCandidate({...options,retrievedAt:"2026-10-02T00:00:00.000Z"}),/input\/version/u); cases.push("changed published pins refuse");
  assert.throws(()=>createProductionCandidateCache({...clean.manifest,format:"mtg-tool-synthetic-sealed-candidate-v1" as typeof clean.manifest.format}),/format/u);
  assert.throws(()=>createProductionCandidateCache({...clean.manifest,runtimeVersion:"unknown"}),/runtime/u); cases.push("synthetic/runtime proof refusal");
  const oldSchema = createProductionCandidateCache({...clean.manifest,source:{...clean.manifest.source,sourceSchema:"scryfall-card-object-v9"}});
  oldSchema.close();
  for (const sourceSchema of ["unknown", "scryfall-card-object-v12"])
    assert.throws(()=>createProductionCandidateCache({...clean.manifest,source:{...clean.manifest.source,sourceSchema}}),/source schema/u);
  cases.push("older published candidate admitted; unknown source refused");
  const unreviewed = {...clean.manifest,unreviewedAuthority:true};
  assert.throws(()=>createProductionCandidateCache(unreviewed),/unrecognized/iu);
  assert.throws(()=>createProductionCandidateCache({...clean.manifest,inspection:{...clean.manifest.inspection,rows:clean.manifest.inspection.rows.slice(1)}}),/Incomplete/u);
  cases.push("unclassified manifest fields/incomplete row proof refuse");
  const proofKeys: string[] = [];
  const stamps = { consume(key: string) { proofKeys.push(key); return false; }, save(_key: string) {} };
  for (const manifest of [clean.manifest, { ...clean.manifest, fingerprint: "a".repeat(64) }]) {
    const proofCache = createProductionCandidateCache(manifest, { stamps });
    try { (await proofCache.acquire(clean.identity)).release(); } finally { proofCache.close(); }
  }
  assert.equal(proofKeys[0], proofKeys[1], "Build fingerprint must not invalidate verified data");
  const cache = createProductionCandidateCache(clean.manifest);
  const lease = await cache.acquire(clean.identity);
  try {
    assertProductionCandidateLease(lease,clean.manifest);
    assert.throws(()=>assertProductionCandidateLease(lease,{...clean.manifest,fingerprint:"a".repeat(64)}),/does not cover/u);
    const again = await cache.acquire(clean.identity); assert.strictEqual(again.evidence,lease.evidence); again.release();
    await assert.rejects(writeFile(clean.identity.path,"attempt"));
    await copyFile(join(tampered.directory,"builder.sqlite"),join(options.directory,"builder.sqlite"));
    const db = new Database(join(options.directory,"builder.sqlite"));
    try { db.prepare("UPDATE catalog_candidate_build_journal SET records=records+1").run(); } finally { db.close(); }
    assert.equal((await verifyProductionCandidate(options.directory)).sha256,clean.manifest.sha256);
    cases.push("guarded proof reuse/closed bytes independent of journal");
  } finally { lease.release();cache.close(); }
  assert.throws(()=>assertProductionCandidateLease(lease,clean.manifest),/released/u);cases.push("candidate-specific proof refuses changed manifest/released lease");
  const corrupt = {...options,directory:join(root,"corrupt")};
  await buildProductionCandidate(corrupt);
  await chmod(join(corrupt.directory,"catalog.sqlite"),0o600); await writeFile(join(corrupt.directory,"catalog.sqlite"),"invalid");
  await assert.rejects(verifyProductionCandidate(corrupt.directory),/size mismatch/u); cases.push("published corruption refuses");
  const builderTrusted = createProductionCandidateCache(clean.manifest,{inspectedUnderBuilderGuard:true});
  try { await assert.rejects(builderTrusted.acquire(productionCandidateIdentity(corrupt.directory,clean.manifest)),/size mismatch/u); } finally { builderTrusted.close(); }
  cases.push("skipping the repeated seal inspection still refuses changed bytes");
  console.log(JSON.stringify({cases,format:clean.manifest.format,records:clean.manifest.inspection.records,privateInputUsed:false}));
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent,root)),"Cleanup must remain in its authored fixture root");
  async function unseal(path:string) {for(const item of await readdir(path,{withFileTypes:true})) {
    const child = join(path,item.name); if(item.isDirectory())await unseal(child);else await chmod(child,0o600);
  }}
  await unseal(root); await rm(root,{recursive:true,force:true});
}
