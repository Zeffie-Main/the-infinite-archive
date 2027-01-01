// Internal adapter: native coherent creation and independent closure verification.
// Enrollment, destination selection and retirement remain with their own owners.
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import {
  bundleProof,
  copyManagedBackup,
  type ManagedBackupCallbacks,
  type ManagedBackupContext,
  type ManagedBackupCopyResult,
  type ManagedBackupResult,
  managedSharedComponentsDirectory,
  runManagedBackup,
  verifyManagedBackup,
} from "./catalog-managed-backup.js";
import {
  createProductionCompositionBackup,
  reclaimUnreferencedSharedComponents,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";

type ProductionSource = Omit<Parameters<typeof createProductionCompositionBackup>[0], "destinationDirectory" | "signal" | "fault" | "fast">;
type ProductionBackupManifest = Awaited<ReturnType<typeof verifyProductionCompositionBackup>>;
interface ProductionVerification {
  bundlePath: string;
  manifest: ProductionBackupManifest;
  bundleSha256: string;
  manifestSha256: string;
  verificationId: string;
}
export interface ProductionBackupResult {
  /** The verified production composition bundle root, matching the legacy backup destination. */
  backupPath: string;
  /** Manifest user.sqlite hash; never a managed pin or bundle/manifest proof hash. */
  databaseSha256: string;
  bundleFormat: "mtg-tool-catalog-composition-backup-v1";
  /** Canonical catalogEvidenceSha256 of the verified manifest; never the managed pin ID. */
  bundleId: string;
}
export type ProductionManagedBackupResult = ManagedBackupResult & { productionBackup: ProductionBackupResult };

function sameLocalPath(left: string, right: string): boolean {
  const normalize = (path: string) =>
    process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  return normalize(left) === normalize(right);
}

function productionCreateCallbacks(
  captured: ProductionSource,
  fast: boolean,
): Pick<ManagedBackupCallbacks, "createBundle"> {
  return {
    async createBundle({ bundlePath, containerPath, signal }) {
      await createProductionCompositionBackup({
        ...captured,
        destinationDirectory: bundlePath,
        sharedComponentsDirectory: join(dirname(containerPath), managedSharedComponentsDirectory),
        signal,
        ...(fast ? { fast: true } : {}),
      });
    },
  };
}

function productionVerificationCallbacks(
  captured: ProductionSource,
  onVerified?: (value: ProductionVerification) => void,
): Omit<ManagedBackupCallbacks, "createBundle"> {
  return {
    async verifyBundle({ bundlePath, signal }) {
      signal?.throwIfAborted();
      const manifest = await verifyProductionCompositionBackup(bundlePath, captured);
      signal?.throwIfAborted();
      const verificationId = randomUUID();
      const proof = await bundleProof(bundlePath);
      onVerified?.({ bundlePath, manifest, verificationId, ...proof });
      return { verificationId, ...proof };
    },
    async reclaimSharedComponents({ destinationDirectory, currentBundlePath }) {
      // Cleanup is a separate warning: a verified backup is never failed by pruning.
      try {
        await reclaimUnreferencedSharedComponents(
          join(destinationDirectory, managedSharedComponentsDirectory),
          [currentBundlePath],
        );
      } catch { /* Keep the verified publication; a later rotation retries reclamation. */ }
    },
  };
}

function productionManagedBackupCallbacks(
  source: ProductionSource,
  onVerified?: (value: ProductionVerification) => void,
): ManagedBackupCallbacks {
  // Capture the caller's authority once; later mutation must not retarget a job.
  const captured = structuredClone(source);
  return {
    ...productionCreateCallbacks(captured, false),
    ...productionVerificationCallbacks(captured, onVerified),
  };
}

export function createProductionManagedBackupCallbacks(source: ProductionSource): ManagedBackupCallbacks {
  return productionManagedBackupCallbacks(source);
}

function productionManagedBackupResult(
  result: ManagedBackupResult,
  verified: ProductionVerification | undefined,
): ProductionManagedBackupResult {
  if (!verified) throw new Error("Production backup verification result was not captured");
  if (!sameLocalPath(verified.bundlePath, result.pin.bundlePath))
    throw new Error("Production backup verification does not match the published bundle path");
  if (
    verified.bundleSha256 !== result.pin.bundleSha256 ||
    verified.manifestSha256 !== result.pin.manifestSha256 ||
    verified.verificationId !== result.pin.verificationId
  )
    throw new Error("Production backup verification does not match the published pin");
  const manifest = verified.manifest;
  const productionBackup: ProductionBackupResult = {
    backupPath: result.pin.bundlePath,
    databaseSha256: manifest.userSha256,
    bundleFormat: manifest.format,
    bundleId: catalogEvidenceSha256(manifest),
  };
  return { ...result, productionBackup };
}

/** Phase 1: create the fast bundle and journal it; the current pin and predecessor stay untouched. */
export async function copyProductionManagedBackup(
  context: ManagedBackupContext,
  source: ProductionSource,
  options: { signal?: AbortSignal } = {},
): Promise<ManagedBackupCopyResult> {
  return copyManagedBackup(context, productionCreateCallbacks(structuredClone(source), true), options);
}

/** Phase 2: fully verify the journaled candidate, then publish and retire exactly as runManagedBackup does. */
export async function verifyProductionManagedBackup(
  context: ManagedBackupContext,
  source: ProductionSource,
  options: { signal?: AbortSignal } = {},
): Promise<ProductionManagedBackupResult> {
  let verified: ProductionVerification | undefined;
  const result = await verifyManagedBackup(
    context,
    productionVerificationCallbacks(structuredClone(source), (value) => {
      verified = value;
    }),
    options,
  );
  return productionManagedBackupResult(result, verified);
}

/**
 * Run the managed coordinator with the production adapter and map only its
 * successfully published, independently verified successor. Mapping is
 * derived inside the verification callback; the published or retired payload
 * is never reopened after publication.
 */
export async function runProductionManagedBackup(
  context: ManagedBackupContext,
  source: ProductionSource,
  options: { signal?: AbortSignal } = {},
): Promise<ProductionManagedBackupResult> {
  let verified: ProductionVerification | undefined;
  const result = await runManagedBackup(
    context,
    productionManagedBackupCallbacks(source, (value) => {
      verified = value;
    }),
    options,
  );
  return productionManagedBackupResult(result, verified);
}
