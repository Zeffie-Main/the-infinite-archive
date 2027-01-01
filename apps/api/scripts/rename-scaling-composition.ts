// Authored IA-85 five-component composition helper. Builds four independently
// sealed candidates plus the preserved legacy component and activates the real
// 1/2/5-member production composition. No private data, provider, live API or
// copy/edit of an existing candidate. Caller owns timing and report writing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionComposition,
  switchProductionActivation,
} from "../../../packages/data/src/catalog-production-activation.js";
import { createLegacyCatalogCache } from "../../../packages/data/src/catalog-legacy-component.js";
import type { ProductionMappingComponent } from "../../../packages/data/src/catalog-production-mapping.js";
import { validateCatalogReferenceControl } from "../../../packages/data/src/catalog-reference-control.js";
import {
  buildProductionCandidate,
  createProductionCandidateCache,
  type ProductionCandidateOptions,
} from "../../../packages/data/scripts/catalog-production-candidate.js";
import { readProductionApplicationHandle } from "../../../packages/data/scripts/catalog-production-application.js";

type Handle = Awaited<ReturnType<typeof readProductionApplicationHandle>>;
type ActivationConnection = Parameters<typeof prepareProductionCompositionActivation>[0];
type CandidateCache = ReturnType<typeof createProductionCandidateCache>;
type CandidateLease = Awaited<ReturnType<CandidateCache["acquire"]>>;
type LegacyCache = ReturnType<typeof createLegacyCatalogCache>;
type LegacyLease = Awaited<ReturnType<LegacyCache["acquire"]>>;
type CandidateBuild = Awaited<ReturnType<typeof buildProductionCandidate>>;

export interface CandidateProfile {
  readonly generationId: string;
  readonly archivePath: string;
  readonly archiveBytes: number;
  readonly directoryBytes: number;
  readonly build: CandidateBuild;
  readonly cache: CandidateCache;
  readonly lease: CandidateLease;
  readonly component: ProductionMappingComponent;
}

export interface LegacyProfile {
  readonly receipt: Handle["legacy"];
  readonly cache: LegacyCache;
  readonly lease: LegacyLease;
  readonly sourceSnapshotId: string;
  readonly component: ProductionMappingComponent;
}

export interface ScalingScenario {
  readonly name: string;
  readonly members: number;
  readonly components: readonly ProductionMappingComponent[];
  readonly currentGenerationId: string;
  readonly historicalFallbackOrder: readonly string[];
  readonly legacySourceSnapshotId?: string;
  readonly expectedGenerationIds: readonly string[];
}

export interface ActivatedScenario {
  readonly setId: string;
  readonly members: number;
  readonly generationIds: readonly string[];
  readonly pins: number;
  readonly referenceOrigins: number;
  readonly state: string;
}

export interface CompositionProfile {
  readonly candidatePrintings: number;
  readonly candidates: readonly CandidateProfile[];
  readonly legacy: LegacyProfile;
  readonly scenarios: readonly ScalingScenario[];
  activate(scenario: ScalingScenario): ActivatedScenario;
  close(): void;
}

const seedPath = new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url);

function uuid(prefix: number, candidate: number, row: number): string {
  const tail = (candidate * 1000 + row + 1).toString(16).padStart(12, "0");
  return `${prefix}0000000-0000-4000-8000-${tail}`;
}

function rowsFor(seed: Record<string, unknown>, candidate: number, printings: number) {
  const oracleId = uuid(9, candidate, 0);
  return Array.from({ length: printings }, (_, index) => ({
    ...seed,
    id: uuid(8, candidate, index),
    oracle_id: oracleId,
    name: `IA-85 Authored Candidate ${candidate + 1} ${String(index + 1).padStart(4, "0")}`,
    set: "ia85",
    set_name: "IA-85 Authored Scaling",
    collector_number: `ia85-${candidate + 1}-${index + 1}`,
  }));
}

