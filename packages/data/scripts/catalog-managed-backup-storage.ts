// Read-only managed-recovery storage observation. This module is intentionally
// not an inventory transport, enrollment flow, replacement planner or cleanup
// authority. It validates through Core readInventory, then measures only the
// exact owned containers already present in that snapshot using lstat/readdir/
// realpath metadata. Payload bytes are never opened or hashed here.
import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ManagedBackupStorageCategory,
  type ManagedBackupStorageResult,
  managedBackupStorageResultSchema,
} from "@mtg-tool/shared";
import {
  assertManagedBackupInventoryPinOwnership,
  ManagedBackupError,
  type ManagedBackupErrorCode,
  managedSharedComponentsDirectory,
  type ManagedBackupInventory,
  type ManagedFileIdentity,
  readInventory,
} from "./catalog-managed-backup.js";

const traversalLimit = 100_000;
const containerPrefix = "managed-backup-";
type StorageCategoryKey = keyof ManagedBackupStorageResult["categories"];

export interface ManagedBackupStorageOptions {
  signal?: AbortSignal;
  now?: () => Date;
  /**
   * Trusted test-only coordination point after the first complete measurement.
   * It cannot choose paths or bypass the final Core snapshot/tree comparison.
   */
  testHooks?: { afterFirstMeasurement?: () => void | Promise<void> };
}

interface CapturedContextView {
  selectionPath: string;
  selectionSha256: string;
  stateDirectory: string;
  destinationDirectory: string;
  quarantineRoot: string;
}

interface RootSpec {
  category: StorageCategoryKey;
  label: string;
  path: string;
  expectedIdentity: ManagedFileIdentity | null;
  required: boolean;
  countsAsContainer: boolean;
  released: boolean;
}

interface PinReleaseState {
  currentReleased: boolean;
  pendingReleased: boolean;
}

interface TreeMeasurement {
  present: boolean;
  rootIdentity: ManagedFileIdentity | null;
  files: number;
  directories: number;
  bytes: number;
  manifest: string[];
}

class TraversalBudget {
  members = 0;

  add(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) fail("unsupported", "Managed storage count overflow");
    const next = this.members + count;
    if (!Number.isSafeInteger(next) || next > traversalLimit)
      fail("unsupported", `Managed storage traversal exceeds ${traversalLimit} members`);
    this.members = next;
  }
}

function fail(code: ManagedBackupErrorCode, message: string): never {
  throw new ManagedBackupError(code, message);
}

function normalizePath(path: string): string {
  return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
}

function equalPath(left: string, right: string): boolean {
  return normalizePath(left) === normalizePath(right);
}

function measurementPath(path: string, label: string): string {
  if (!path || path.includes("\0") || !isAbsolute(path))
    fail("unsafe-path", `${label} must be an absolute local path`);
  const absolute = resolve(path);
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/u.test(absolute) || /^[\\/]{2}/u.test(absolute))
      fail("unsafe-path", `${label} must be a local drive path`);
  }
  return absolute;
}

