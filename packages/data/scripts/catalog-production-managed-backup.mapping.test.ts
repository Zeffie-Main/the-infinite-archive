// IA70 platform-independent boundary proof for the production managed-backup
// wrapper. The Core coordinator and production composition owner are mocked at
// their exact module boundaries; the real adapter callbacks and canonical
// evidence hash execute. No filesystem, artifact or private data is read.
import { dirname, join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { InsufficientConversionCapacityError } from "../src/conversion-capacity.js";
import type { LegacyCatalogReceipt } from "../src/catalog-legacy-component.js";
import type { CatalogReferenceControlIdentity } from "../src/catalog-reference-control.js";
import type {
  ManagedBackupCallbacks,
  ManagedBackupContext,
  ManagedBackupPin,
  ManagedBackupResult,
  ManagedBundleVerification,
} from "./catalog-managed-backup.js";
import { runProductionManagedBackup } from "./catalog-production-managed-backup.js";
import { executeProductionMaintenanceJob } from "./catalog-production-maintenance.js";

const core = vi.hoisted(() => ({
  runManagedBackup: vi.fn(),
  bundleProof: vi.fn(),
  readInventory: vi.fn(),
  reconcile: vi.fn(),
  copyManagedBackup: vi.fn(),
  verifyManagedBackup: vi.fn(),
}));
const composition = vi.hoisted(() => ({
  createProductionCompositionBackup: vi.fn(),
  verifyProductionCompositionBackup: vi.fn(),
  captureRegisteredProductionClosure: vi.fn(),
  probeProductionCompositionBackupDestinationWithFingerprint: vi.fn(),
  reuseProductionBackupReviewSource: vi.fn(),
  reclaimUnreferencedSharedComponents: vi.fn(),
}));

vi.mock("./catalog-managed-backup.js", () => ({
  runManagedBackup: core.runManagedBackup,
  bundleProof: core.bundleProof,
  readInventory: core.readInventory,
  reconcile: core.reconcile,
  copyManagedBackup: core.copyManagedBackup,
  verifyManagedBackup: core.verifyManagedBackup,
  managedSharedComponentsDirectory: "managed-components",
}));
vi.mock("./catalog-production-composition-backup.js", async () => ({
  createProductionCompositionBackup: composition.createProductionCompositionBackup,
  verifyProductionCompositionBackup: composition.verifyProductionCompositionBackup,
  captureRegisteredProductionClosure: composition.captureRegisteredProductionClosure,
  probeProductionCompositionBackupDestinationWithFingerprint:
    composition.probeProductionCompositionBackupDestinationWithFingerprint,
  reuseProductionBackupReviewSource: composition.reuseProductionBackupReviewSource,
  productionBackupReviewSourceSchema: (await import("zod")).z.strictObject({}),
  reclaimUnreferencedSharedComponents: composition.reclaimUnreferencedSharedComponents,
}));

const hash = (character: string) => character.repeat(64);
const selectionSha256 = hash("a");
const bundleSha256 = hash("b");
const manifestSha256 = hash("c");
const databaseSha256 = hash("d");
const identity = { dev: "1", ino: "2", birthtimeNs: "3" };
const operationId = "operation-1";
const containerPath = resolve("fixture", "destination", "managed-backup-1");
const bundlePath = join(containerPath, "bundle");
const productionManifest = {
  format: "mtg-tool-catalog-composition-backup-v1",
  userSha256: databaseSha256,
};

const context: ManagedBackupContext = {
  enrollment: "managed-selection",
  selection: {
    format: "mtg-tool-application-selection-v1",
    path: resolve("fixture", "selection.json"),
    sha256: selectionSha256,
  },
  stateDirectory: resolve("fixture", "state"),
  destinationDirectory: resolve("fixture", "destination"),
  quarantineRoot: resolve("fixture", "trash"),
  protectedFiles: [
    { path: resolve("fixture", "initialization.json"), sha256: selectionSha256, role: "config" },
  ],
};

interface SourceFixture {
  userPath: string;
  controls: CatalogReferenceControlIdentity;
  legacy: LegacyCatalogReceipt;
}

function createSource(): SourceFixture {
  return {
    userPath: resolve("fixture", "user.sqlite"),
    controls: {
      format: "mtg-tool-catalog-store-v1",
      storeId: "store-1",
      originUserSha256: hash("1"),
      schemaSha256: hash("2"),
    },
    legacy: {
      identity: {
        path: resolve("fixture", "components", "legacy-catalog.sqlite"),
        format: "mtg-tool-catalog-legacy-v1",
        schemaVersion: 1,
        normalizationVersion: "1",
        runtimeVersion: "1",
        sourceManifestSha256: hash("3"),
        sha256: hash("4"),
        sizeBytes: 128,
      },
      schemaSha256: hash("5"),
      originDatabaseSha256: hash("6"),
      sourceSnapshotIds: ["snapshot-1"],
      rows: [{ table: "oracle_cards", rows: 1, sha256: hash("7") }],
      sequencesSha256: hash("8"),
    },
  };
}

function createPin(overrides: Partial<ManagedBackupPin> = {}): ManagedBackupPin {
  return {
    pinId: "pin-current",
    selectionPath: context.selection.path,
    selectionSha256,
    destinationDirectory: context.destinationDirectory,
    destinationIdentity: identity,
    containerPath,
    bundlePath,
    containerIdentity: identity,
    bundleSha256,
    manifestSha256,
    verificationId: "verification-1",
    verifiedAt: "2026-10-21T00:00:00.000Z",
    ...overrides,
  };
}

function pinFromVerification(
  verification: ManagedBundleVerification,
  overrides: Partial<ManagedBackupPin> = {},
): ManagedBackupPin {
  return createPin({
    verificationId: verification.verificationId,
    bundleSha256: verification.bundleSha256,
    manifestSha256: verification.manifestSha256,
    ...overrides,
  });
}

interface CoordinatorOptions {
  capturePath?: string;
  pin?: Partial<ManagedBackupPin>;
  retirement?: ManagedBackupResult["retirement"];
  previousPinId?: string | null;
  skipVerification?: boolean;
}

// A mock coordinator that drives the real adapter callbacks, then returns the
// production pin/proof that the wrapper must validate before mapping.
function coordinate(options: CoordinatorOptions = {}): void {
  const capturePath = options.capturePath ?? bundlePath;
  core.runManagedBackup.mockImplementation(async (_context, callbacks: ManagedBackupCallbacks) => {
    await callbacks.createBundle({
      bundlePath: capturePath,
      containerPath: dirname(capturePath),
      operationId,
    });
    if (options.skipVerification)
      return {
        status: "published",
        pin: createPin({ bundlePath: capturePath, ...options.pin }),
        previousPinId: options.previousPinId ?? null,
        retirement: options.retirement ?? { status: "none" },
      };
    const verification = await callbacks.verifyBundle({
      bundlePath: capturePath,
      containerPath: dirname(capturePath),
      operationId,
    });
    return {
      status: "published",
      pin: pinFromVerification(verification, { bundlePath: capturePath, ...options.pin }),
      previousPinId: options.previousPinId ?? null,
      retirement: options.retirement ?? { status: "none" },
    };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  composition.createProductionCompositionBackup.mockResolvedValue(undefined);
  composition.verifyProductionCompositionBackup.mockResolvedValue(productionManifest);
  core.bundleProof.mockResolvedValue({ bundleSha256, manifestSha256 });
});

describe("production managed backup mapping", () => {
  it("maps the verified production result and preserves pending retirement by identity", async () => {
    const pendingRetirement: ManagedBackupResult["retirement"] = {
      status: "pending",
      notice: "predecessor disposition is unverified",
      sourcePath: resolve("fixture", "destination", "managed-backup-previous"),
      safeToDelete: false,
    };
    coordinate({ retirement: pendingRetirement, previousPinId: "pin-previous" });

    const result = await runProductionManagedBackup(context, createSource());

    expect(result.status).toBe("published");
    expect(result.previousPinId).toBe("pin-previous");
    expect(result.retirement).toBe(pendingRetirement);
    expect(result.productionBackup.backupPath).toBe(result.pin.bundlePath);
    expect(result.productionBackup.databaseSha256).toBe(databaseSha256);
    expect(result.productionBackup.bundleFormat).toBe(productionManifest.format);
    expect(result.productionBackup.bundleId).toBe(catalogEvidenceSha256(productionManifest));
    expect(result.productionBackup.bundleId).not.toBe(result.pin.pinId);
    expect(result.productionBackup.bundleId).not.toBe(result.pin.bundleSha256);
    expect(result.productionBackup.bundleId).not.toBe(result.pin.manifestSha256);
  });

  it("refuses a publication when no verification result was captured", async () => {
    coordinate({ skipVerification: true });

    await expect(runProductionManagedBackup(context, createSource())).rejects.toThrow(
      "verification result was not captured",
    );
    expect(composition.verifyProductionCompositionBackup).not.toHaveBeenCalled();
  });

  it("refuses a verified capture whose bundle path differs from the published pin", async () => {
    coordinate({ pin: { bundlePath: resolve("fixture", "destination", "managed-backup-2", "bundle") } });

    await expect(runProductionManagedBackup(context, createSource())).rejects.toThrow(
      "does not match the published bundle path",
    );
  });

  it.each([
    ["bundle proof", { bundleSha256: hash("e") }],
    ["manifest proof", { manifestSha256: hash("e") }],
  ])("refuses a mismatched %s", async (_label, pin) => {
    coordinate({ pin });

    await expect(runProductionManagedBackup(context, createSource())).rejects.toThrow(
      "does not match the published pin",
    );
  });

  it("refuses a mismatched verification ID", async () => {
    coordinate({ pin: { verificationId: "verification-other" } });

    await expect(runProductionManagedBackup(context, createSource())).rejects.toThrow(
      "does not match the published pin",
    );
  });

  it("rejects a creation failure without a mapped success", async () => {
    composition.createProductionCompositionBackup.mockRejectedValue(new Error("create failed"));
    core.runManagedBackup.mockImplementation(async (_context, callbacks: ManagedBackupCallbacks) => {
      await callbacks.createBundle({ bundlePath, containerPath, operationId });
      throw new Error("unreachable");
    });

    await expect(runProductionManagedBackup(context, createSource())).rejects.toThrow("create failed");
    expect(composition.verifyProductionCompositionBackup).not.toHaveBeenCalled();
    expect(core.bundleProof).not.toHaveBeenCalled();
  });

  it("rejects a verification failure without a mapped success", async () => {
    composition.verifyProductionCompositionBackup.mockRejectedValue(new Error("verify failed"));
    coordinate();

    await expect(runProductionManagedBackup(context, createSource())).rejects.toThrow("verify failed");
    expect(core.bundleProof).not.toHaveBeenCalled();
  });

  it("rejects a mid-flight abort before verification without a mapped success", async () => {
    const controller = new AbortController();
    core.runManagedBackup.mockImplementation(async (_context, callbacks: ManagedBackupCallbacks) => {
      await callbacks.createBundle({ bundlePath, containerPath, operationId });
      controller.abort();
      const verification = await callbacks.verifyBundle({
        bundlePath,
        containerPath,
        operationId,
        signal: controller.signal,
      });
      return {
        status: "published",
        pin: pinFromVerification(verification),
        previousPinId: null,
        retirement: { status: "none" },
      };
    });

    await expect(
      runProductionManagedBackup(context, createSource(), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(core.runManagedBackup.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
    expect(composition.verifyProductionCompositionBackup).not.toHaveBeenCalled();
  });

  it("captures caller source authority once and ignores later mutation", async () => {
    const source = createSource();
    const original = structuredClone(source);
    core.runManagedBackup.mockImplementation(async (_context, callbacks: ManagedBackupCallbacks) => {
      source.userPath = resolve("fixture", "mutated.sqlite");
      source.controls.storeId = "mutated-store";
      source.legacy.identity.sha256 = hash("9");
      source.legacy.rows.push({ table: "printings", rows: 1, sha256: hash("e") });
      await callbacks.createBundle({ bundlePath, containerPath, operationId });
      const verification = await callbacks.verifyBundle({ bundlePath, containerPath, operationId });
      return {
        status: "published",
        pin: pinFromVerification(verification),
        previousPinId: null,
        retirement: { status: "none" },
      };
    });

    await runProductionManagedBackup(context, source);

    const created = composition.createProductionCompositionBackup.mock.calls[0]?.[0];
    expect(created).toMatchObject(original);
    const verifiedAuthority = composition.verifyProductionCompositionBackup.mock.calls[0]?.[1];
    expect(verifiedAuthority).toEqual(original);
    expect(verifiedAuthority).not.toBe(source);
    expect(verifiedAuthority.controls).not.toBe(source.controls);
    expect(verifiedAuthority.legacy.rows).not.toBe(source.legacy.rows);
  });

  it("refuses capacity before a managed copy when no candidate exists", async () => {
    core.readInventory.mockResolvedValue({
      enrolled: true,
      current: null,
      pendingRetirement: null,
      journal: null,
      candidates: [],
    });
    core.reconcile.mockResolvedValue({ status: "clean", current: null });
    composition.probeProductionCompositionBackupDestinationWithFingerprint.mockResolvedValue({
      capacity: {
        availableBytes: "0",
        requiredAdditionalBytes: "268435456",
        sourceBytes: 0,
        estimate: "8x-input-plus-256MiB-not-a-reservation",
        sufficient: false,
      },
    });
    const onVerifying = vi.fn();
    const job = {
      kind: "managed-backup",
      handle: createSource(),
      destination: resolve("fixture", "unused.bundle"),
      context,
    } as unknown as Parameters<typeof executeProductionMaintenanceJob>[0];

    await expect(executeProductionMaintenanceJob(job, { onVerifying })).rejects.toBeInstanceOf(
      InsufficientConversionCapacityError,
    );
    expect(composition.probeProductionCompositionBackupDestinationWithFingerprint).toHaveBeenCalledTimes(1);
    expect(core.copyManagedBackup).not.toHaveBeenCalled();
    expect(core.verifyManagedBackup).not.toHaveBeenCalled();
    expect(onVerifying).not.toHaveBeenCalled();
  });
});