async function treeBytes(path: string): Promise<number> {
  const info = await stat(path);
  if (info.isFile()) return info.size;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true }))
    total += await treeBytes(join(path, entry.name));
  return total;
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function buildCompositionProfile(input: {
  fixtureRoot: string;
  userRoot: string;
  handle: Handle;
  activation: ActivationConnection;
  candidatePrintings: number;
  readLegacySourceSnapshotId: (lease: LegacyLease) => string;
}): Promise<CompositionProfile> {
  assert(
    Number.isInteger(input.candidatePrintings) && [100, 500].includes(input.candidatePrintings),
    "Authored candidate size must be 100 or 500 printings",
  );
  validateCatalogReferenceControl(
    input.activation,
    input.handle.controls,
    productionCompositionExtensionFor(input.activation),
  );
  const seedText = await readFile(seedPath, "utf8");
  const seed = JSON.parse(seedText.split("\n")[0]!) as Record<string, unknown>;
  const archiveDirectory = join(input.fixtureRoot, "ia85-scaling", "archives");
  await mkdir(archiveDirectory, { recursive: true });
  const candidates: CandidateProfile[] = [];
  let legacyCache: LegacyCache | undefined;
  let legacyLease: LegacyLease | undefined;
  try {
    for (let index = 0; index < 4; index += 1) {
      const generationId = `ia85-candidate-${index + 1}`;
      const rows = rowsFor(seed, index, input.candidatePrintings);
      const bytes = gzipSync(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
      const archivePath = join(archiveDirectory, `${generationId}.jsonl.gz`);
      await writeFile(archivePath, bytes, { flag: "wx" });
      const retrievedAt = `2026-10-18T12:0${index + 1}:00.000Z`;
      const options: ProductionCandidateOptions = {
        kind: "authored-offline-archive",
        directory: join(input.userRoot, "components", generationId),
        generationId,
        compressedFilePath: archivePath,
        compressedSha256: hashBytes(bytes),
        retrievedAt,
        batchSize: 100,
        minimumRecords: input.candidatePrintings,
        bulkItem: {
          id: `40000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          type: "all_cards",
          name: "IA-85 authored scaling candidate",
          updated_at: retrievedAt,
          compressed_size: bytes.length,
          jsonl_download_uri: "https://data.scryfall.io/never-requested-ia85-scaling.gz",
        },
      };
      const build = await buildProductionCandidate(options);
      const cache = createProductionCandidateCache(build.manifest);
      let lease: CandidateLease;
      try {
        lease = await cache.acquire(build.identity);
      } catch (error) {
        cache.close();
        throw error;
      }
      candidates.push({
        generationId,
        archivePath,
        archiveBytes: bytes.length,
        directoryBytes: await treeBytes(options.directory),
        build,
        cache,
        lease,
        component: { kind: "candidate", generationId, manifest: build.manifest, lease },
      });
    }
    legacyCache = createLegacyCatalogCache(input.handle.legacy);
    legacyLease = await legacyCache.acquire(input.handle.legacy.identity);
    const legacySourceSnapshotId = input.readLegacySourceSnapshotId(legacyLease);
    assert(legacySourceSnapshotId && legacySourceSnapshotId !== "undefined", "Legacy source head required");
    const legacy: LegacyProfile = {
      receipt: input.handle.legacy,
      cache: legacyCache,
      lease: legacyLease,
      sourceSnapshotId: legacySourceSnapshotId,
      component: {
        kind: "legacy",
        generationId: "legacy-baseline",
        receipt: input.handle.legacy,
        lease: legacyLease,
      },
    };
    const [first, second, third, fourth] = candidates;
    assert(first && second && third && fourth, "Four authored candidates required");
    const scenarios: ScalingScenario[] = [
      {
        name: "one-member",
        members: 1,
        components: [legacy.component],
        currentGenerationId: "legacy-baseline",
        historicalFallbackOrder: [],
        legacySourceSnapshotId,
        expectedGenerationIds: ["legacy-baseline"],
      },
      {
        name: "two-member",
        members: 2,
        components: [first.component, legacy.component],
        currentGenerationId: first.generationId,
        historicalFallbackOrder: ["legacy-baseline"],
        expectedGenerationIds: [first.generationId, "legacy-baseline"],
      },
      {
        name: "five-member",
        members: 5,
        components: [first.component, second.component, third.component, fourth.component, legacy.component],
        currentGenerationId: first.generationId,
        historicalFallbackOrder: [
          fourth.generationId,
          third.generationId,
          second.generationId,
          "legacy-baseline",
        ],
        expectedGenerationIds: [
          first.generationId,
          second.generationId,
          third.generationId,
          fourth.generationId,
          "legacy-baseline",
        ],
      },
    ];
    let closed = false;
    return {
      candidatePrintings: input.candidatePrintings,
      candidates,
      legacy,
      scenarios,
      activate(scenario) {
        const activationInput = {
          components: [...scenario.components],
          currentGenerationId: scenario.currentGenerationId,
          historicalFallbackOrder: [...scenario.historicalFallbackOrder],
          ...(scenario.legacySourceSnapshotId === undefined
            ? {}
            : { legacySourceSnapshotId: scenario.legacySourceSnapshotId }),
        };
        const prepared = prepareProductionCompositionActivation(input.activation, activationInput);
        const pending = switchProductionActivation(input.activation, prepared);
        const healthy = completeProductionCompositionSmoke(input.activation, pending, activationInput);
        const composition = readProductionComposition(input.activation, healthy.head.activeSetId!);
        assert.equal(healthy.head.state, "healthy", "Scenario activation did not become healthy");
        assert.equal(composition.members.length, scenario.members, "Composition member count changed");
        assert.deepEqual(
          composition.members.map((member) => member.generationId).sort(),
          [...scenario.expectedGenerationIds].sort(),
          "Composition generation closure changed",
        );
        const referenceOrigins = input.activation
          .prepare("SELECT count(*) FROM catalog_reference_origins")
          .pluck()
          .get() as number;
        return {
          setId: healthy.head.activeSetId!,
          members: composition.members.length,
          generationIds: composition.members.map((member) => member.generationId),
          pins: composition.referencePins.length,
          referenceOrigins,
          state: healthy.head.state,
        };
      },
      close() {
        if (closed) return;
        closed = true;
        for (const candidate of candidates) {
          candidate.lease.release();
          candidate.cache.close();
        }
        legacy.lease.release();
        legacy.cache.close();
      },
    };
  } catch (error) {
    for (const candidate of candidates) {
      try {
        candidate.lease.release();
        candidate.cache.close();
      } catch {
        // Preserve the original construction failure.
      }
    }
    try {
      legacyLease?.release();
      legacyCache?.close();
    } catch {
      // Preserve the original construction failure.
    }
    throw error;
  }
}
