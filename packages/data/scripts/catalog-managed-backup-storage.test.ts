// IA70 authored proof for the read-only managed-recovery storage observation.
// Every fixture is registered before writes, uses only authored files, and is
// released by the producer. No private store, Trash payload or live application
// is read. The shared maintenance owner performs the native quarantine gate.
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFailed } from "vitest";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import {
  type ManagedBackupContext,
  type ManagedBackupPin,
  type ManagedFileIdentity,
  managedBackupJournalFormat,
  managedBackupOperationFormat,
  managedBackupOwnerFormat,
  managedBackupSelectionFormat,
  managedBackupStateFormat,
} from "./catalog-managed-backup.js";
import { readManagedBackupStorage } from "./catalog-managed-backup-storage.js";

const budgetBytes = 8 * 1024 ** 2;
const observedAt = new Date("2026-10-21T12:00:00.000Z");
let artifactRoot: string | undefined;
let artifactId: string | undefined;
let artifactFailed = false;

beforeEach(() => {
  onTestFailed(() => {
    artifactFailed = true;
  });
});

beforeAll(async () => {
  const path = join(projectRoot, ".local", "managed-artifacts", `managed-backup-storage-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path,
    kind: "runtime-proof",
    group: "IA70-managed-backup-storage",
    reserveOnly: true,
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "packages/data/scripts/catalog-managed-backup-storage.test.ts",
      purpose:
        "Authored count/byte observation proof for exact owned managed-recovery containers and outside-Trash metadata, including refusal and cancellation",
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    },
  });
  artifactId = entry.id;
  artifactRoot = path;
  try {
    await mkdir(path);
  } catch (error) {
    artifactFailed = true;
    throw error;
  }
});

afterAll(async () => {
  if (!artifactId || !artifactRoot) return;
  const finished = await withBusyRetry(() => finishArtifact(projectRoot, artifactId!, artifactFailed ? "failed" : "passed"));
  const maintenance = await withBusyRetry(async () => {
    const result = await maintainArtifacts(projectRoot, () => {});
    if (result?.error) throw new Error(result.error);
    return result;
  });
  const registry = await withBusyRetry(() => artifactStatus(projectRoot));
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  expect(entry).toBeTruthy();
  if (!entry) throw new Error("Managed storage artifact entry is absent");
  // Quarantine into the Desktop Trash needs Windows delete access; elsewhere the registry keeps the entry complete.
  if (process.platform !== "win32") return;
  expect(entry.state).toBe("quarantined");
  expect(entry.path).toBe(artifactRoot);
  expect(entry.batch && entry.destination).toBeTruthy();
  expect(entry.seal).toMatch(/^[a-f0-9]{64}$/u);
  expect(Number(entry.bytes)).toBeGreaterThan(0);
  expect(Number(entry.bytes)).toBeLessThanOrEqual(budgetBytes);
  const moved = (maintenance?.results as Array<Record<string, unknown>> | undefined)?.find(
    (result) => result.id === artifactId,
  );
  // Only the external registry is read after the producer closes. The fixture
  // itself is never reopened, so the user may purge it immediately.
  console.log(
    "managed-backup-storage-fixture-receipt",
    JSON.stringify({
      id: entry.id,
      path: entry.path,
      batch: entry.batch,
      destination: entry.destination,
      seal: entry.seal,
      bytes: entry.bytes,
      members: entry.members,
      manifestPath: join(entry.batch, "manifest.json"),
      decision: "SAFE TO DELETE",
      status: finished.status,
      moved,
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    }),
  );
}, 300_000); // longer than the artifact lock's own 135 s wait

function isBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY/iu.test(message);
}

async function withBusyRetry<T>(work: () => Promise<T>, attempts = 6): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts - 1 || !isBusy(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function identityOf(path: string): Promise<ManagedFileIdentity> {
  const info = await lstat(path, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

async function fingerprint(root: string): Promise<string> {
  const rootInfo = await lstat(root, { bigint: true });
  const lines = [
    `root\0${rootInfo.dev}\0${rootInfo.ino}\0${rootInfo.birthtimeNs}\0${rootInfo.size}\0${rootInfo.mtimeNs}`,
  ];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const info = await lstat(path, { bigint: true });
    const relativePath = path.slice(root.length + 1).replaceAll("\\", "/");
    lines.push(
      `${relativePath}\0${info.isDirectory() ? "directory" : "file"}\0${info.dev}\0${info.ino}\0${info.birthtimeNs}\0${info.size}\0${info.mtimeNs}`,
    );
  }
  lines.sort();
  return lines.join("\n");
}

interface StorageCase {
  root: string;
  selectionPath: string;
  stateDirectory: string;
  destinationDirectory: string;
  quarantineRoot: string;
  context: ManagedBackupContext;
}

async function freshCase(label: string): Promise<StorageCase> {
  if (!artifactRoot) throw new Error("Managed storage artifact root is not initialized");
  const root = join(artifactRoot, `${label}-${randomUUID()}`);
  await mkdir(root);
  const selectionPath = join(root, "selection.json");
  const sourcePath = join(root, "source.sqlite");
  const configPath = join(root, "config.json");
  const stateDirectory = join(root, "state");
  const destinationDirectory = join(root, "destination");
  const quarantineRoot = join(root, "quarantine");
  await mkdir(destinationDirectory);
  await mkdir(quarantineRoot);
  await writeFile(selectionPath, `${JSON.stringify({ format: managedBackupSelectionFormat, revision: 1 })}\n`);
  await writeFile(sourcePath, "authored source snapshot\n");
  await writeFile(configPath, "authored configuration v1\n");
  const context: ManagedBackupContext = {
    enrollment: "managed-selection",
    selection: { format: managedBackupSelectionFormat, path: selectionPath, sha256: await sha256File(selectionPath) },
    stateDirectory,
    destinationDirectory,
    quarantineRoot,
    protectedFiles: [
      { path: sourcePath, sha256: await sha256File(sourcePath), role: "source" },
      { path: configPath, sha256: await sha256File(configPath), role: "config" },
    ],
  };
  return { root, selectionPath, stateDirectory, destinationDirectory, quarantineRoot, context };
}

interface AuthoredContainer {
  path: string;
  bundlePath: string;
  identity: ManagedFileIdentity;
  operationId: string;
  pin: ManagedBackupPin;
}

async function createContainer(testCase: StorageCase, label: string): Promise<AuthoredContainer> {
  const containerPath = join(testCase.destinationDirectory, `managed-backup-${randomUUID()}`);
  const bundlePath = join(containerPath, "bundle");
  const operationId = randomUUID();
  await mkdir(containerPath);
  await mkdir(bundlePath);
  await mkdir(join(bundlePath, "components"));
  const containerIdentity = await identityOf(containerPath);
  await writeFile(
    join(containerPath, ".managed-operation.json"),
    `${JSON.stringify({
      format: managedBackupOperationFormat,
      version: 1,
      operationId,
      selectionPath: testCase.selectionPath,
      selectionSha256: testCase.context.selection.sha256,
      containerPath,
      containerIdentity,
      bundlePath,
      owned: true,
      createdAt: "2026-10-21T09:00:00.000Z",
    })}\n`,
  );
  await writeFile(join(bundlePath, "backup.json"), `${JSON.stringify({ format: "authored-managed-bundle", label })}\n`);
  await writeFile(join(bundlePath, "user.sqlite"), `SQLite format 3\0${label}\n`);
  const destinationIdentity = await identityOf(testCase.destinationDirectory);
  return {
    path: containerPath,
    bundlePath,
    identity: containerIdentity,
    operationId,
    pin: {
      pinId: operationId,
      selectionPath: testCase.selectionPath,
      selectionSha256: testCase.context.selection.sha256,
      destinationDirectory: testCase.destinationDirectory,
      destinationIdentity,
      containerPath,
      bundlePath,
      containerIdentity,
      bundleSha256: createHash("sha256").update(`bundle-${label}`).digest("hex"),
      manifestSha256: createHash("sha256").update(`manifest-${label}`).digest("hex"),
      verificationId: `verification-${operationId}`,
      verifiedAt: "2026-10-21T10:00:00.000Z",
    },
  };
}

interface StateOptions {
  current: ManagedBackupPin | null;
  pending?: { predecessor: ManagedBackupPin; reason: string; noticedAt: string } | null;
  journal?: boolean;
}

async function writeEnrolledState(testCase: StorageCase, options: StateOptions): Promise<string> {
  await mkdir(testCase.stateDirectory);
  const markerId = randomUUID();
  const rootIdentity = await identityOf(testCase.stateDirectory);
  await writeFile(
    join(testCase.stateDirectory, "owner.json"),
    `${JSON.stringify({
      format: managedBackupOwnerFormat,
      version: 1,
      markerId,
      selectionFormat: managedBackupSelectionFormat,
      selectionPath: testCase.selectionPath,
      stateDirectory: testCase.stateDirectory,
      rootIdentity,
    })}\n`,
  );
  await writeFile(
    join(testCase.stateDirectory, "state.json"),
    `${JSON.stringify({
      format: managedBackupStateFormat,
      version: 1,
      markerId,
      rootIdentity,
      current: options.current,
      pendingRetirement: options.pending ?? null,
    })}\n`,
  );
  if (options.journal && options.current) {
    const pin = options.current;
    await writeFile(
      join(testCase.stateDirectory, "journal.json"),
      `${JSON.stringify({
        format: managedBackupJournalFormat,
        version: 1,
        markerId,
        operationId: pin.pinId,
        selectionPath: pin.selectionPath,
        selectionSha256: pin.selectionSha256,
        destinationDirectory: pin.destinationDirectory,
        containerPath: pin.containerPath,
        containerIdentity: pin.containerIdentity,
        bundlePath: pin.bundlePath,
        predecessorPinId: options.pending?.predecessor.pinId ?? null,
        stage: "publishing",
        notice: null,
        receipt: null,
        retirement: null,
        updatedAt: "2026-10-21T10:10:00.000Z",
      })}\n`,
    );
  }
  return markerId;
}

interface TreeExpectation {
  files: number;
  directories: number;
  bytes: number;
}

async function treeExpectation(root: string): Promise<TreeExpectation> {
  const stack = [root];
  let files = 0;
  let directories = 0;
  let bytes = 0;
  while (stack.length > 0) {
    const path = stack.pop()!;
    const info = await lstat(path, { bigint: true });
    if (info.isDirectory()) {
      directories += 1;
      for (const name of await readdir(path)) stack.push(join(path, name));
    } else {
      files += 1;
      bytes += Number(info.size);
    }
  }
  return { files, directories, bytes };
}

function expectCategory(
  actual: { containers: number; files: number; directories: number; bytes: number },
  expected: TreeExpectation,
  containers: number,
): void {
  expect(actual).toEqual({ containers, ...expected });
}

it("reports an unenrolled context as zero without creating state or changing the tree", async () => {
  const testCase = await freshCase("unenrolled");
  const before = await fingerprint(testCase.root);
  const result = await readManagedBackupStorage(testCase.context, { now: () => observedAt });
  expect(result).toEqual({
    scope: "managed-recovery-only",
    enrolled: false,
    observedAt: observedAt.toISOString(),
    snapshotKey: expect.stringMatching(/^[a-f0-9]{64}$/u),
    currentPinId: null,
    retirementPending: false,
    interrupted: false,
    currentVerifiedAt: null,
    categories: {
      currentRecovery: { containers: 0, files: 0, directories: 0, bytes: 0 },
      pendingRetirement: { containers: 0, files: 0, directories: 0, bytes: 0 },
      interruptedCandidates: { containers: 0, files: 0, directories: 0, bytes: 0 },
      managedMetadata: { containers: 0, files: 0, directories: 0, bytes: 0 },
    },
  });
  expect(await fingerprint(testCase.root)).toBe(before);
  await expect(lstat(testCase.stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("counts a real current pin and a separate candidate once each, and metadata outside payload roots", async () => {
  const testCase = await freshCase("current-candidate");
  const current = await createContainer(testCase, "current");
  const candidate = await createContainer(testCase, "candidate");
  await writeEnrolledState(testCase, { current: current.pin });
  const custodyDirectory = join(testCase.stateDirectory, "custody");
  await mkdir(custodyDirectory);
  await writeFile(join(custodyDirectory, "predecessor-auth.custody.json"), "{\"decision\":\"SAFE TO DELETE\"}\n");

  const before = await fingerprint(testCase.root);
  const result = await readManagedBackupStorage(testCase.context, { now: () => observedAt });
  expect(await fingerprint(testCase.root)).toBe(before);
  expect(result.enrolled).toBe(true);
  expect(result.currentPinId).toBe(current.pin.pinId);
  expect(result.retirementPending).toBe(false);
  expect(result.interrupted).toBe(false);
  expect(result.currentVerifiedAt).toBe(current.pin.verifiedAt);
  expect(result.snapshotKey).toMatch(/^[a-f0-9]{64}$/u);
  expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
  expectCategory(result.categories.interruptedCandidates, await treeExpectation(candidate.path), 1);
  expectCategory(result.categories.managedMetadata, await treeExpectation(testCase.stateDirectory), 0);
  expect(result.categories.pendingRetirement).toEqual({ containers: 0, files: 0, directories: 0, bytes: 0 });
  expect(result.categories.currentRecovery.containers + result.categories.interruptedCandidates.containers).toBe(2);
});

it("counts a present pending predecessor once and reports the pending metadata flag", async () => {
  const testCase = await freshCase("pending-present");
  const current = await createContainer(testCase, "current");
  const predecessor = await createContainer(testCase, "predecessor");
  await writeEnrolledState(testCase, {
    current: current.pin,
    pending: {
      predecessor: predecessor.pin,
      reason: "authored superseded pin",
      noticedAt: "2026-10-21T10:05:00.000Z",
    },
  });

  const result = await readManagedBackupStorage(testCase.context, { now: () => observedAt });
  expect(result.retirementPending).toBe(true);
  expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
  expectCategory(result.categories.pendingRetirement, await treeExpectation(predecessor.path), 1);
  expect(result.categories.interruptedCandidates).toEqual({ containers: 0, files: 0, directories: 0, bytes: 0 });
});

it("does not follow an absent pending source into quarantine", async () => {
  const testCase = await freshCase("pending-absent");
  const current = await createContainer(testCase, "current");
  const predecessor = await createContainer(testCase, "predecessor");
  await rename(predecessor.path, join(testCase.root, "held-moved-predecessor"));
  await writeEnrolledState(testCase, {
    current: current.pin,
    pending: {
      predecessor: predecessor.pin,
      reason: "authored moved predecessor",
      noticedAt: "2026-10-21T10:05:00.000Z",
    },
  });
  const decoy = join(testCase.quarantineRoot, `managed-retired-predecessor-${predecessor.pin.pinId}`);
  await mkdir(decoy);
  await writeFile(join(decoy, "retired.txt"), "authored quarantine payload that must stay unread\n");

  const result = await readManagedBackupStorage(testCase.context, { now: () => observedAt });
  expect(result.retirementPending).toBe(true);
  expect(result.categories.pendingRetirement).toEqual({ containers: 0, files: 0, directories: 0, bytes: 0 });
  expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
  expectCategory(result.categories.managedMetadata, await treeExpectation(testCase.stateDirectory), 0);
});

it("reports a journal as interrupted and counts its remaining candidate", async () => {
  const testCase = await freshCase("interrupted");
  const current = await createContainer(testCase, "current");
  const candidate = await createContainer(testCase, "candidate");
  await writeEnrolledState(testCase, { current: current.pin, journal: true });

  const result = await readManagedBackupStorage(testCase.context, { now: () => observedAt });
  expect(result.interrupted).toBe(true);
  expect(result.currentPinId).toBe(current.pin.pinId);
  expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
  expectCategory(result.categories.interruptedCandidates, await treeExpectation(candidate.path), 1);
});

it("refuses linked and hard-linked members without returning partial counts", async ({ skip }) => {
  const hardLinkCase = await freshCase("hardlink");
  const hardCurrent = await createContainer(hardLinkCase, "hardlink-current");
  await writeEnrolledState(hardLinkCase, { current: hardCurrent.pin });
  const hardSource = join(hardCurrent.bundlePath, "user.sqlite");
  const hardCopy = join(hardCurrent.bundlePath, "user-copy.sqlite");
  await link(hardSource, hardCopy);
  try {
    await expect(readManagedBackupStorage(hardLinkCase.context)).rejects.toMatchObject({ code: "unsafe-path" });
  } finally {
    // Remove the authored extra name so the artifact registry sees the original
    // single-link file again. This is fixture cleanup, not post-SAFE payload use.
    await unlink(hardCopy);
  }

  const linkCase = await freshCase("symlink");
  const linkCurrent = await createContainer(linkCase, "symlink-current");
  await writeEnrolledState(linkCase, { current: linkCurrent.pin });
  const linkTarget = join(linkCase.root, "link-target");
  await mkdir(linkTarget);
  await writeFile(join(linkTarget, "target.txt"), "authored link target\n");
  const linked = join(linkCurrent.bundlePath, "linked");
  try {
    await symlink(linkTarget, linked, "junction");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "UNKNOWN")
      skip(`Authored junction unavailable: ${code}`);
    throw error;
  }
  try {
    await expect(readManagedBackupStorage(linkCase.context)).rejects.toMatchObject({ code: "unsafe-path" });
  } finally {
    await unlink(linked);
  }
});

it("refuses a changed current identity or a missing current container", async () => {
  const identityCase = await freshCase("identity-changed");
  const pinned = await createContainer(identityCase, "identity-current");
  await writeEnrolledState(identityCase, {
    current: {
      ...pinned.pin,
      containerIdentity: { ...pinned.identity, ino: "999999999999" },
    },
  });
  await expect(readManagedBackupStorage(identityCase.context)).rejects.toMatchObject({
    code: "ownership-uncertain",
  });

  const missingCase = await freshCase("current-missing");
  const missing = await createContainer(missingCase, "missing-current");
  await writeEnrolledState(missingCase, { current: missing.pin });
  await rename(missing.path, join(missingCase.root, "held-missing-current"));
  await expect(readManagedBackupStorage(missingCase.context)).rejects.toMatchObject({
    code: "ownership-uncertain",
  });
});

it("refuses a pin from another selection even when its plain container identity matches", async () => {
  const selected = await freshCase("selected-pin-owner");
  const foreign = await freshCase("foreign-pin-owner");
  const foreignCurrent = await createContainer(foreign, "foreign-current");
  await writeEnrolledState(selected, { current: foreignCurrent.pin });
  await expect(readManagedBackupStorage(selected.context)).rejects.toMatchObject({ code: "state-mismatch" });
  const statePath = join(selected.stateDirectory, "state.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.current.selectionPath = selected.selectionPath;
  await writeFile(statePath, JSON.stringify(state));
  await expect(readManagedBackupStorage(selected.context)).rejects.toMatchObject({ code: "ownership-uncertain" });
});

it("skips a released pin in a different folder but still fails closed on unknown state", async () => {
  // A pin in the selected folder is still observed unchanged.
  const selected = await freshCase("selected-pin");
  const current = await createContainer(selected, "selected-current");
  await writeEnrolledState(selected, { current: current.pin });
  const here = await readManagedBackupStorage(selected.context, { now: () => observedAt });
  expect(here.currentPinId).toBe(current.pin.pinId);
  expect(here.categories.currentRecovery.containers).toBe(1);

  // A pin left in a released folder that no longer exists is skipped, not an
  // error about a missing current recovery container.
  const released = await freshCase("released-missing");
  const old = await createContainer(released, "released-current");
  await writeEnrolledState(released, { current: old.pin });
  const nextDestination = join(released.root, "next-destination");
  await mkdir(nextDestination);
  await rm(released.destinationDirectory, { recursive: true, force: true });
  const skipped = await readManagedBackupStorage(
    { ...released.context, destinationDirectory: nextDestination },
    { now: () => observedAt },
  );
  expect(skipped.enrolled).toBe(true);
  expect(skipped.currentPinId).toBeNull();
  expect(skipped.currentVerifiedAt).toBeNull();
  expect(skipped.retirementPending).toBe(false);
  expect(skipped.categories.currentRecovery).toEqual({
    containers: 0,
    files: 0,
    directories: 0,
    bytes: 0,
  });

  // Unknown managed state still fails closed; the release check is not a
  // catch-all that accepts corrupt metadata.
  const unknown = await freshCase("unknown-state");
  await writeEnrolledState(unknown, { current: null });
  await writeFile(join(unknown.stateDirectory, "state.json"), "{not json\n");
  await expect(readManagedBackupStorage(unknown.context)).rejects.toMatchObject({ code: "state-mismatch" });
});

it("measures a genuinely owned current recovery in its historical saved destination", async () => {
  const selected = await freshCase("historical-destination");
  const current = await createContainer(selected, "historical-current");
  await writeEnrolledState(selected, { current: current.pin });
  const nextDestination = join(selected.root, "next-destination");
  await mkdir(nextDestination);
  const result = await readManagedBackupStorage({ ...selected.context, destinationDirectory: nextDestination });
  expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
  expect(result.currentPinId).toBe(current.pin.pinId);
});

it("skips a released pending retirement whose container is gone", async () => {
  const selected = await freshCase("pending-released-selected");
  const current = await createContainer(selected, "selected-current");
  const released = await freshCase("pending-released-missing");
  const predecessor = await createContainer(released, "released-predecessor");
  await rm(released.destinationDirectory, { recursive: true, force: true });
  await writeEnrolledState(selected, {
    current: current.pin,
    pending: {
      predecessor: {
        ...predecessor.pin,
        selectionPath: selected.selectionPath,
        selectionSha256: selected.context.selection.sha256,
      },
      reason: "authored released predecessor",
      noticedAt: "2026-10-21T10:05:00.000Z",
    },
  });

  const result = await readManagedBackupStorage(selected.context, { now: () => observedAt });
  expect(result.currentPinId).toBe(current.pin.pinId);
  expect(result.retirementPending).toBe(false);
  expect(result.categories.pendingRetirement).toEqual({
    containers: 0,
    files: 0,
    directories: 0,
    bytes: 0,
  });
  expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
});

it("refuses a saved destination nested inside a retained recovery container", async () => {
  const selected = await freshCase("nested-destination");
  const current = await createContainer(selected, "retained-current");
  await writeEnrolledState(selected, { current: current.pin });
  const nextDestination = join(current.bundlePath, "components", "next-destination");
  await mkdir(nextDestination);
  await expect(
    readManagedBackupStorage({ ...selected.context, destinationDirectory: nextDestination }),
  ).rejects.toMatchObject({ code: "ownership-uncertain" });
});

it("refuses a changed tree through the bounded trusted observation hook", async () => {
  const testCase = await freshCase("tree-changed");
  const current = await createContainer(testCase, "tree-current");
  await writeEnrolledState(testCase, { current: current.pin });
  await expect(
    readManagedBackupStorage(testCase.context, {
      testHooks: {
        afterFirstMeasurement: async () => {
          await writeFile(join(current.bundlePath, "user.sqlite"), "changed after first observation\n", { flag: "a" });
        },
      },
    }),
  ).rejects.toMatchObject({ code: "ownership-uncertain" });
});

it("refuses a changed Core snapshot through the bounded trusted observation hook", async () => {
  const testCase = await freshCase("snapshot-changed");
  const current = await createContainer(testCase, "snapshot-current");
  await writeEnrolledState(testCase, { current: current.pin });
  await expect(
    readManagedBackupStorage(testCase.context, {
      testHooks: {
        afterFirstMeasurement: async () => {
          const path = join(testCase.stateDirectory, "state.json");
          const state = JSON.parse(await readFile(path, "utf8"));
          state.current = { ...state.current, pinId: `replacement-${randomUUID()}` };
          await writeFile(path, `${JSON.stringify(state)}\n`);
        },
      },
    }),
  ).rejects.toMatchObject({ code: "state-mismatch" });
});

it("honors cancellation before any read and after the first measurement", async () => {
  const preAborted = await freshCase("pre-aborted");
  const preController = new AbortController();
  preController.abort();
  await expect(readManagedBackupStorage(preAborted.context, { signal: preController.signal })).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(await exists(preAborted.stateDirectory)).toBe(false);

  const inFlight = await freshCase("in-flight-aborted");
  const current = await createContainer(inFlight, "abort-current");
  await writeEnrolledState(inFlight, { current: current.pin });
  const controller = new AbortController();
  await expect(
    readManagedBackupStorage(inFlight.context, {
      signal: controller.signal,
      testHooks: {
        afterFirstMeasurement: () => controller.abort(),
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
});
