// Slice 5G.1: verified synthetic adapter for card/set readers. No production cutover.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { CatalogReadLease, CatalogReadStore } from "../src/catalog-read-store.js";
import { createCatalogReadView } from "../src/catalog-read-view.js";
import {
  captureSyntheticActivationSnapshot, locateSyntheticActivationInputs, openSyntheticActivationStore,
  readSyntheticActivationState, type SyntheticActivationStore, validateSyntheticActivationSet,
} from "./catalog-activation-coordinator.js";
import { wishlistCoverFaces } from "../src/wishlist-schema.js";
import { acquireSyntheticCatalogLease } from "./catalog-coordinated-backup.js";
import { splitBundleCatalogPath } from "./catalog-migration-split-bundle.js";
import { readReferenceToken } from "./catalog-reference-epochs.js";

export function createSyntheticCatalogReadStore(input: SyntheticActivationStore): CatalogReadStore {
  const handle = structuredClone(input);
  return {
    async acquire(): Promise<CatalogReadLease> {
      const retention = acquireSyntheticCatalogLease(handle);
      let sqlite: ReturnType<typeof openSyntheticActivationStore> | undefined;
      try {
        sqlite = openSyntheticActivationStore(handle, true);
        sqlite.exec("BEGIN");
        // The first SELECT fixes the user WAL snapshot before any asynchronous verification.
        const state = readSyntheticActivationState(sqlite);
        const reference = readReferenceToken(sqlite);
        assert.equal(state.state, "healthy", "Catalog head temporarily unavailable: smoke/recovery required");
        assert(state.activeGenerationId && state.activeSetId, "Catalog unavailable: no active head");
        const prepared = await validateSyntheticActivationSet(sqlite, state.activeSetId);
        const inputs = locateSyntheticActivationInputs(sqlite, prepared.inputs);
        const snapshot = await captureSyntheticActivationSnapshot(sqlite, inputs.bundleDirectory);
        // validateSyntheticActivationSet has just re-resolved the immutable
        // component proofs. Resolution depends on family/key and the set's
        // fixed inputs/pins, not on which user rows refer to that key. Check the
        // current snapshot's complete key coverage against those verified
        // proofs instead of scanning the same catalog closure a second time.
        const proofKey = (family: string, key: readonly (string | number)[]) => JSON.stringify([family, key]);
        const registered = new Map(prepared.dependencies.mappings.map(mapping => [proofKey(mapping.family, mapping.key), mapping]));
        const dependencies = { ...prepared.dependencies, mappings: snapshot.inventory.requirements.map(requirement => {
          const mapping = registered.get(proofKey(requirement.family, requirement.key));
          assert(mapping, "Current references are not covered by the active dependency set");
          return { ...mapping, references: requirement.references };
        }) };
        assert.equal(dependencies.candidateGenerationId, state.activeGenerationId);
        const selected = dependencies.components.find(component => component.generationId === state.activeGenerationId)!;
        const source = state.activeGenerationId === "legacy-baseline"
          ? dependencies.controlState.copiedCatalogHeads.find(head => head.provider === "scryfall" && head.feed === "all_cards")?.sourceSnapshotId
          : selected.sources[0]?.id;
        assert(typeof source === "string", "Catalog unavailable: no authoritative source");
        const paths = new Map([
          ["legacy-baseline", join(inputs.bundleDirectory, splitBundleCatalogPath)],
          ...[...(inputs.candidate ? [inputs.candidate] : []), ...inputs.retained].map(component => [component.generationId, component.path] as const),
        ]);
        const displayOrder = [...new Set([state.activeGenerationId, ...inputs.historicalFallbackOrder])];
        // Retention is broader than permission to supply ordinary missing facts.
        const order = [...new Set([...displayOrder, ...dependencies.components.map(component => component.generationId)])];
        const components = order.map(generationId => {
          const path = paths.get(generationId);
          assert(path, "Missing authorized reader component");
          const descriptor = dependencies.components.find(component => component.generationId === generationId)!;
          return { generationId, path, sourceSnapshotIds: descriptor.sources.map(row => row.id as string) };
        });
        const presentations = sqlite.prepare("SELECT DISTINCT artwork_printing_id AS printingId,artwork_face_index AS faceIndex FROM deck_presentations WHERE artwork_printing_id IS NOT NULL").all() as { printingId: string; faceIndex: number }[];
        if (sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collection_presentations'").get())
          presentations.push(...sqlite.prepare("SELECT DISTINCT cover_printing_id AS printingId,cover_face_index AS faceIndex FROM named_collection_presentations WHERE cover_printing_id IS NOT NULL").all() as { printingId: string; faceIndex: number }[]);
        presentations.push(...wishlistCoverFaces(sqlite));
        const uniquePresentations = [...new Map(presentations.map(presentation => [JSON.stringify([presentation.printingId, presentation.faceIndex]), presentation])).values()];
        const originalArt = uniquePresentations.map(presentation => {
          const mapping = dependencies.mappings.find(item => item.family === "image"
            && JSON.stringify(item.key) === JSON.stringify([presentation.printingId, presentation.faceIndex]));
          assert(mapping, "Saved original art has no verified mapping");
          return { ...presentation, generationId: mapping.generationId };
        });
        const connection = createCatalogReadView(sqlite, components, source, originalArt, displayOrder.length);
        let released = false;
        return {
          connection, storeId: reference.storeId, generationId: state.activeGenerationId, dependencySetId: state.activeSetId,
          activationSequence: state.activationSequence, referenceEpoch: reference.referenceEpoch, gateRevision: reference.gateRevision,
          sourceSnapshotId: source, retainedGenerationIds: order,
          release() {
            if (released) return;
            released = true;
            try { connection.close(); } finally { retention.release(); }
          },
        };
      } catch (error) {
        try { if (sqlite?.open) sqlite.close(); } finally { retention.release(); }
        throw error;
      }
    },
  };
}