function contains(parent: string, child: string): boolean {
  const offset = relative(resolve(parent), resolve(child));
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function identityOf(info: { dev: bigint; ino: bigint; birthtimeNs: bigint }): ManagedFileIdentity {
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

function sameIdentity(left: ManagedFileIdentity, right: ManagedFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function safeAdd(current: number, add: number): number {
  const next = current + add;
  if (!Number.isSafeInteger(next) || next < 0) fail("unsupported", "Managed storage count overflow");
  return next;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function emptyCategories(): ManagedBackupStorageResult["categories"] {
  const category = (): ManagedBackupStorageCategory => ({
    containers: 0,
    files: 0,
    directories: 0,
    bytes: 0,
  });
  return {
    currentRecovery: category(),
    pendingRetirement: category(),
    interruptedCandidates: category(),
    managedMetadata: category(),
  };
}

function emptyMeasurement(): TreeMeasurement {
  return { present: false, rootIdentity: null, files: 0, directories: 0, bytes: 0, manifest: [] };
}

function capturedContextView(value: unknown): CapturedContextView {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("invalid-context", "Managed backup context changed after inventory validation");
  const record = value as Record<string, unknown>;
  const selection = record.selection;
  if (!selection || typeof selection !== "object" || Array.isArray(selection))
    fail("invalid-context", "Managed backup selection changed after inventory validation");
  const selectionRecord = selection as Record<string, unknown>;
  if (typeof selectionRecord.path !== "string" || typeof selectionRecord.sha256 !== "string")
    fail("invalid-context", "Managed backup selection changed after inventory validation");
  if (
    typeof record.stateDirectory !== "string" ||
    typeof record.destinationDirectory !== "string" ||
    typeof record.quarantineRoot !== "string"
  )
    fail("invalid-context", "Managed backup context changed after inventory validation");
  return {
    selectionPath: measurementPath(selectionRecord.path, "Selection path"),
    selectionSha256: selectionRecord.sha256,
    stateDirectory: measurementPath(record.stateDirectory, "Managed state directory"),
    destinationDirectory: measurementPath(record.destinationDirectory, "Backup destination"),
    quarantineRoot: measurementPath(record.quarantineRoot, "Managed quarantine root"),
  };
}

function payloadRoot(path: string, expectedParent: string, label: string): string {
  const absolute = measurementPath(path, label);
  const parent = measurementPath(expectedParent, `${label} parent`);
  if (!equalPath(dirname(absolute), parent) || !basename(absolute).startsWith(containerPrefix))
    fail("ownership-uncertain", `${label} is not an exact managed container under its recorded destination`);
  return absolute;
}

function buildRootSpecs(
  inventory: ManagedBackupInventory,
  context: CapturedContextView,
  pins: PinReleaseState,
): RootSpec[] {
  const specs: RootSpec[] = [];
  const current = inventory.current;
  const pending = inventory.pendingRetirement?.predecessor ?? null;

  if (current) {
    specs.push({
      category: "currentRecovery",
      label: "Current recovery container",
      path: payloadRoot(current.containerPath, current.destinationDirectory, "Current recovery container"),
      expectedIdentity: current.containerIdentity,
      required: true,
      countsAsContainer: true,
      released: pins.currentReleased,
    });
  }

  if (pending) {
    const path = payloadRoot(
      pending.containerPath,
      pending.destinationDirectory,
      "Pending predecessor container",
    );
    if (current && equalPath(path, current.containerPath))
      fail("ownership-uncertain", "Pending predecessor reuses the current recovery container");
    specs.push({
      category: "pendingRetirement",
      label: "Pending predecessor container",
      path,
      expectedIdentity: pending.containerIdentity,
      required: false,
      countsAsContainer: true,
      released: pins.pendingReleased,
    });
  }

  for (const candidate of inventory.candidates) {
    const path = payloadRoot(candidate.path, context.destinationDirectory, "Candidate container");
    let matched = false;
    if (current && equalPath(path, current.containerPath)) {
      if (!sameIdentity(candidate.identity, current.containerIdentity))
        fail("ownership-uncertain", "Candidate identity differs from the current recovery identity");
      matched = true;
    }
    if (pending && equalPath(path, pending.containerPath)) {
      if (!sameIdentity(candidate.identity, pending.containerIdentity))
        fail("ownership-uncertain", "Candidate identity differs from the pending predecessor identity");
      matched = true;
    }
    if (matched) continue;
    specs.push({
      category: "interruptedCandidates",
      label: "Interrupted candidate container",
      path,
      expectedIdentity: candidate.identity,
      required: true,
      countsAsContainer: true,
      released: false,
    });
  }

  return specs;
}

function assertNamespaces(specs: RootSpec[], stateDirectory: string, quarantineRoot: string, destinationDirectory: string): void {
  const seen = new Set<string>();
  for (const spec of specs) {
    if (contains(spec.path, destinationDirectory))
      fail("ownership-uncertain", "Selected backup destination overlaps a retained recovery container");
    const key = normalizePath(spec.path);
    if (seen.has(key)) fail("ownership-uncertain", `Duplicate managed storage reference: ${spec.label}`);
    seen.add(key);
  }
  for (const spec of specs) {
    let ancestor = dirname(normalizePath(spec.path));
    for (;;) {
      if (seen.has(ancestor))
        fail("ownership-uncertain", "Managed storage container namespaces overlap");
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (contains(stateDirectory, spec.path) || contains(spec.path, stateDirectory))
      fail("ownership-uncertain", "Managed metadata overlaps a payload container namespace");
    // The observer never enters quarantine/Trash, even when a recorded pending
    // or current pin tries to name a path there.
    if (contains(quarantineRoot, spec.path) || contains(spec.path, quarantineRoot))
      fail("unsafe-path", "Managed payload reference overlaps the quarantine namespace");
  }
}

async function measureRoot(
  spec: RootSpec,
  signal: AbortSignal | undefined,
  budget: TraversalBudget,
): Promise<TreeMeasurement> {
  signal?.throwIfAborted();
  let rootInfo;
  try {
    rootInfo = await lstat(spec.path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (!spec.required) return emptyMeasurement();
      fail("ownership-uncertain", `Missing ${spec.label.toLowerCase()}`);
    }
    throw error;
  }
  if (rootInfo.isSymbolicLink()) fail("unsafe-path", `${spec.label} is a linked path`);
  if (!rootInfo.isDirectory()) fail("unsafe-path", `${spec.label} is not a plain container directory`);
  if (spec.expectedIdentity && !sameIdentity(identityOf(rootInfo), spec.expectedIdentity))
    fail("ownership-uncertain", `${spec.label} identity no longer matches its snapshot`);

  const stack: Array<{ path: string; relative: string }> = [{ path: spec.path, relative: "" }];
  const manifest: string[] = [];
  let files = 0;
  let directories = 0;
  let bytes = 0;
  let rootIdentity: ManagedFileIdentity | null = null;
  budget.add(1);

  while (stack.length > 0) {
    signal?.throwIfAborted();
    const item = stack.pop()!;
    let info;
    try {
      info = await lstat(item.path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        fail("ownership-uncertain", `Managed storage member disappeared during measurement: ${spec.label}`);
      throw error;
    }
    if (info.isSymbolicLink()) fail("unsafe-path", `${spec.label} contains a linked path`);
    if (!info.isDirectory() && !info.isFile())
      fail("unsafe-path", `${spec.label} contains a special file`);
    if (info.isFile() && info.nlink !== 1n)
      fail("unsafe-path", `${spec.label} contains a hard-linked file`);
    const real = await realpath(item.path);
    if (!equalPath(real, item.path))
      fail("unsafe-path", `${spec.label} contains a path whose real location drifted`);

    if (item.relative === "") rootIdentity = identityOf(info);
    if (info.isDirectory()) {
      directories = safeAdd(directories, 1);
      const names = (await readdir(item.path)).sort();
      budget.add(names.length);
      for (let index = names.length - 1; index >= 0; index -= 1) {
        const name = names[index]!;
        stack.push({
          path: resolve(item.path, name),
          relative: item.relative ? `${item.relative}/${name}` : name,
        });
      }
    } else {
      const size = Number(info.size);
      if (!Number.isSafeInteger(size) || size < 0)
        fail("unsupported", `${spec.label} contains an unsafe file size`);
      files = safeAdd(files, 1);
      bytes = safeAdd(bytes, size);
    }

    manifest.push(
      JSON.stringify([
        item.relative || ".",
        info.isDirectory() ? "directory" : "file",
        info.dev.toString(),
        info.ino.toString(),
        info.birthtimeNs.toString(),
        info.nlink.toString(),
        info.size.toString(),
        info.mtimeNs.toString(),
      ]),
    );
  }

  manifest.sort();
  return { present: true, rootIdentity, files, directories, bytes, manifest };
}

async function measureAll(
  specs: RootSpec[],
  signal: AbortSignal | undefined,
): Promise<TreeMeasurement[]> {
  const budget = new TraversalBudget();
  const measurements: TreeMeasurement[] = [];
  for (const spec of specs)
    measurements.push(spec.released ? emptyMeasurement() : await measureRoot(spec, signal, budget));
  return measurements;
}

function measurementSignature(measurement: TreeMeasurement): string {
  return JSON.stringify(measurement);
}

function observedAtOf(now: (() => Date) | undefined): string {
  const value = (now ?? (() => new Date()))();
  if (!(value instanceof Date) || Number.isNaN(value.getTime()))
    fail("invalid-context", "Managed storage observation time must be a valid Date");
  return value.toISOString();
}

function categoriesOf(
  specs: RootSpec[],
  measurements: TreeMeasurement[],
): ManagedBackupStorageResult["categories"] {
  const categories = emptyCategories();
  for (const [index, spec] of specs.entries()) {
    const measurement = measurements[index]!;
    const category = categories[spec.category];
    if (measurement.present && spec.countsAsContainer)
      category.containers = safeAdd(category.containers, 1);
    category.files = safeAdd(category.files, measurement.files);
    category.directories = safeAdd(category.directories, measurement.directories);
    category.bytes = safeAdd(category.bytes, measurement.bytes);
  }
  return categories;
}

/**
 * Observe managed-recovery storage only. Core readInventory remains the sole
 * authority for selection, ownership, metadata and destination validation.
 */
export async function readManagedBackupStorage(
  contextValue: unknown,
  options: ManagedBackupStorageOptions = {},
): Promise<ManagedBackupStorageResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  // Capture caller-owned data before any read. The measured authority is this
  // exact captured value, not a getter/proxy that can change later.
  const captured = structuredClone(contextValue);
  signal?.throwIfAborted();

  const initial = await readInventory(captured);
  signal?.throwIfAborted();
  const context = capturedContextView(captured);
  const initialInventorySnapshot = canonicalJson(initial);
  // Bind the key to the validated selection authority as well as Core's
  // inventory snapshot; it remains a hash, never a path-bearing result field.
  const snapshotKey = sha256Hex(
    canonicalJson({
      selectionPath: context.selectionPath,
      selectionSha256: context.selectionSha256,
      stateDirectory: context.stateDirectory,
      destinationDirectory: context.destinationDirectory,
      quarantineRoot: context.quarantineRoot,
      inventory: initial,
    }),
  );

  if (!initial.enrolled) {
    signal?.throwIfAborted();
    const final = await readInventory(captured);
    signal?.throwIfAborted();
    if (canonicalJson(final) !== initialInventorySnapshot)
      fail("state-mismatch", "Managed recovery authority changed during storage observation");
    return managedBackupStorageResultSchema.parse({
      scope: "managed-recovery-only",
      enrolled: false,
      observedAt: observedAtOf(options.now),
      snapshotKey,
      currentPinId: null,
      retirementPending: false,
      interrupted: false,
      currentVerifiedAt: null,
      categories: emptyCategories(),
    });
  }

  const checkPinOwnership = async (): Promise<PinReleaseState> => {
    const current = initial.current;
    const pending = initial.pendingRetirement?.predecessor;
    const currentReleased = current
      ? (await assertManagedBackupInventoryPinOwnership(captured, current)).released
      : false;
    const pendingReleased = pending
      ? (await assertManagedBackupInventoryPinOwnership(captured, pending, { allowAbsent: true })).released
      : false;
    return { currentReleased, pendingReleased };
  };
  const pins = await checkPinOwnership();
  const specs = buildRootSpecs(initial, context, pins);
  assertNamespaces(specs, context.stateDirectory, context.quarantineRoot, context.destinationDirectory);
  // Shared content-addressed components live beside the containers, not inside
  // them; measure them once so a shared catalog copy is still visible bytes.
  specs.push({
    category: "managedMetadata",
    label: "Shared catalog components",
    path: join(context.destinationDirectory, managedSharedComponentsDirectory),
    expectedIdentity: null,
    required: false,
    countsAsContainer: false,
    released: false,
  });
  specs.push({
    category: "managedMetadata",
    label: "Managed metadata",
    path: context.stateDirectory,
    expectedIdentity: null,
    required: true,
    countsAsContainer: false,
    released: false,
  });

  const firstMeasurements = await measureAll(specs, signal);
  await options.testHooks?.afterFirstMeasurement?.();
  signal?.throwIfAborted();

  const finalInventory = await readInventory(captured);
  signal?.throwIfAborted();
  if (canonicalJson(finalInventory) !== initialInventorySnapshot)
    fail("state-mismatch", "Managed recovery authority changed during storage observation");

  await checkPinOwnership();
  const finalMeasurements = await measureAll(specs, signal);
  signal?.throwIfAborted();
  for (const [index, first] of firstMeasurements.entries()) {
    if (measurementSignature(first) !== measurementSignature(finalMeasurements[index]!))
      fail("ownership-uncertain", "Managed storage tree changed during storage observation");
  }

  // A pin is released history only when it belongs to another folder and its
  // container is genuinely gone; a present historical recovery is still reported.
  const localCurrent = initial.current && !pins.currentReleased ? initial.current : null;
  const localPending = initial.pendingRetirement && !pins.pendingReleased ? initial.pendingRetirement : null;

  return managedBackupStorageResultSchema.parse({
    scope: "managed-recovery-only",
    enrolled: true,
    observedAt: observedAtOf(options.now),
    snapshotKey,
    currentPinId: localCurrent?.pinId ?? null,
    retirementPending: localPending !== null,
    interrupted: initial.journal !== null,
    currentVerifiedAt: localCurrent?.verifiedAt ?? null,
    categories: categoriesOf(specs, firstMeasurements),
  });
}
