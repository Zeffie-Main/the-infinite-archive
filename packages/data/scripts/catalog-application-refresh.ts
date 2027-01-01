// Coordinator-owned authored-offline worker pipeline; no network discovery or live database selection.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CatalogRefreshProgress } from "@mtg-tool/shared";
import {
  activateSyntheticCatalog, cancelSyntheticActivationJob, locateSyntheticActivationInputs, openSyntheticActivationStore,
  readHealthySyntheticSelection, resolveSyntheticActivationSmoke, startSyntheticActivationJob, validateSyntheticActivationSet,
  type JobTicket, type SyntheticActivationStore,
} from "./catalog-activation-coordinator.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { buildSyntheticCandidate } from "./catalog-candidate-builder.js";
import type { SyntheticRefreshConfiguration } from "./catalog-application-maintenance.js";
import { prepareSyntheticActivation } from "./catalog-activation-coordinator.js";
import { acquireSyntheticCatalogLease } from "./catalog-coordinated-backup.js";

export async function refreshSyntheticApplicationCatalog(handle: SyntheticActivationStore, configuration: SyntheticRefreshConfiguration,
  options: { signal?: AbortSignal; onProgress?: (progress: CatalogRefreshProgress) => void;
    /** Synchronous test instrumentation only. */
    fault?: (point: "after-start" | "after-build" | "after-preparation" | "after-switch" | "after-smoke") => void } = {}) {
  const lease = acquireSyntheticCatalogLease(handle);
  let db: ReturnType<typeof openSyntheticActivationStore>;
  try { db = openSyntheticActivationStore(handle); } catch (error) { lease.release(); throw error; }
  let ticket: JobTicket | undefined;
  let switched: Awaited<ReturnType<typeof activateSyntheticCatalog>> | undefined;
  const progress = (phase: CatalogRefreshProgress["phase"], records?: number) => {
    const now = new Date().toISOString();
    options.onProgress?.({ phase, phaseStartedAt: now, lastProgressAt: now,
      ...(records === undefined ? {} : { counter: { completed: records, unit: "records" } }) });
  };
  try {
    options.signal?.throwIfAborted();
    const selection = readHealthySyntheticSelection(db, true);
    ticket = startSyntheticActivationJob(db);
    options.fault?.("after-start");
    progress("staging");
    const built = await buildSyntheticCandidate({ ...configuration.candidate, signal: options.signal });
    options.fault?.("after-build");
    options.signal?.throwIfAborted();
    // Building a previously published identical head is a verified no-op, not a second switch.
    if (selection.activation.activeGenerationId === built.generation.generationId) {
      const active = await validateSyntheticActivationSet(db, selection.activation.activeSetId!);
      assert(active.dependencies.components.some(component => component.generationId === built.generation.generationId
        && component.sha256 === built.generation.sha256), "Generation ID reused for different content");
      assert.deepEqual(readHealthySyntheticSelection(db), selection, "Stale unchanged refresh");
      cancelSyntheticActivationJob(db, ticket);
      return { snapshotId: built.manifest.snapshotId, reusedActiveSnapshot: true };
    }
    progress("validating", built.manifest.records);
    const bootstrap = selection.activation.activeSetId ?? (db.prepare(
      "SELECT set_id FROM catalog_dependency_sets WHERE generation_id='legacy-baseline' AND artifact_path IS NULL"
    ).get() as { set_id: string } | undefined)?.set_id;
    assert(bootstrap, "Missing verified bootstrap dependency set");
    const current = await validateSyntheticActivationSet(db, bootstrap);
    const original = locateSyntheticActivationInputs(db, current.inputs);
    const retained = [...(original.candidate ? [original.candidate] : []), ...original.retained];
    assert(!retained.some(component => component.generationId === built.generation.generationId), "Generation ID already retained");
    await mkdir(configuration.preparationDirectory, { recursive: true });
    const prepared = await prepareSyntheticActivation(db, ticket, { ...original, candidate: built.generation, retained,
      historicalFallbackOrder: [...new Set([...(selection.activation.activeGenerationId ? [selection.activation.activeGenerationId] : []), ...original.historicalFallbackOrder])] },
      join(configuration.preparationDirectory, randomUUID()));
    ticket = prepared.ready;
    options.fault?.("after-preparation");
    options.signal?.throwIfAborted();
    progress("activating");
    switched = await activateSyntheticCatalog(db, ticket);
    // Once committed, cancellation cannot turn success into "cancelled" or skip durable smoke.
    options.fault?.("after-switch");
    const smoke = await resolveSyntheticActivationSmoke(db, switched.expected);
    assert.equal(smoke.outcome, "healthy", `Activation smoke ${smoke.outcome}`);
    options.fault?.("after-smoke");
    const lease = await createSyntheticCatalogReadStore(handle).acquire();
    try { assert.equal(lease.sourceSnapshotId, built.manifest.snapshotId, "Post-open source mismatch"); }
    finally { lease.release(); }
    return { snapshotId: built.manifest.snapshotId, reusedActiveSnapshot: false };
  } catch (error) {
    if (switched) {
      // A diagnostic exception after switch still must resolve pending-smoke before reporting failure.
      try { await resolveSyntheticActivationSmoke(db, switched.expected); } catch { /* Fail closed; startup recovery owns pending state. */ }
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { activationCommitted: true });
    }
    if (ticket) cancelSyntheticActivationJob(db, ticket);
    throw error;
  } finally { lease.release(); db.close(); }
}
