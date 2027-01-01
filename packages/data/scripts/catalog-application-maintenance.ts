// Slice 5H.4: injected authored-offline stores. Never a production pathname selector.
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import type { CatalogMaintenanceStore } from "../src/catalog-maintenance-store.js";
import { countCatalogCardNames } from "../src/catalog-search.js";
import { catalogRefreshProgressSchema } from "@mtg-tool/shared";
import { z } from "zod";
import { openSyntheticActivationStore, readSyntheticActivationState, resolveSyntheticActivationSmoke, type SyntheticActivationStore } from "./catalog-activation-coordinator.js";
import { readReferenceToken } from "./catalog-reference-epochs.js";
import { acquireSyntheticCatalogLease } from "./catalog-coordinated-backup.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import type { CandidateBuildOptions } from "./catalog-candidate-builder.js";

export interface SyntheticRefreshConfiguration {
  candidate: Omit<CandidateBuildOptions, "signal" | "fault">;
  preparationDirectory: string;
}
export type SyntheticMaintenanceJob =
  | { kind: "refresh"; handle: SyntheticActivationStore; configuration: SyntheticRefreshConfiguration }
  | { kind: "backup"; handle: SyntheticActivationStore; destination: string };

const refreshResult = z.strictObject({ snapshotId: z.string().min(1), reusedActiveSnapshot: z.boolean() });
const backupResult = z.strictObject({ backupPath: z.string().min(1), databaseSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  bundleFormat: z.literal("mtg-tool-synthetic-coordinated-backup-v1"), bundleId: z.string().regex(/^[0-9a-f]{64}$/u) });

/** Wait for a clean worker exit as well as one validated terminal receipt. */
export function runSyntheticMaintenanceWorker(job: SyntheticMaintenanceJob, options: Parameters<CatalogMaintenanceStore["refresh"]>[0] = {}) {
  options.signal?.throwIfAborted();
  return new Promise<z.infer<typeof refreshResult> | z.infer<typeof backupResult>>((resolve, reject) => {
    const entry = new URL("./catalog-application-maintenance-worker.ts", import.meta.url).href;
    const worker = new Worker(`const {workerData}=require('node:worker_threads');
      import('tsx/esm/api').then(({register})=>{register();return import(workerData.entry);}).catch(error=>{throw error;});`,
      { eval: true, workerData: { entry, job } });
    let result: z.infer<typeof refreshResult> | z.infer<typeof backupResult> | undefined;
    let failure: Error | undefined;
    let terminal = false;
    const cancel = () => worker.postMessage("cancel");
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    worker.on("message", (message: unknown) => {
      if (terminal || !message || typeof message !== "object") return;
      const value = message as { kind?: unknown; progress?: unknown; result?: unknown; error?: unknown; activationCommitted?: unknown };
      if (value.kind === "progress") {
        const parsed = catalogRefreshProgressSchema.safeParse(value.progress);
        // An observer is diagnostic; it cannot interrupt smoke after a committed switch.
        if (parsed.success) { try { options.onProgress?.(parsed.data); } catch { /* Observer failure does not change worker outcome. */ } }
      } else if (value.kind === "result") {
        terminal = true;
        const parsed = (job.kind === "refresh" ? refreshResult : backupResult).safeParse(value.result);
        if (parsed.success) result = parsed.data;
        else failure = new Error("Invalid coordinated worker receipt");
      } else if (value.kind === "error") {
        terminal = true;
        failure = Object.assign(new Error(typeof value.error === "string" ? value.error : "Coordinated worker failed"),
          { activationCommitted: value.activationCommitted === true });
      }
    });
    worker.on("error", error => { failure = error; });
    worker.on("exit", code => {
      options.signal?.removeEventListener("abort", cancel);
      if (code !== 0) reject(failure ?? new Error(`Coordinated worker stopped (${code}); recovery may be required`));
      else if (failure) reject(failure);
      else if (result) resolve(result);
      else reject(new Error("Coordinated worker stopped before completion; recovery may be required"));
    });
  });
}

export function createSyntheticCatalogMaintenanceStore(input: SyntheticActivationStore,
  configuration: SyntheticRefreshConfiguration): CatalogMaintenanceStore {
  const handle = structuredClone(input);
  const configured = structuredClone(configuration);
  const reader = createSyntheticCatalogReadStore(handle);
  return {
    async recover() {
      const lease = acquireSyntheticCatalogLease(handle);
      let db: ReturnType<typeof openSyntheticActivationStore> | undefined;
      try {
        db = openSyntheticActivationStore(handle);
        const expected = db.transaction(() => ({ reference: readReferenceToken(db!), activation: readSyntheticActivationState(db!) }))();
        if (expected.activation.state === "pending-smoke") await resolveSyntheticActivationSmoke(db, expected);
        // A blocked selection stays visible to health/status, while ordinary readers/writers fail closed.
      } finally { db?.close(); lease.release(); }
    },
    async status() {
      for (let attempt = 0; attempt < 3; attempt++) {
      const db = openSyntheticActivationStore(handle, true);
      let state: ReturnType<typeof readSyntheticActivationState>;
      try { state = readSyntheticActivationState(db); } finally { db.close(); }
      if (state.state !== "healthy") return { active: null, availability: state.state };
      if (!state.activeGenerationId) return { active: null, availability: "unavailable" };
      let lease: Awaited<ReturnType<typeof reader.acquire>>;
      try { lease = await reader.acquire(); }
      catch (error) {
        // Activation can gate ordinary reads between the status read and acquisition.
        // Re-read persisted availability instead of hiding maintenance behind a transient 503.
        if (attempt < 2) continue;
        const latest = openSyntheticActivationStore(handle, true);
        try {
          const current = readSyntheticActivationState(latest);
          if (current.state !== "healthy") return { active: null, availability: current.state };
        } finally { latest.close(); }
        throw error;
      }
      try {
        const row = lease.connection.sqlite.prepare(`SELECT provider,feed,provider_updated_at,retrieved_at,content_sha256
          FROM source_snapshots WHERE id=?`).get(lease.sourceSnapshotId) as {
          provider: string; feed: string; provider_updated_at: string | null; retrieved_at: string; content_sha256: string;
        } | undefined;
        assert(row, "Missing authoritative maintenance source");
        return { availability: "healthy", active: { snapshotId: lease.sourceSnapshotId, provider: row.provider, feed: row.feed,
          providerUpdatedAt: row.provider_updated_at, retrievedAt: row.retrieved_at, contentSha256: row.content_sha256,
          distinctCardNames: countCatalogCardNames(lease.connection) } };
      } finally { lease.release(); }
      }
      throw new Error("Maintenance status could not capture a coherent selection");
    },
    async refresh(options) {
      return refreshResult.parse(await runSyntheticMaintenanceWorker({ kind: "refresh", handle, configuration: configured }, options));
    },
    async backup(destination) {
      return backupResult.parse(await runSyntheticMaintenanceWorker({ kind: "backup", handle, destination }));
    },
  };
}
