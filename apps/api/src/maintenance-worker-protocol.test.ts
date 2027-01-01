import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CatalogRefreshProgress } from "@mtg-tool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { runMaintenanceJob, type MaintenanceJob } from "./maintenance.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })),
  );
});

/** A synthetic worker entry point, so the real Worker message plumbing is tested
 * without a provider download, a real database, or any network access. */
async function stubWorker(source: string): Promise<URL> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-11-f2-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "stub-worker.mjs");
  await writeFile(path, source);
  return pathToFileURL(path);
}

const job: MaintenanceJob = {
  kind: "refresh",
  databasePath: join(tmpdir(), "unused-stub.sqlite"),
  workingDirectory: join(tmpdir(), "unused-stub"),
};

function progressMessage(completed: number, total?: number): string {
  const counter = total === undefined
    ? `{ completed: ${completed}, unit: "records" }`
    : `{ completed: ${completed}, total: ${total}, unit: "bytes" }`;
  return `{ kind: "progress", progress: { phase: "downloading", phaseStartedAt: "2026-09-12T12:00:00.000Z", lastProgressAt: "2026-09-12T12:00:05.000Z", counter: ${counter} } }`;
}

describe("background worker message protocol", () => {
  it("forwards measured progress and resolves the one terminal result", async () => {
    const workerScript = await stubWorker(`
      import { parentPort } from "node:worker_threads";
      parentPort.postMessage(${progressMessage(10, 100)});
      parentPort.postMessage(${progressMessage(50, 100)});
      parentPort.postMessage({ kind: "progress", progress: { phase: "staging", phaseStartedAt: "2026-09-12T12:00:00.000Z", lastProgressAt: "2026-09-12T12:00:06.000Z", counter: { completed: 7, unit: "records" } } });
      parentPort.postMessage({ kind: "result", result: { marker: "stub-result" } });
      await new Promise(resolve => setTimeout(resolve, 30));
      parentPort.close();
    `);
    const controller = new AbortController();
    const received: CatalogRefreshProgress[] = [];
    const result = await runMaintenanceJob(job, {
      signal: controller.signal,
      workerScript,
      onProgress: value => received.push(value),
    });

    expect((result as unknown as { marker: string }).marker).toBe("stub-result");
    expect(received.map(value => value.counter)).toEqual([
      { completed: 10, total: 100, unit: "bytes" },
      { completed: 50, total: 100, unit: "bytes" },
      { completed: 7, unit: "records" },
    ]);
    expect(received.map(value => value.phase)).toEqual(["downloading", "downloading", "staging"]);
    // The abort listener is released once the run settles.
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("ignores malformed messages and progress that arrives after the terminal result", async () => {
    const workerScript = await stubWorker(`
      import { parentPort } from "node:worker_threads";
      parentPort.postMessage("garbage");
      parentPort.postMessage({ kind: "progress" });
      parentPort.postMessage({ kind: "progress", progress: { phase: "downloading" } });
      parentPort.postMessage({ kind: "progress", progress: { phase: "invented", phaseStartedAt: "2026-09-12T12:00:00.000Z", lastProgressAt: "2026-09-12T12:00:01.000Z" } });
      parentPort.postMessage(${progressMessage(1, 2)});
      parentPort.postMessage({ kind: "result", result: { marker: "stub-result" } });
      parentPort.postMessage(${progressMessage(2, 2)});
      await new Promise(resolve => setTimeout(resolve, 30));
      parentPort.close();
    `);
    const received: number[] = [];
    const result = await runMaintenanceJob(job, {
      workerScript,
      onProgress: value => received.push(value.counter?.completed ?? -1),
    });

    expect((result as unknown as { marker: string }).marker).toBe("stub-result");
    // Only the one well-formed, still-running measurement reached the caller.
    expect(received).toEqual([1]);
  });

  it("reports a worker error message and a silent exit as failures", async () => {
    const failing = await stubWorker(`
      import { parentPort } from "node:worker_threads";
      parentPort.postMessage({ kind: "error", error: "fixture provider unavailable" });
      await new Promise(resolve => setTimeout(resolve, 30));
      parentPort.close();
    `);
    await expect(runMaintenanceJob(job, { workerScript: failing })).rejects.toThrow(
      "fixture provider unavailable",
    );

    const silent = await stubWorker(`
      import { parentPort } from "node:worker_threads";
      parentPort.close();
    `);
    await expect(runMaintenanceJob(job, { workerScript: silent })).rejects.toThrow(
      /stopped before completion/i,
    );
  });

  it("refuses an already-aborted signal and asks a running worker to stop", async () => {
    const aborted = new AbortController();
    aborted.abort(new Error("already cancelled"));
    // A pre-aborted request never starts a worker at all.
    expect(() => runMaintenanceJob(job, { signal: aborted.signal })).toThrow("already cancelled");

    const marker = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-11-f2-cancel-"));
    temporaryDirectories.push(marker);
    const markerPath = join(marker, "cancel.txt");
    const workerScript = await stubWorker(`
      import { writeFileSync } from "node:fs";
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", async message => {
        if (message !== "cancel") return;
        writeFileSync(${JSON.stringify(markerPath)}, String(message));
        await new Promise(resolve => setTimeout(resolve, 40));
        process.exit(0);
      });
      setInterval(() => {}, 1000);
    `);
    const controller = new AbortController();
    const running = runMaintenanceJob(job, { signal: controller.signal, workerScript });
    const settled = expect(running).rejects.toThrow();
    controller.abort(new Error("cancelled by test"));
    await settled;
    // The abort reached the running worker as the protocol's cancel message.
    await expect(readFile(markerPath, "utf8")).resolves.toBe("cancel");
  });
});
