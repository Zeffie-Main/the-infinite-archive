import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const parent = fileURLToPath(new URL("../../../.local/deck-edit-latency/", import.meta.url));
const fixtures = async () => {
  try {
    return (await readdir(parent)).filter((name) => name.startsWith("fixture-")).toSorted();
  } catch {
    return [];
  }
};

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("offline deck edit profiler", () => {
  it("runs complete guarded edits and preservation checks without private input", async () => {
    const before = await fixtures();
    const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./deck-edit-latency-benchmark.ts", import.meta.url)), "--records=100", "--samples=1"], {
      env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 45_000,
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as {
      privateInputUsed: boolean; networkUsed: boolean; applicationSelectionChanged: boolean;
      stages: { operation: string; stage: string }[];
      inventoryValidations: number;
      preserved: { historicalVersions: number; exactPrinting: boolean; staleReview: boolean; staleHead: boolean; noStore: boolean };
    };
    expect(report.privateInputUsed).toBe(false);
    expect(report.networkUsed).toBe(false);
    expect(report.applicationSelectionChanged).toBe(false);
    expect(report.preserved).toEqual({ historicalVersions: 1, exactPrinting: true, staleReview: true, staleHead: true, noStore: true, independentFullValidation: true });
    expect(report.inventoryValidations).toBe(1);
    const editStages = report.stages.filter((row) => row.operation === "edit-1").map((row) => row.stage);
    expect(editStages).toEqual(expect.arrayContaining(["admission", "write-preparation", "write-transaction", "http-save"]));
    expect(editStages).not.toContain("reference-capture");
    expect(editStages).not.toContain("reference-mapping");
    const deleteStages = report.stages.filter(row => row.operation === "delete-deck").map(row => row.stage);
    expect(deleteStages).toContain("http-delete");
    expect(deleteStages).not.toContain("reference-capture");
    expect(deleteStages).not.toContain("reference-mapping");
    expect(await fixtures()).toEqual(before);
  }, 50_000);
});
