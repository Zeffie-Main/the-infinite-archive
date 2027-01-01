import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform!=="win32"||process.arch!=="x64")("compacts a pinned destination and restores independently after its original path is absent",()=>{
  const result=spawnSync(process.execPath,["--import","tsx",fileURLToPath(new URL("./catalog-compact-evidence-rehearsal.ts",import.meta.url))],
    {env:{...process.env,SQLITE_USE_URI:"1"},windowsHide:true,encoding:"utf8",timeout:120000});
  expect(result.status,result.stderr||result.stdout).toBe(0);
  const report=JSON.parse(result.stdout.trim()) as Record<string,boolean|number>;
  const {sourceUserBytes,vacuumedSourceUserBytes,compactedUserBytes,retainedSets,retiredSets,retainedMappings,retiredMappings,
    migrationMs,verificationMs,preUpgradeBackupBytes,postUpgradeBackupBytes,...frozen}=report;
  expect(frozen).toEqual({passed:true,privateInputUsed:false,normalSelectionChanged:false,destinationOnlyUpgrade:true,
    originalRowsAndControlPreserved:true,literalEvidenceVerified:true,wrongPinAndRepeatRefused:true,injectedRollback:true,
    independentProductionRecovery:true,originalUpgradedPathAbsent:true,sourceFixtureUnchanged:true,
    coldProofRetirement:true,postVacuumFailureUnpublished:true,destinationRepack:true,compactActivationSmoke:true});
  const counts={sourceUserBytes,vacuumedSourceUserBytes,compactedUserBytes,retainedSets,retiredSets,retainedMappings,retiredMappings,
    preUpgradeBackupBytes,postUpgradeBackupBytes};
  for(const [name,value] of Object.entries(counts)) {
    expect(Number.isSafeInteger(value),`${name} must be a safe integer`).toBe(true);
    expect(value).toBeGreaterThan(0);
  }
  for(const [name,value] of Object.entries({migrationMs,verificationMs}))
    expect(Number.isFinite(value),`${name} must be a finite number`).toBe(true);
  expect(migrationMs).toBeGreaterThan(0);
  expect(verificationMs).toBeGreaterThan(0);
  expect(retainedSets).toBe(2);
  expect(retiredSets).toBe(3);
  expect(retainedMappings).toBeGreaterThan(0);
  expect(retiredMappings).toBeGreaterThan(0);
  expect(compactedUserBytes).toBeLessThan(sourceUserBytes as number);
  // The shrink must come from compaction, not merely from VACUUM: compare with a vacuumed copy of the source.
  expect(compactedUserBytes).toBeLessThan(vacuumedSourceUserBytes as number);
  expect(preUpgradeBackupBytes).toBeGreaterThanOrEqual(sourceUserBytes as number);
  expect(postUpgradeBackupBytes).toBeGreaterThanOrEqual(compactedUserBytes as number);
  // Only the user store and the small manifest change; components are untouched. So the non-store
  // part of the bundle must stay within a manifest-sized tolerance (4 KiB) before and after.
  expect(Math.abs((preUpgradeBackupBytes as number)-(sourceUserBytes as number)-
    ((postUpgradeBackupBytes as number)-(compactedUserBytes as number)))).toBeLessThan(4096);
},125000);
