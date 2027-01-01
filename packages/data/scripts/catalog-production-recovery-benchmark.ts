// Authored offline fixture recovery only; accepts a fixture name, never a private path.
import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { createLegacyCatalogCache, type LegacyCatalogReceipt } from "../src/catalog-legacy-component.js";
import { validateCatalogReferenceControl, type CatalogReferenceControlIdentity } from "../src/catalog-reference-control.js";
import { completeProductionLegacySmoke, productionActivationExtension, readProductionActivationSnapshot } from "../src/catalog-production-activation.js";
import { openProductionLegacyReadStore } from "../src/catalog-production-read-store.js";
import { searchCatalog } from "../src/catalog-search.js";

const [name,...extra]=process.argv.slice(2);
assert(name && /^fixture-[A-Za-z0-9]+$/u.test(name) && extra.length===0,"Only an existing authored full-acceptance fixture name is accepted");
const parent=fileURLToPath(new URL("../../../.local/full-acceptance-tests/",import.meta.url));
const root=join(parent,name,"production-store");
assert.equal((await realpath(root)).toLowerCase(),resolve(root).toLowerCase(),"Authored fixture cannot traverse a link");
const checkpoint=JSON.parse(await readFile(join(root,"initialization.json"),"utf8")) as {
  format:string;stage:string;selectable:boolean;controls:CatalogReferenceControlIdentity;legacy:LegacyCatalogReceipt;
};
assert.equal(checkpoint.format,"mtg-tool-catalog-store-v1");assert.equal(checkpoint.stage,"initialized-pending-legacy-activation");
assert.equal(checkpoint.selectable,false);assert.equal(checkpoint.legacy.identity.path,"components/legacy-catalog.sqlite");
const receipt={...checkpoint.legacy,identity:{...checkpoint.legacy.identity,path:join(root,"components/legacy-catalog.sqlite")}};
const metrics:Record<string,number>={};
async function timed<T>(stage:string,run:()=>Promise<T>){
  process.stderr.write(JSON.stringify({stage})+"\n");const start=performance.now();const result=await run();
  metrics[stage]=performance.now()-start;process.stderr.write(JSON.stringify({stage:stage+":complete",value:metrics[stage]})+"\n");return result;
}
const summary=(values:number[])=>{const sorted=values.toSorted((a,b)=>a-b);return {samples:sorted.length,median:sorted[Math.floor(sorted.length/2)],p95:sorted[Math.ceil(sorted.length*.95)-1],min:sorted[0],max:sorted.at(-1)};};
const cache=createLegacyCatalogCache(receipt),userPath=join(root,"user.sqlite");
let proof:Awaited<ReturnType<typeof cache.acquire>>|undefined;
const user=new Database(userPath,{fileMustExist:true});
try {
  validateCatalogReferenceControl(user,checkpoint.controls,productionActivationExtension);
  proof=await timed("coldVerificationMs",()=>cache.acquire(receipt.identity));
  const before=readProductionActivationSnapshot(user);
  assert.equal(before.head.state,"pending-smoke","Recovery benchmark requires an actual interrupted pending smoke");
  const after=await timed("restartSmokeMs",async()=>completeProductionLegacySmoke(user,before,receipt,proof!));
  assert.equal(after.head.sequence,before.head.sequence);assert.equal(after.reference.referenceEpoch,before.reference.referenceEpoch);
  let inventories=0;
  const reader=await timed("readerColdStartupMs",()=>openProductionLegacyReadStore({userPath,controls:checkpoint.controls,legacy:receipt,onInventoryValidation:()=>inventories++}));
  try {
    const first=await timed("firstReadAcquireMs",()=>reader.acquire());
    let printingCount:number,priceRows:number;
    try {
      printingCount=first.connection.sqlite.prepare("SELECT count(*) FROM printings").pluck().get() as number;
      priceRows=first.connection.sqlite.prepare("SELECT count(*) FROM retained_price_observations").pluck().get() as number;
      assert.equal(printingCount,550_000);assert.equal(priceRows,printingCount*2);
      assert(searchCatalog(first.connection,"Authored Catalog Card 000001").length>0);
    } finally {first.release();}
    const acquisitions:number[]=[],queries:number[]=[],total:number[]=[];
    for(let i=0;i<15;i++){
      const start=performance.now(),lease=await reader.acquire(),acquired=performance.now();
      try {assert(searchCatalog(lease.connection,"Authored Catalog Card 000001").length>0);}finally {lease.release();}
      const end=performance.now();acquisitions.push(acquired-start);queries.push(end-acquired);total.push(end-start);
    }
    assert.equal(inventories,1);
    process.stdout.write(JSON.stringify({format:"mtg-tool-production-recovery-benchmark-v1",scope:"authored 550k legacy fixture; pending process-loss recovery and guarded warm requests",runtime:{node:process.version,sqlite:user.prepare("SELECT sqlite_version()").pluck().get(),os:release(),cpu:cpus()[0]?.model,totalMemoryBytes:totalmem(),peakRssBytes:process.resourceUsage().maxRSS*1024},metrics,evidence:{before,after,printingCount,priceRows,inventoryValidations:inventories,acquisitionMs:summary(acquisitions),queryAndReleaseMs:summary(queries),totalMs:summary(total),warmSearchTargetMs:300,warmSearchTargetPassed:summary(total).p95!<300},limits:["authored fixture checkpoint authority only","warm OS cache","no new generation build","not multi-component acceptance","no private operation or app selection"]},null,2)+"\n");
  } finally {reader.close();}
} finally {user.close();proof?.release();cache.close();}
