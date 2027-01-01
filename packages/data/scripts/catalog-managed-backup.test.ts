// Authored filesystem/adapter protocol regressions for the managed-backup coordinator.
// Fake bundles and retirement hooks live inside one bounded producer-owned fixture;
// this is not native bundle, API, installed-app or personal acceptance.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, readdir, readFile, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFailed, vi } from "vitest";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import * as exactRemoval from "./catalog-managed-backup-remove-exact.js";
import {
  copyManagedBackup,
  type ManagedBackupCallbacks,
  type ManagedBackupContext,
  ManagedBackupError,
  type ManagedBackupPin,
  type ManagedBackupResult,
  type ManagedFileIdentity,
  type ManagedQuarantineCallbacks,
  type ManagedQuarantineReceipt,
  type ManagedRetirementCustody,
  managedBackupJournalFormat,
  managedBackupOperationFormat,
  managedBackupOwnerFormat,
  managedBackupSelectionFormat,
  managedRemovalIntentPaths,
  managedRetirementCustodyFormat,
  managedRetirementPaths,
  managedBackupFileNames as names,
  readInventory,
  reconcile,
  removalManifestHash,
  retirementRecordHash,
  runManagedBackup,
  verifyManagedBackup,
  verifyManagedRetirementCustody,
  writeManagedRetirementCustody,
} from "./catalog-managed-backup.js";

const observedListings = vi.hoisted(() => ({ active: false, paths: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const note = (path: unknown) => {
    if (observedListings.active) observedListings.paths.push(String(path));
  };
  const readdirImpl = actual.readdir as (...args: unknown[]) => Promise<unknown>;
  const opendirImpl = actual.opendir as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    readdir: (async (...args: unknown[]) => {
      note(args[0]);
      return await readdirImpl(...args);
    }) as typeof actual.readdir,
    opendir: (async (...args: unknown[]) => {
      note(args[0]);
      return await opendirImpl(...args);
    }) as typeof actual.opendir,
  };
});

const execFileAsync = promisify(execFile);
const budgetBytes = 8 * 1024 ** 2;
// SAFE custody requires native Windows DELETE proof. Do not fake it elsewhere.
const nativeIt = process.platform === "win32" ? it : it.skip;
// Native deletion preparation spawns the shared Windows probe; use a per-test
// budget instead of widening every suite timeout globally.
const nativeBudgetIt = (name: string, work: () => Promise<void>) => nativeIt(name, work, 30_000);
const posixIt = it.skipIf(process.platform !== "linux" && process.platform !== "darwin");
let artifactRoot: string | undefined;
let artifactId: string | undefined;
let artifactFailed = false;
let currentCases: Case[] = [];

beforeEach(() => {
  currentCases = [];
  onTestFailed(() => {
    artifactFailed = true;
  });
});

afterEach(async () => {
  // Simulate disposal of exact authored SAFE targets before global fixture
  // maintenance: that maintenance must never reopen a previously SAFE payload.
  for (const testCase of currentCases) {
    const directory = join(testCase.stateDirectory, "custody");
    if (!(await exists(directory))) continue;
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".custody.json")) continue;
      const custody: ManagedRetirementCustody = await readJson(join(directory, name));
      const planned = retirementPathsFor(testCase, custody.targetKind, custody.targetId);
      if (resolve(custody.destinationPath) !== resolve(planned.destinationPath))
        throw new Error("Refusing unbound authored custody disposal");
      await purgeAuthoredTarget(testCase, planned.destinationPath);
    }
  }
  for (const testCase of currentCases) await rm(testCase.root, { recursive: true, force: true });
});

beforeAll(async () => {
  const path = join(projectRoot, ".local", "managed-artifacts", `managed-backup-protocol-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path,
    kind: "runtime-proof",
    group: "IA70-managed-backup-protocol",
    reserveOnly: true,
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "packages/data/scripts/catalog-managed-backup.test.ts",
      purpose:
        "Authored filesystem/adapter protocol regressions for managed backup publication, exact receipts, restart reconciliation and read-only inventory",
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
    if (result?.error && isBusy(result.error)) throw new Error(result.error);
    return result;
  });
  const registry = await withBusyRetry(() => artifactStatus(projectRoot));
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  expect(entry).toBeTruthy();
  if (!entry) throw new Error("Managed-backup protocol artifact entry is absent");
  expect(entry.state).toBe("quarantined");
  expect(entry.batch && entry.destination).toBeTruthy();
  expect(Number(entry.bytes)).toBeLessThanOrEqual(budgetBytes);
  // Retirement owns move/receipt verification. Once it returns, the user may
  // immediately purge Trash; only the external registry is an evidence source.
  expect(entry.path).toBe(artifactRoot);
  expect(entry.seal).toMatch(/^[a-f0-9]{64}$/u);
  const moved = (maintenance?.results as Array<Record<string, unknown>> | undefined)?.find(
    (result) => result.id === artifactId,
  );
  console.log(
    "managed-backup-protocol-fixture-receipt",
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
      sourceAbsent: true,
      status: finished.status,
      moved,
    }),
  );
// Shared Windows retirement performs bounded native access checks on all
// authored members before publishing SAFE; allow that actual cleanup to finish.
}, 300_000); // longer than the artifact lock's own 135 s wait

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function isBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY/iu.test(message);
}

async function withBusyRetry<T>(work: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts - 1 || !isBusy(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function identityOf(path: string): Promise<ManagedFileIdentity> {
  const info = await lstat(path, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

async function proofOfBundle(bundlePath: string): Promise<{ bundleSha256: string; manifestSha256: string }> {
  const lines: string[] = [];
  for (const entry of await readdir(bundlePath, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(bundlePath, path).replaceAll("\\", "/");
    const info = await lstat(path, { bigint: true });
    if (info.isDirectory()) continue;
    lines.push(`${name}\0${await sha256File(path)}`);
  }
  lines.sort();
  return { bundleSha256: sha256Hex(`${lines.join("\n")}\n`), manifestSha256: await sha256File(join(bundlePath, "backup.json")) };
}

function retirementPathsFor(testCase: Case, targetKind: "predecessor" | "candidate", targetId: string) {
  return managedRetirementPaths(testCase.stateDirectory, testCase.context.quarantineRoot, targetKind, targetId);
}

// The user may purge an authored retired target immediately after SAFE. Only the
// exact resolved child of this case's quarantine root is ever removed.
async function purgeAuthoredTarget(
  testCase: Case,
  targetPath: string,
  options: { root?: string; prefix?: string } = {},
): Promise<void> {
  const allowedRoot = resolve(options.root ?? testCase.context.quarantineRoot);
  const prefix = options.prefix ?? "managed-retired-";
  const target = resolve(targetPath);
  const inside = relative(allowedRoot, target);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || !basename(target).startsWith(prefix))
    throw new Error(`Refusing to purge an unauthored path: ${targetPath}`);
  await rm(target, { recursive: true, force: true });
}

interface CapturedRetirementMetadata {
  state: string;
  journal: string;
}

async function captureRetirementMetadata(testCase: Case): Promise<CapturedRetirementMetadata> {
  return {
    state: await readFile(join(testCase.stateDirectory, names.state), "utf8"),
    journal: await readFile(join(testCase.stateDirectory, names.journal), "utf8"),
  };
}

// Rebuild the journal Core would have persisted if the process stopped after the
// outside custody record was committed but before the journal/state ack. Only
// outside intent/custody metadata is read; the retired payload is never inspected.
async function restoreInterruptedRetirement(
  testCase: Case,
  captured: CapturedRetirementMetadata,
  targetKind: "predecessor" | "candidate",
  targetId: string,
  options: { complete: boolean },
): Promise<string> {
  const paths = retirementPathsFor(testCase, targetKind, targetId);
  const intent = await readJson(paths.intentPath);
  const custody: ManagedRetirementCustody = await readJson(paths.custodyPath);
  const {
    format: _format,
    version: _version,
    recordSha256: _recordSha256,
    nativeProof: _nativeProof,
    createdAt: _createdAt,
    ...binding
  } = intent;
  const journal = JSON.parse(captured.journal);
  journal.stage = options.complete ? "complete" : "quarantine-pending";
  journal.retirement = { binding, intentSha256: custody.intentSha256 };
  journal.receipt = options.complete
    ? { receiptPath: paths.custodyPath, receiptSha256: await sha256File(paths.custodyPath), file: custody }
    : null;
  journal.updatedAt = new Date().toISOString();
  await writeFile(join(testCase.stateDirectory, names.state), captured.state);
  await writeFile(join(testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  return paths.custodyPath;
}

async function holdNativeLease(path: string, gateDirectory: string): Promise<{ release(): Promise<void> }> {
  const gate = join(gateDirectory, `.lease-release-${randomUUID()}`);
  const script = `
$ErrorActionPreference = 'Stop'
$lease = [IO.File]::Open($env:IA70_LEASE_PATH, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try {
  [Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
  while (-not (Test-Path -LiteralPath $env:IA70_LEASE_GATE)) { Start-Sleep -Milliseconds 25 }
} finally { $lease.Dispose() }
`;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: { ...process.env, IA70_LEASE_PATH: path, IA70_LEASE_GATE: gate },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += String(chunk);
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectReady(error);
      else resolveReady();
    };
    timer = setTimeout(() => finish(new Error(`Native lease helper did not start: ${errors}`)), 10_000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("ready")) finish();
    });
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => finish(new Error(`Native lease helper exited early (${code}): ${errors}`)));
  });
  return {
    async release() {
      await writeFile(gate, "");
      await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    },
  };
}

interface Case {
  root: string;
  selectionPath: string;
  sourcePath: string;
  configPath: string;
  stateDirectory: string;
  destinationDirectory: string;
  quarantineRoot: string;
  context: ManagedBackupContext;
}

async function freshCase(label: string): Promise<Case> {
  if (!artifactRoot) throw new Error("Managed-backup artifact root is not initialized");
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
  const testCase = { root, selectionPath, sourcePath, configPath, stateDirectory, destinationDirectory, quarantineRoot, context };
  currentCases.push(testCase);
  return testCase;
}

async function writeBundle({ bundlePath }: { bundlePath: string }): Promise<void> {
  await mkdir(bundlePath);
  await mkdir(join(bundlePath, "components"));
  await writeFile(join(bundlePath, "backup.json"), `${JSON.stringify({ format: "authored-managed-bundle", id: randomUUID() })}\n`);
  await writeFile(join(bundlePath, "user.sqlite"), "SQLite format 3\0authored\n");
}

interface AdapterOptions {
  log?: string[];
  createBundle?: ManagedBackupCallbacks["createBundle"];
  verifyBundle?: ManagedBackupCallbacks["verifyBundle"];
  beforeRetirementMove?: ManagedQuarantineCallbacks["beforeRetirementMove"];
  afterRetirementMove?: ManagedQuarantineCallbacks["afterRetirementMove"];
}

function adapter(_root: string, options: AdapterOptions = {}): ManagedBackupCallbacks {
  return {
    async createBundle(input) {
      options.log?.push("create");
      if (options.createBundle) return await options.createBundle(input);
      await writeBundle(input);
    },
    async verifyBundle(input) {
      options.log?.push("verify");
      if (options.verifyBundle) return await options.verifyBundle(input);
      return { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
    },
    async beforeRetirementMove(input) {
      options.log?.push(`before-${input.targetKind}`);
      if (options.beforeRetirementMove) return await options.beforeRetirementMove(input);
    },
    async afterRetirementMove(input) {
      options.log?.push(`after-${input.targetKind}`);
      if (options.afterRetirementMove) return await options.afterRetirementMove(input);
    },
  };
}

// Build the exact state an older release left after it published a verified
// successor and before it moved the predecessor into custody. New publications
// use in-place removal; these fixtures keep the legacy custody path covered.
async function seedLegacyPending(testCase: Case, predecessor: ManagedBackupPin): Promise<ManagedBackupPin> {
  const operationId = randomUUID();
  const containerPath = join(testCase.destinationDirectory, `managed-backup-${operationId}`);
  const bundlePath = join(containerPath, names.bundle);
  await mkdir(containerPath);
  await cp(predecessor.bundlePath, bundlePath, { recursive: true });
  const containerIdentity = await identityOf(containerPath);
  const proof = await proofOfBundle(bundlePath);
  const pin: ManagedBackupPin = {
    ...predecessor,
    pinId: operationId,
    containerPath,
    bundlePath,
    containerIdentity,
    bundleSha256: proof.bundleSha256,
    manifestSha256: proof.manifestSha256,
    verificationId: randomUUID(),
    verifiedAt: new Date().toISOString(),
  };
  await writeFile(
    join(containerPath, names.operation),
    `${JSON.stringify({
      format: managedBackupOperationFormat,
      version: 1,
      operationId,
      selectionPath: pin.selectionPath,
      selectionSha256: pin.selectionSha256,
      containerPath,
      containerIdentity,
      bundlePath,
      owned: true,
      createdAt: new Date().toISOString(),
    }, null, 2)}\n`,
  );
  const state = await readJson(join(testCase.stateDirectory, names.state));
  await writeFile(
    join(testCase.stateDirectory, names.state),
    `${JSON.stringify({
      ...state,
      current: pin,
      pendingRetirement: {
        predecessor,
        reason: "authored legacy pending retirement",
        noticedAt: new Date().toISOString(),
      },
    }, null, 2)}\n`,
  );
  await writeFile(
    join(testCase.stateDirectory, names.journal),
    `${JSON.stringify({
      format: managedBackupJournalFormat,
      version: 1,
      markerId: state.markerId,
      operationId,
      selectionPath: pin.selectionPath,
      selectionSha256: pin.selectionSha256,
      destinationDirectory: pin.destinationDirectory,
      containerPath,
      containerIdentity,
      bundlePath,
      predecessorPinId: predecessor.pinId,
      stage: "quarantine-pending",
      notice: null,
      receipt: null,
      retirement: null,
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`,
  );
  return pin;
}
async function legacyReplace(
  testCase: Case,
  predecessor: ManagedBackupPin,
  callbacks: ManagedQuarantineCallbacks = {},
): Promise<ManagedBackupResult> {
  const pin = await seedLegacyPending(testCase, predecessor);
  try {
    const settled = await reconcile(testCase.context, callbacks);
    if (settled.status === "retired")
      return { status: "published", pin, previousPinId: predecessor.pinId, retirement: { status: "retired", receipt: settled.receipt, safeToDelete: true } };
    if (settled.status === "pending")
      return { status: "published", pin, previousPinId: predecessor.pinId, retirement: { status: "pending", notice: settled.notice, sourcePath: predecessor.containerPath, safeToDelete: false } };
    throw new Error(`Unexpected legacy settlement ${settled.status}`);
  } catch (error) {
    return {
      status: "published", pin, previousPinId: predecessor.pinId,
      retirement: {
        status: "pending",
        notice: `${error instanceof ManagedBackupError ? error.message : "Quarantine callback failed"}. The verified successor pin remains current; quarantine disposition for the predecessor is unverified and SAFE TO DELETE was not established.`,
        sourcePath: predecessor.containerPath,
        safeToDelete: false,
      },
    };
  }
}
async function assertSafeCustody(
  testCase: Case,
  receipt: ManagedQuarantineReceipt,
  targetKind: "predecessor" | "candidate",
  targetId: string,
): Promise<ManagedRetirementCustody> {
  const paths = retirementPathsFor(testCase, targetKind, targetId);
  expect(receipt).toMatchObject({
    verified: true,
    decision: "SAFE TO DELETE",
    sourceAbsent: true,
    targetKind,
    targetId,
    receiptPath: paths.custodyPath,
    destinationPath: paths.destinationPath,
  });
  const outside = relative(resolve(testCase.context.quarantineRoot), resolve(receipt.receiptPath));
  expect(outside.startsWith("..") || isAbsolute(outside)).toBe(true);
  expect(await sha256File(receipt.receiptPath)).toBe(receipt.receiptSha256);
  const custody: ManagedRetirementCustody = await readJson(receipt.receiptPath);
  expect(custody).toMatchObject({
    format: managedRetirementCustodyFormat,
    decision: "SAFE TO DELETE",
    verified: true,
    targetKind,
    targetId,
  });
  return custody;
}

async function stateOf(testCase: Case): Promise<any> {
  return readJson(join(testCase.stateDirectory, names.state));
}

async function journalOf(testCase: Case): Promise<any | null> {
  const path = join(testCase.stateDirectory, names.journal);
  return (await exists(path)) ? readJson(path) : null;
}

async function fingerprint(directory: string): Promise<unknown[]> {
  const members = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
  const rows: unknown[] = [];
  for (const member of members) {
    const path = join(directory, member.name);
    if (member.isDirectory()) rows.push({ name: member.name, kind: "directory" });
    else rows.push({ name: member.name, kind: "file", size: (await lstat(path)).size, sha256: await sha256File(path) });
  }
  return rows;
}

nativeBudgetIt("publishes a first independently verified pin and reads it back as the single current index", async () => {
  const testCase = await freshCase("first-publish");
  const result = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(result).toMatchObject({ status: "published", previousPinId: null, retirement: { status: "none" } });
  const pin = result.pin;
  expect(pin.selectionPath).toBe(testCase.selectionPath);
  expect(pin.selectionSha256).toBe(testCase.context.selection.sha256);
  expect(pin.destinationDirectory).toBe(testCase.destinationDirectory);
  expect(pin.bundleSha256).toMatch(/^[a-f0-9]{64}$/u);
  expect(await stateOf(testCase)).toMatchObject({ current: pin, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  const inventory = await readInventory(testCase.context);
  expect(inventory).toMatchObject({ enrolled: true, current: pin, pendingRetirement: null, journal: null });
  expect(inventory.candidates).toHaveLength(1);
  expect(inventory.candidates[0]).toMatchObject({ path: pin.containerPath, hasBundle: true });
  expect(await sha256File(testCase.selectionPath)).toBe(testCase.context.selection.sha256);
  expect(await sha256File(testCase.configPath)).toBe(testCase.context.protectedFiles[1]!.sha256);
});

nativeBudgetIt("preserves the verified current pin through create and verify failures and truthfully reconciles the candidates", async () => {
  const testCase = await freshCase("failure-preserves");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));

  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        createBundle: async () => {
          throw new Error("authored create failure");
        },
      }),
    ),
  ).rejects.toThrow(/authored create failure/u);
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  let journal = await journalOf(testCase);
  expect(journal.stage).toBe("creating");
  expect(await exists(journal.containerPath)).toBe(true);
  expect((await readInventory(testCase.context)).current).toEqual(first.pin);

  const retired = await reconcile(testCase.context, {});
  expect(retired).toMatchObject({ status: "retired", current: first.pin });
  if (retired.status !== "retired") throw new Error("Expected abandoned create candidate retirement");
  expect(retired.receipt).toMatchObject({ targetKind: "candidate", targetId: journal.operationId, sourceAbsent: true });
  const createCustody = await assertSafeCustody(testCase, retired.receipt, "candidate", journal.operationId);
  expect(createCustody.nativeProof.platform).toBe("win32");

  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        verifyBundle: async () => ({ verificationId: randomUUID(), bundleSha256: "0".repeat(64), manifestSha256: "0".repeat(64) }),
      }),
    ),
  ).rejects.toMatchObject({ code: "verification-mismatch" });
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  journal = await journalOf(testCase);
  expect(journal.stage).toBe("failed");
  const verifyRetired = await reconcile(testCase.context, adapter(testCase.root));
  expect(verifyRetired).toMatchObject({ status: "retired", current: first.pin });
  if (verifyRetired.status !== "retired") throw new Error("Expected abandoned verify candidate retirement");
  expect(verifyRetired.receipt).toMatchObject({ targetKind: "candidate", targetId: journal.operationId, sourceAbsent: true });
  const after = await readInventory(testCase.context);
  expect(after.current).toEqual(first.pin);
  expect(after.candidates).toHaveLength(1);
  expect(after.candidates[0]!.path).toBe(first.pin.containerPath);
});

nativeBudgetIt("orders replacement work as verify, publish, then delete the predecessor in place from the selected destination", async () => {
  const testCase = await freshCase("replacement-order");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const events: string[] = [];
  const callbacks = adapter(testCase.root, {
    log: events,
    createBundle: async (input) => {
      expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
      expect((await journalOf(testCase)).stage).toBe("creating");
      await writeBundle(input);
    },
    verifyBundle: async (input) => {
      expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
      expect((await journalOf(testCase)).stage).toBe("created");
      return { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
    },
  });
  const second = await runManagedBackup(testCase.context, callbacks);
  expect(events).toEqual(["create", "verify"]);
  expect(second).toMatchObject({
    status: "published",
    previousPinId: first.pin.pinId,
    retirement: { status: "deleted" },
  });
  // The exact predecessor is gone, the verified successor is untouched, and no
  // Trash, custody, tombstone or holding path was created for the replacement.
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await exists(second.pin.containerPath)).toBe(true);
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  expect(await exists(paths.destinationPath)).toBe(false);
  expect(await exists(paths.intentPath)).toBe(false);
  expect(await exists(paths.custodyPath)).toBe(false);
  expect(await exists(managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId).intentPath)).toBe(false);
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "clean", current: second.pin });
});

nativeBudgetIt("starts a new index for another folder and leaves the old folder's backup untouched", async () => {
  const testCase = await freshCase("historical");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const nextDestination = join(testCase.root, "destination-2");
  await mkdir(nextDestination);
  await writeFile(testCase.selectionPath, `${JSON.stringify({ format: managedBackupSelectionFormat, revision: 2 })}\n`);
  const nextContext: ManagedBackupContext = {
    ...testCase.context,
    selection: { ...testCase.context.selection, sha256: await sha256File(testCase.selectionPath) },
    destinationDirectory: nextDestination,
  };
  const second = await runManagedBackup(nextContext, adapter(testCase.root));
  expect(second).toMatchObject({ status: "published", previousPinId: null, retirement: { status: "none" } });
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(second.pin.selectionSha256).toBe(nextContext.selection.sha256);
  expect(second.pin.destinationDirectory).toBe(nextDestination);
  const inventory = await readInventory(nextContext);
  expect(inventory).toMatchObject({ enrolled: true, current: second.pin, pendingRetirement: null, journal: null });
  expect(inventory.candidates).toHaveLength(1);
  expect(inventory.candidates[0]!.path).toBe(second.pin.containerPath);
});

nativeBudgetIt("blocks another folder while a released folder's legacy retirement is unfinished, touching nothing", async () => {
  const testCase = await freshCase("released-unfinished");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  // A legacy pending move with an occupied planned target stays pending.
  await mkdir(retirementPathsFor(testCase, "predecessor", first.pin.pinId).destinationPath);
  const second = await legacyReplace(testCase, first.pin);
  expect(second.retirement).toMatchObject({ status: "pending", safeToDelete: false });
  const nextDestination = join(testCase.root, "destination-2");
  await mkdir(nextDestination);
  const nextContext: ManagedBackupContext = { ...testCase.context, destinationDirectory: nextDestination };
  const refusal = { code: "reconciliation-required", message: expect.stringContaining(testCase.context.destinationDirectory) };
  await expect(runManagedBackup(nextContext, adapter(testCase.root))).rejects.toMatchObject(refusal);
  await expect(reconcile(nextContext, adapter(testCase.root))).rejects.toMatchObject(refusal);
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: { predecessor: { pinId: first.pin.pinId } } });
});

nativeBudgetIt("drops a deleted folder's unfinished retirement so the next folder is not blocked", async () => {
  const testCase = await freshCase("released-deleted");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await mkdir(retirementPathsFor(testCase, "predecessor", first.pin.pinId).destinationPath);
  await legacyReplace(testCase, first.pin);
  await rm(testCase.context.destinationDirectory, { recursive: true, force: true });
  const nextDestination = join(testCase.root, "destination-2");
  await mkdir(nextDestination);
  const nextContext: ManagedBackupContext = { ...testCase.context, destinationDirectory: nextDestination };
  const published = await runManagedBackup(nextContext, adapter(testCase.root));
  expect(published).toMatchObject({ status: "published", previousPinId: null, retirement: { status: "none" } });
  expect(await stateOf(testCase)).toMatchObject({ current: published.pin, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
});

nativeBudgetIt("treats a folder recreated at the same path as a new folder", async () => {
  const testCase = await freshCase("recreated-folder");
  await runManagedBackup(testCase.context, adapter(testCase.root));
  await rm(testCase.context.destinationDirectory, { recursive: true, force: true });
  await new Promise((done) => setTimeout(done, 25));
  await mkdir(testCase.context.destinationDirectory);
  const second = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(second).toMatchObject({ status: "published", previousPinId: null, retirement: { status: "none" } });
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
});

nativeBudgetIt("holds the OS mutex across async callback awaits so a second caller and process are busy", async () => {
  const testCase = await freshCase("mutex");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const running = runManagedBackup(
    testCase.context,
    adapter(testCase.root, {
      createBundle: async (input) => {
        entered();
        await gate;
        await writeBundle(input);
      },
    }),
  );
  await started;
  try {
    await expect(runManagedBackup(testCase.context, adapter(testCase.root))).rejects.toMatchObject({ code: "lock-busy" });
    const childScript = `
      const Database = require("better-sqlite3");
      const db = new Database(process.env.IA70_LOCK, { timeout: 0 });
      try {
        db.pragma("busy_timeout = 0");
        db.exec("BEGIN IMMEDIATE");
        db.exec("ROLLBACK");
        process.stdout.write("free");
      } catch (error) {
        process.stdout.write(/SQLITE_BUSY|database is locked/i.test(String(error && error.message)) ? "busy" : "error");
      } finally {
        db.close();
      }
    `;
    const child = await execFileAsync(process.execPath, ["--input-type=commonjs", "-e", childScript], {
      cwd: join(projectRoot, "packages", "data"),
      env: { ...process.env, IA70_LOCK: join(testCase.stateDirectory, names.lock) },
      timeout: 15_000,
      windowsHide: true,
    });
    expect(child.stdout.trim()).toBe("busy");
  } finally {
    release();
  }
  const result = await running;
  expect(result.status).toBe("published");
});

nativeBudgetIt("refuses invalid context, changed selection/config, foreign or one-time state, and changed root identity", async () => {
  await expect(readInventory({})).rejects.toMatchObject({ code: "invalid-context" });

  const configCase = await freshCase("refusal-config");
  await runManagedBackup(configCase.context, adapter(configCase.root));
  await writeFile(configCase.configPath, "authored configuration changed\n");
  await expect(readInventory(configCase.context)).rejects.toMatchObject({ code: "config-changed" });

  const selectionCase = await freshCase("refusal-selection");
  await runManagedBackup(selectionCase.context, adapter(selectionCase.root));
  await writeFile(selectionCase.selectionPath, "authored selection changed\n");
  await expect(readInventory(selectionCase.context)).rejects.toMatchObject({ code: "selection-changed" });

  const onceCase = await freshCase("refusal-one-time");
  await mkdir(onceCase.stateDirectory);
  await expect(runManagedBackup(onceCase.context, adapter(onceCase.root))).rejects.toMatchObject({ code: "unknown-state" });
  expect(await exists(join(onceCase.stateDirectory, names.owner))).toBe(false);
  expect(await exists(join(onceCase.stateDirectory, names.lock))).toBe(false);

  const foreignCase = await freshCase("refusal-foreign");
  await mkdir(foreignCase.stateDirectory);
  const foreignSelection = join(foreignCase.root, "foreign.json");
  await writeFile(foreignSelection, "foreign selection\n");
  await writeFile(
    join(foreignCase.stateDirectory, names.owner),
    `${JSON.stringify(
      {
        format: managedBackupOwnerFormat,
        version: 1,
        markerId: randomUUID(),
        selectionFormat: managedBackupSelectionFormat,
        selectionPath: foreignSelection,
        stateDirectory: foreignCase.stateDirectory,
        rootIdentity: await identityOf(foreignCase.stateDirectory),
      },
      null,
      2,
    )}\n`,
  );
  await expect(readInventory(foreignCase.context)).rejects.toMatchObject({ code: "state-mismatch" });
  expect(await exists(join(foreignCase.stateDirectory, names.lock))).toBe(false);

  const identityCase = await freshCase("refusal-identity");
  await runManagedBackup(identityCase.context, adapter(identityCase.root));
  const ownerPath = join(identityCase.stateDirectory, names.owner);
  const owner = await readJson(ownerPath);
  owner.rootIdentity = { ...owner.rootIdentity, ino: `${BigInt(owner.rootIdentity.ino) + 1n}` };
  await writeFile(ownerPath, `${JSON.stringify(owner, null, 2)}\n`);
  await expect(readInventory(identityCase.context)).rejects.toMatchObject({
    code: "state-mismatch",
    message: expect.stringMatching(/root identity changed/iu),
  });

  const containerCase = await freshCase("refusal-foreign-container");
  await runManagedBackup(containerCase.context, adapter(containerCase.root));
  await mkdir(join(containerCase.destinationDirectory, `managed-backup-${randomUUID()}`));
  await expect(readInventory(containerCase.context)).rejects.toMatchObject({ code: "ownership-uncertain" });
});

nativeBudgetIt("refuses linked state paths and source-overlapping destinations without creating ownership", async () => {
  const linkCase = await freshCase("refusal-link");
  const realState = join(linkCase.root, "real-state");
  await mkdir(realState);
  const linkedState = join(linkCase.root, "linked-state");
  try {
    await symlink(realState, linkedState, "junction");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "UNKNOWN") return;
    throw error;
  }
  try {
    await expect(readInventory({ ...linkCase.context, stateDirectory: linkedState })).rejects.toMatchObject({
      code: "unsafe-path",
    });
    expect(await exists(join(realState, names.owner))).toBe(false);
  } finally {
    await rmdir(linkedState);
    expect(await exists(linkedState)).toBe(false);
    expect(await exists(realState)).toBe(true);
  }

  const overlapCase = await freshCase("refusal-overlap");
  const overlappingDestination = join(overlapCase.stateDirectory, "backup");
  await mkdir(overlappingDestination, { recursive: true });
  await expect(
    runManagedBackup(
      { ...overlapCase.context, destinationDirectory: overlappingDestination },
      adapter(overlapCase.root),
    ),
  ).rejects.toMatchObject({ code: "source-overlap" });
  expect(await exists(join(overlapCase.stateDirectory, names.owner))).toBe(false);
});

nativeBudgetIt("reads enrolled inventory without creating a lock or mutating owner/state snapshots", async () => {
  const testCase = await freshCase("inventory-readonly");
  const empty = await readInventory(testCase.context);
  expect(empty).toEqual({ enrolled: false, current: null, pendingRetirement: null, journal: null, candidates: [] });
  expect(await exists(testCase.stateDirectory)).toBe(false);

  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const before = await fingerprint(testCase.stateDirectory);
  const inventory = await readInventory(testCase.context);
  expect(inventory).toMatchObject({ enrolled: true, current: first.pin, pendingRetirement: null, journal: null });
  expect(inventory.candidates).toHaveLength(1);
  expect(await fingerprint(testCase.stateDirectory)).toEqual(before);
  expect(await readInventory(testCase.context)).toEqual(inventory);

  // Reading enrolled metadata without its mutex must not recreate or mutate the lock.
  await rename(join(testCase.stateDirectory, names.lock), join(testCase.root, "preserved-lock.sqlite"));
  const withoutLock = await fingerprint(testCase.stateDirectory);
  const lockless = await readInventory(testCase.context);
  expect(lockless).toMatchObject({ enrolled: true, current: first.pin, pendingRetirement: null, journal: null });
  expect(await exists(join(testCase.stateDirectory, names.lock))).toBe(false);
  expect(await fingerprint(testCase.stateDirectory)).toEqual(withoutLock);
});

nativeBudgetIt("treats a state-current journal still in publishing as a committed first publish on restart", async () => {
  const testCase = await freshCase("crash-publishing");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const owner = await readJson(join(testCase.stateDirectory, names.owner));
  await writeFile(
    join(testCase.stateDirectory, names.journal),
    `${JSON.stringify(
      {
        format: managedBackupJournalFormat,
        version: 1,
        markerId: owner.markerId,
        operationId: first.pin.pinId,
        selectionPath: first.pin.selectionPath,
        selectionSha256: first.pin.selectionSha256,
        destinationDirectory: first.pin.destinationDirectory,
        containerPath: first.pin.containerPath,
        containerIdentity: first.pin.containerIdentity,
        bundlePath: first.pin.bundlePath,
        predecessorPinId: null,
        stage: "publishing",
        notice: null,
        receipt: null,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  const result = await reconcile(testCase.context, adapter(testCase.root));
  expect(result).toMatchObject({ status: "clean", current: first.pin });
  expect(await journalOf(testCase)).toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
});

nativeBudgetIt("restarts a known predecessor move after the after hook fails before custody without a second move", async () => {
  const testCase = await freshCase("predecessor-after-hook-crash");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  const second = await legacyReplace(testCase, first.pin, {
    afterRetirementMove: async (input) => {
      expect(input).toMatchObject({
        targetKind: "predecessor",
        targetId: first.pin.pinId,
        sourcePath: first.pin.containerPath,
        destinationPath: paths.destinationPath,
      });
      expect(await exists(first.pin.containerPath)).toBe(false);
      expect(await exists(paths.destinationPath)).toBe(true);
      expect(await exists(paths.intentPath)).toBe(true);
      expect(await exists(paths.custodyPath)).toBe(false);
      throw new Error("authored crash after move before custody");
    },
  });
  expect(second).toMatchObject({
    status: "published",
    previousPinId: first.pin.pinId,
    retirement: { status: "pending", safeToDelete: false, sourcePath: first.pin.containerPath },
  });
  // Core deliberately redacts arbitrary hook exceptions; only the generic
  // callback notice is contractual, and no SAFE disposition is established.
  if (second.retirement.status === "pending") {
    expect(second.retirement.notice).toMatch(/Quarantine callback failed/u);
    expect(second.retirement.notice).not.toMatch(/authored crash after move before custody/u);
  }
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await exists(paths.destinationPath)).toBe(true);
  expect(await exists(paths.custodyPath)).toBe(false);
  expect(await stateOf(testCase)).toMatchObject({
    current: second.pin,
    pendingRetirement: { predecessor: { pinId: first.pin.pinId } },
  });

  let hookInvocations = 0;
  const forbidden: ManagedQuarantineCallbacks = {
    beforeRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("No second move is authorized");
    },
    afterRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("No second move is authorized");
    },
  };
  const retired = await reconcile(testCase.context, forbidden);
  expect(retired).toMatchObject({ status: "retired", current: second.pin });
  if (retired.status !== "retired") throw new Error("Expected known predecessor move reconciliation");
  await assertSafeCustody(testCase, retired.receipt, "predecessor", first.pin.pinId);
  expect(hookInvocations).toBe(0);
  expect(await journalOf(testCase)).toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "clean", current: second.pin });
});

nativeBudgetIt("restarts a known candidate move after the after hook fails before custody", async () => {
  const testCase = await freshCase("candidate-after-hook-crash");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        verifyBundle: async () => {
          throw new Error("authored verify failure");
        },
      }),
    ),
  ).rejects.toThrow(/authored verify failure/u);
  const journal = await journalOf(testCase);
  const paths = retirementPathsFor(testCase, "candidate", journal.operationId);
  await expect(
    reconcile(
      testCase.context,
      adapter(testCase.root, {
        afterRetirementMove: async (input) => {
          expect(input).toMatchObject({
            targetKind: "candidate",
            targetId: journal.operationId,
            sourcePath: journal.containerPath,
            destinationPath: paths.destinationPath,
          });
          expect(await exists(paths.intentPath)).toBe(true);
          expect(await exists(paths.custodyPath)).toBe(false);
          throw new Error("authored candidate crash before custody");
        },
      }),
    ),
  ).rejects.toThrow(/authored candidate crash before custody/u);
  expect(await exists(journal.containerPath)).toBe(false);
  expect(await exists(paths.custodyPath)).toBe(false);

  let hookInvocations = 0;
  const retired = await reconcile(testCase.context, {
    beforeRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("No second move is authorized");
    },
    afterRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("No second move is authorized");
    },
  });
  expect(retired).toMatchObject({ status: "retired", current: first.pin });
  if (retired.status !== "retired") throw new Error("Expected known candidate move reconciliation");
  await assertSafeCustody(testCase, retired.receipt, "candidate", journal.operationId);
  expect(hookInvocations).toBe(0);
  expect(await journalOf(testCase)).toBeNull();
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "clean", current: first.pin });
});

nativeBudgetIt("refuses an incomplete candidate retry whose native membership proof changed", async () => {
  const testCase = await freshCase("candidate-intent-membership");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        createBundle: async () => {
          throw new Error("authored incomplete create");
        },
      }),
    ),
  ).rejects.toThrow(/authored incomplete create/u);
  const journal = await journalOf(testCase);
  expect(journal.stage).toBe("creating");
  const paths = retirementPathsFor(testCase, "candidate", journal.operationId);
  await expect(
    reconcile(
      testCase.context,
      adapter(testCase.root, {
        afterRetirementMove: async (input) => {
          expect(input).toMatchObject({
            targetKind: "candidate",
            targetId: journal.operationId,
            sourcePath: journal.containerPath,
            destinationPath: paths.destinationPath,
          });
          // Restore the exact authored payload before throwing so custody was
          // never written and the persisted known intent can be retried.
          await rename(input.destinationPath, input.sourcePath);
          throw new Error("authored candidate crash before custody");
        },
      }),
    ),
  ).rejects.toThrow(/authored candidate crash before custody/u);
  const knownIntent = await readJson(paths.intentPath);
  expect(knownIntent).toMatchObject({
    targetKind: "candidate",
    targetId: journal.operationId,
    bundleSha256: null,
  });
  expect(knownIntent.nativeProof.treeSha256).toMatch(/^[a-f0-9]{64}$/u);
  expect(await exists(paths.custodyPath)).toBe(false);

  // The retry sees the same known outside intent but a different membership
  // tree. With no bundle hash, the journaled treeSha256 native proof must still
  // fail closed instead of trusting the changed candidate.
  await mkdir(join(journal.containerPath, names.bundle));
  await writeFile(join(journal.containerPath, names.bundle, "backup.json"), "authored membership change\n");

  await expect(reconcile(testCase.context, {})).rejects.toMatchObject({
    code: "ownership-uncertain",
    message: expect.stringMatching(/Retirement members differ from the journaled native proof/u),
  });
  expect(await exists(paths.custodyPath)).toBe(false);
  expect(await journalOf(testCase)).not.toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
});

nativeBudgetIt("restarts a completed candidate journal from its stored receipt without reading the purged payload", async () => {
  const testCase = await freshCase("candidate-complete");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        verifyBundle: async () => {
          throw new Error("authored verify failure");
        },
      }),
    ),
  ).rejects.toThrow(/authored verify failure/u);
  const journal = await journalOf(testCase);
  let captured: CapturedRetirementMetadata | null = null;
  const firstRetirement = await reconcile(
    testCase.context,
    adapter(testCase.root, {
      beforeRetirementMove: async () => {
        captured = await captureRetirementMetadata(testCase);
      },
    }),
  );
  expect(firstRetirement).toMatchObject({ status: "retired", current: first.pin });
  if (!captured) throw new Error("Expected captured pre-move candidate metadata");
  const paths = retirementPathsFor(testCase, "candidate", journal.operationId);
  await restoreInterruptedRetirement(testCase, captured, "candidate", journal.operationId, { complete: true });
  await purgeAuthoredTarget(testCase, paths.destinationPath);

  const forbidden: ManagedQuarantineCallbacks = {
    beforeRetirementMove: async () => {
      throw new Error("The stored receipt must be used");
    },
    afterRetirementMove: async () => {
      throw new Error("The stored receipt must be used");
    },
  };
  const result = await reconcile(testCase.context, forbidden);
  expect(result).toMatchObject({ status: "retired", current: first.pin });
  if (result.status !== "retired") throw new Error("Expected stored candidate receipt reconciliation");
  await assertSafeCustody(testCase, result.receipt, "candidate", journal.operationId);
  expect(await journalOf(testCase)).toBeNull();
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "clean", current: first.pin });
});

nativeBudgetIt("refuses to abandon a candidate while the current pin proof is corrupted and never invokes a move hook", async () => {
  const testCase = await freshCase("abandon-current-invalid");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        verifyBundle: async () => {
          throw new Error("authored verify failure");
        },
      }),
    ),
  ).rejects.toThrow(/authored verify failure/u);
  const journal = await journalOf(testCase);
  expect(journal.stage).toBe("failed");
  await writeFile(join(first.pin.bundlePath, "user.sqlite"), "corrupted current bundle\n", { flag: "a" });
  let hookInvoked = false;
  await expect(
    reconcile(testCase.context, {
      beforeRetirementMove: async () => {
        hookInvoked = true;
        throw new Error("The candidate must not be moved");
      },
      afterRetirementMove: async () => {
        hookInvoked = true;
        throw new Error("The candidate must not be moved");
      },
    }),
  ).rejects.toMatchObject({ code: "verification-mismatch" });
  expect(hookInvoked).toBe(false);
  expect(await exists(journal.containerPath)).toBe(true);
  expect(await journalOf(testCase)).not.toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
});

nativeBudgetIt("refuses a foreign occupied planned retirement target without moving or publishing SAFE", async () => {
  const testCase = await freshCase("foreign-planned-target");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  await mkdir(paths.destinationPath);
  await writeFile(join(paths.destinationPath, "foreign.txt"), "not the retained source\n");
  const second = await legacyReplace(testCase, first.pin);
  expect(second.retirement).toMatchObject({ status: "pending", safeToDelete: false, sourcePath: first.pin.containerPath });
  if (second.retirement.status === "pending") expect(second.retirement.notice).toMatch(/Occupied path refused/u);
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await readFile(join(paths.destinationPath, "foreign.txt"), "utf8")).toBe("not the retained source\n");
  expect(await exists(paths.intentPath)).toBe(false);
  expect(await exists(paths.custodyPath)).toBe(false);
  expect(await stateOf(testCase)).toMatchObject({
    current: second.pin,
    pendingRetirement: { predecessor: { pinId: first.pin.pinId } },
  });
});

nativeBudgetIt("refuses a source corrupted by a hook before Core ownership and native move proof", async () => {
  const testCase = await freshCase("source-corrupt-before-move");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  const second = await legacyReplace(testCase, first.pin, {
    beforeRetirementMove: async (input) => {
      await writeFile(join(input.sourcePath, "bundle", "user.sqlite"), "corrupted before native move\n", { flag: "a" });
    },
  });
  expect(second.retirement).toMatchObject({ status: "pending", safeToDelete: false, sourcePath: first.pin.containerPath });
  if (second.retirement.status === "pending") expect(second.retirement.notice).toMatch(/Retirement source changed before its move/u);
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await exists(paths.destinationPath)).toBe(false);
  expect(await exists(paths.intentPath)).toBe(false);
  expect(await exists(paths.custodyPath)).toBe(false);
});

nativeBudgetIt("ignores hook return values that try to declare SAFE or choose a foreign path", async () => {
  const testCase = await freshCase("hook-forged-safe");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  const decoy = join(testCase.root, "hook-chosen-destination");
  const fakeReceipt = {
    verified: true,
    decision: "SAFE TO DELETE",
    sourcePath: first.pin.containerPath,
    destinationPath: decoy,
    receiptPath: join(testCase.root, "hook-forged-receipt.json"),
    receiptSha256: "0".repeat(64),
    sourceAbsent: true,
    targetKind: "predecessor",
    targetId: first.pin.pinId,
  };
  const second = await legacyReplace(testCase, first.pin, {
    beforeRetirementMove: async () => fakeReceipt,
    afterRetirementMove: async () => fakeReceipt,
  });
  expect(second.retirement).toMatchObject({ status: "retired", safeToDelete: true });
  if (second.retirement.status !== "retired") throw new Error("Expected the hook to move the authored predecessor");
  const custody = await assertSafeCustody(testCase, second.retirement.receipt, "predecessor", first.pin.pinId);
  expect(custody.destinationPath).toBe(paths.destinationPath);
  expect(second.retirement.receipt.destinationPath).not.toBe(decoy);
  expect(await exists(decoy)).toBe(false);
  expect(await exists(fakeReceipt.receiptPath)).toBe(false);
});

nativeBudgetIt("never lists or opens other entries of the shared Trash root", async () => {
  const testCase = await freshCase("trash-root-foreign-entries");
  const foreignFolder = join(testCase.quarantineRoot, "foreign-folder");
  const foreignNested = join(foreignFolder, "notes.txt");
  const foreignLoose = join(testCase.quarantineRoot, "foreign-loose.txt");
  await mkdir(foreignFolder);
  await writeFile(foreignNested, "authored foreign nested bytes\n");
  await writeFile(foreignLoose, "authored foreign loose bytes\n");
  const nestedBytes = await readFile(foreignNested);
  const looseBytes = await readFile(foreignLoose);
  observedListings.paths = [];
  observedListings.active = true;
  let receipt: ManagedQuarantineReceipt;
  try {
    const first = await runManagedBackup(testCase.context, adapter(testCase.root));
    const second = await legacyReplace(testCase, first.pin);
    expect(second.retirement).toMatchObject({ status: "retired", safeToDelete: true });
    if (second.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
    await assertSafeCustody(testCase, second.retirement.receipt, "predecessor", first.pin.pinId);
    receipt = second.retirement.receipt;
  } finally {
    observedListings.active = false;
  }
  expect(receipt.sourceAbsent).toBe(true);
  expect(observedListings.paths.length).toBeGreaterThan(0);
  const forbidden = new Set(
    [testCase.quarantineRoot, dirname(testCase.quarantineRoot), foreignFolder, foreignNested, foreignLoose].map((path) =>
      resolve(path),
    ),
  );
  expect(observedListings.paths.filter((path) => forbidden.has(resolve(path)))).toEqual([]);
  expect(await readFile(foreignNested)).toEqual(nestedBytes);
  expect(await readFile(foreignLoose)).toEqual(looseBytes);
});

nativeBudgetIt("refuses to publish when the selection changes during asynchronous verification", async () => {
  const testCase = await freshCase("selection-change-during-verify");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        verifyBundle: async (input) => {
          const proof = { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
          await writeFile(
            testCase.selectionPath,
            `${JSON.stringify({ format: managedBackupSelectionFormat, revision: 99 })}\n`,
          );
          return proof;
        },
      }),
    ),
  ).rejects.toMatchObject({ code: "selection-changed" });
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  const journal = await journalOf(testCase);
  expect(journal.stage).toBe("created");
  expect(await exists(journal.containerPath)).toBe(true);
  expect(await sha256File(testCase.selectionPath)).not.toBe(testCase.context.selection.sha256);
});

nativeBudgetIt("honors already-aborted and mid-create or mid-verify cancellation without publishing or cleaning up", async () => {
  const abortedCase = await freshCase("cancel-already-aborted");
  const preAborted = new AbortController();
  preAborted.abort();
  await expect(
    runManagedBackup(abortedCase.context, adapter(abortedCase.root), { signal: preAborted.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await exists(abortedCase.stateDirectory)).toBe(false);
  expect(await readdir(abortedCase.destinationDirectory)).toEqual([]);

  const testCase = await freshCase("cancel-mid-flight");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));

  const createController = new AbortController();
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        createBundle: async (input) => {
          await writeBundle(input);
          createController.abort();
        },
      }),
      { signal: createController.signal },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  let journal = await journalOf(testCase);
  expect(journal.stage).toBe("created");
  expect(await exists(journal.containerPath)).toBe(true);
  expect(await reconcile(testCase.context, adapter(testCase.root))).toMatchObject({ status: "retired", current: first.pin });
  expect(await journalOf(testCase)).toBeNull();

  const verifyController = new AbortController();
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        verifyBundle: async (input) => {
          const proof = { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
          verifyController.abort();
          return proof;
        },
      }),
      { signal: verifyController.signal },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  journal = await journalOf(testCase);
  expect(journal.stage).toBe("created");
  expect(await exists(journal.containerPath)).toBe(true);
  expect(await reconcile(testCase.context, adapter(testCase.root))).toMatchObject({ status: "retired", current: first.pin });
  expect(await journalOf(testCase)).toBeNull();
});
nativeBudgetIt("never reports a clean current recovery when its bundle proof changed", async () => {
  const testCase = await freshCase("clean-current-invalid");
  const published = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(await journalOf(testCase)).toBeNull();
  await writeFile(join(published.pin.bundlePath, "user.sqlite"), "changed after publication\n", { flag: "a" });
  let moved = false;
  await expect(reconcile(testCase.context, {
    beforeRetirementMove: async () => { moved = true; throw new Error("No move is authorized"); },
    afterRetirementMove: async () => { moved = true; throw new Error("No move is authorized"); },
  })).rejects.toMatchObject({ code: "verification-mismatch" });
  expect(moved).toBe(false);
  expect(await exists(published.pin.containerPath)).toBe(true);
});

async function interruptedPredecessor(label: string): Promise<{
  testCase: Case;
  first: Awaited<ReturnType<typeof runManagedBackup>>;
  second: Awaited<ReturnType<typeof runManagedBackup>>;
  paths: ReturnType<typeof retirementPathsFor>;
}> {
  const testCase = await freshCase(label);
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const second = await legacyReplace(testCase, first.pin, {
    afterRetirementMove: async () => {
      throw new Error("authored crash after the known move");
    },
  });
  if (second.retirement.status !== "pending") throw new Error("Expected a known predecessor move");
  return { testCase, first, second, paths: retirementPathsFor(testCase, "predecessor", first.pin.pinId) };
}

nativeBudgetIt("reconciles from outside custody after the authored retired target is purged immediately after SAFE", async () => {
  const testCase = await freshCase("purge-after-safe");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const second = await legacyReplace(testCase, first.pin);
  if (second.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  await assertSafeCustody(testCase, second.retirement.receipt, "predecessor", first.pin.pinId);
  await purgeAuthoredTarget(testCase, paths.destinationPath);
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "clean", current: second.pin });
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  expect(await exists(second.retirement.receipt.receiptPath)).toBe(true);
  // The user empties the disposable quarantine root after SAFE. Inventory and
  // clean reconciliation must rely on owned state metadata, never recreate Trash.
  await rmdir(testCase.quarantineRoot);
  const trashAbsent = async () => !(await readdir(testCase.root)).includes(basename(testCase.quarantineRoot));
  expect(await trashAbsent()).toBe(true);
  expect(await readInventory(testCase.context)).toMatchObject({
    enrolled: true,
    current: second.pin,
    pendingRetirement: null,
    journal: null,
  });
  const hooks: string[] = [];
  const forbidden = adapter(testCase.root, {
    log: hooks,
    createBundle: async () => { throw new Error("Clean reconciliation must not create a bundle"); },
    verifyBundle: async () => { throw new Error("Clean reconciliation must not verify a bundle"); },
    beforeRetirementMove: async () => { throw new Error("Retirement hooks must not run"); },
    afterRetirementMove: async () => { throw new Error("Retirement hooks must not run"); },
  });
  expect(await reconcile(testCase.context, forbidden)).toMatchObject({ status: "clean", current: second.pin });
  expect(await trashAbsent()).toBe(true);
  expect(hooks).toEqual([]);
  // D105: a deleted Trash folder is never an error. The next backup recreates the
  // root (after the layout checks) and retires its predecessor into it.
  const third = await legacyReplace(testCase, second.pin);
  if (third.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
  expect(await trashAbsent()).toBe(false);
  await assertSafeCustody(testCase, third.retirement.receipt, "predecessor", second.pin.pinId);
  expect(await stateOf(testCase)).toMatchObject({ current: third.pin, pendingRetirement: null });
});

// #216: the SAFE folder's parent (the Trash root) is also recreated on demand.
nativeBudgetIt("recreates a deleted Trash root before the next SAFE move", async () => {
  const testCase = await freshCase("trash-root-deleted"),
    desktop = join(testCase.root, "desktop"),
    trash = join(desktop, "Project Trash"),
    context = { ...testCase.context, quarantineRoot: join(trash, "SAFE TO DELETE") };
  testCase.context = context;
  await mkdir(desktop);
  const first = await runManagedBackup(context, adapter(testCase.root));
  await rm(trash, { recursive: true, force: true });
  expect(await exists(trash)).toBe(false);
  const second = await legacyReplace(testCase, first.pin);
  if (second.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
  expect((await lstat(context.quarantineRoot)).isDirectory()).toBe(true);
  await assertSafeCustody(testCase, second.retirement.receipt, "predecessor", first.pin.pinId);
});

nativeBudgetIt("resumes a journaled retirement after the Trash folder itself was deleted and recreated", async () => {
  const { testCase, first, second, paths } = await interruptedPredecessor("trash-recreated");
  // Rewind the authored move so the journaled intent is still unexecuted, then the
  // user deletes the (now empty) Trash folder. Its identity can no longer match the intent.
  await rename(paths.destinationPath, first.pin.containerPath);
  await rmdir(testCase.quarantineRoot);
  const reconciled = await reconcile(testCase.context, {});
  expect(reconciled).toMatchObject({ status: "retired", current: second.pin });
  if (reconciled.status !== "retired") throw new Error("Expected the journaled retirement to complete");
  await assertSafeCustody(testCase, reconciled.receipt, "predecessor", first.pin.pinId);
  expect((await readJson(paths.custodyPath)).quarantineRootIdentity).toEqual(await identityOf(testCase.quarantineRoot));
  expect(await exists(paths.destinationPath)).toBe(true);
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
});

nativeBudgetIt("finishes a journaled retirement at its recorded Trash root after the Trash path changes", async () => {
  const { testCase, first, second, paths } = await interruptedPredecessor("trash-path-changed");
  // Rewind the authored move so the journaled intent is still unexecuted, then
  // point the live context at a different Trash path.
  await rename(paths.destinationPath, first.pin.containerPath);
  const nextRoot = join(testCase.root, "quarantine-moved");
  const reconciled = await reconcile({ ...testCase.context, quarantineRoot: nextRoot }, {});
  expect(reconciled).toMatchObject({ status: "retired", current: second.pin });
  if (reconciled.status !== "retired") throw new Error("Expected the journaled retirement to complete");
  // The journal's own root is used; the replacement path is not silently adopted.
  expect(reconciled.receipt.destinationPath).toBe(paths.destinationPath);
  expect(await exists(paths.destinationPath)).toBe(true);
  expect(await exists(nextRoot)).toBe(false);
  await assertSafeCustody(testCase, reconciled.receipt, "predecessor", first.pin.pinId);
  expect(await journalOf(testCase)).toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
});

nativeBudgetIt("replays a pre-SAFE custody record when the live Trash root gained the SAFE TO DELETE child", async () => {
  const testCase = await freshCase("pre-safe-root-custody");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  let captured: CapturedRetirementMetadata | null = null;
  const second = await legacyReplace(testCase, first.pin, {
    beforeRetirementMove: async () => {
      captured = await captureRetirementMetadata(testCase);
    },
  });
  if (second.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
  if (!captured) throw new Error("Expected captured pre-move metadata");
  // Rebuild the journal as it was written before #216: the destination is a
  // direct child of the Trash root, not of its SAFE TO DELETE child.
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  await restoreInterruptedRetirement(testCase, captured, "predecessor", first.pin.pinId, { complete: false });
  await purgeAuthoredTarget(testCase, paths.destinationPath);
  await writeFile(testCase.configPath, "authored configuration changed after SAFE\n");
  const liveRoot = join(testCase.context.quarantineRoot, "SAFE TO DELETE");
  const reconciled = await reconcile({ ...testCase.context, quarantineRoot: liveRoot }, {});
  expect(reconciled).toMatchObject({ status: "retired", current: second.pin });
  if (reconciled.status !== "retired") throw new Error("Expected the pre-SAFE custody to replay");
  expect(reconciled.receipt.destinationPath).toBe(paths.destinationPath);
  expect(await journalOf(testCase)).toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
});

nativeBudgetIt("still refuses a linked Trash root without writing into its target", async () => {
  const testCase = await freshCase("trash-linked");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await seedLegacyPending(testCase, first.pin);
  const target = join(testCase.root, "linked-trash-target");
  await mkdir(target);
  await rmdir(testCase.quarantineRoot);
  await symlink(target, testCase.quarantineRoot, "junction");
  try {
    await expect(reconcile(testCase.context, {})).rejects.toMatchObject({ code: "unsafe-path" });
    expect(await readdir(target)).toEqual([]);
  } finally {
    // Remove only the link (never its target) so the case holds no link when its fixture is retired.
    await rm(testCase.quarantineRoot);
  }
});

nativeBudgetIt("reconciles committed outside custody after a crash before the journal ack even when the target is purged", async () => {
  const testCase = await freshCase("crash-after-custody");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  let captured: CapturedRetirementMetadata | null = null;
  const second = await legacyReplace(testCase, first.pin, {
    beforeRetirementMove: async () => {
      captured = await captureRetirementMetadata(testCase);
    },
  });
  if (second.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
  if (!captured) throw new Error("Expected captured pre-move metadata");
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  await restoreInterruptedRetirement(testCase, captured, "predecessor", first.pin.pinId, { complete: false });
  await purgeAuthoredTarget(testCase, paths.destinationPath);
  // SAFE replay is bound to known outside custody metadata, so the live inputs
  // and the now-empty authored quarantine root may change or disappear without
  // making the committed receipt depend on a payload read.
  await writeFile(testCase.configPath, "authored configuration changed after SAFE\n");
  await writeFile(testCase.selectionPath, `${JSON.stringify({ format: managedBackupSelectionFormat, revision: 98 })}\n`);
  await rmdir(testCase.context.quarantineRoot);

  let hookInvocations = 0;
  const reconciled = await reconcile(testCase.context, {
    beforeRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("The committed custody must be used");
    },
    afterRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("The committed custody must be used");
    },
  });
  expect(reconciled).toMatchObject({ status: "retired", current: second.pin });
  if (reconciled.status !== "retired") throw new Error("Expected custody-only reconciliation");
  await assertSafeCustody(testCase, reconciled.receipt, "predecessor", first.pin.pinId);
  expect(hookInvocations).toBe(0);
  expect(await journalOf(testCase)).toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  // A new operation after SAFE truthfully refuses the changed live inputs.
  await expect(readInventory(testCase.context)).rejects.toMatchObject({
    code: expect.stringMatching(/^(?:config-changed|selection-changed)$/u),
  });
});

nativeBudgetIt("finishes a crash-after-move retirement after the Trash payload and folder were emptied", async () => {
  const { testCase, first, second, paths } = await interruptedPredecessor("destination-empty-after-crash");
  expect(await exists(paths.destinationPath)).toBe(true);
  expect(await exists(paths.custodyPath)).toBe(false);
  await purgeAuthoredTarget(testCase, paths.destinationPath);
  // The user also empties the disposable Trash folder itself after the crash.
  await rmdir(testCase.quarantineRoot);
  let hookInvocations = 0;
  const reconciled = await reconcile(testCase.context, {
    beforeRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("No move is authorized");
    },
    afterRetirementMove: async () => {
      hookInvocations += 1;
      throw new Error("No move is authorized");
    },
  });
  expect(reconciled).toMatchObject({ status: "retired", current: second.pin });
  if (reconciled.status !== "retired") throw new Error("Expected destination-absent reconciliation");
  const custody = await assertSafeCustody(testCase, reconciled.receipt, "predecessor", first.pin.pinId);
  expect(custody.destinationAbsentAtCommit).toBe(true);
  expect(custody.destinationIdentity ?? null).toBeNull();
  // SAFE here records the verified intent and absent source, not a payload
  // inspection: nothing remained in Trash to inspect.
  expect(custody.verified).toBe(true);
  expect(custody.nativeProof.platform).toBe("win32");
  expect(hookInvocations).toBe(0);
  expect(await exists(paths.destinationPath)).toBe(false);
  expect(await journalOf(testCase)).toBeNull();
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "clean", current: second.pin });
  // Automatic replacement is unblocked: the next run publishes and retires cleanly.
  const third = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(third).toMatchObject({ status: "published", previousPinId: second.pin.pinId });
  expect(await stateOf(testCase)).toMatchObject({ current: third.pin, pendingRetirement: null });
});

nativeBudgetIt("refuses destination-absent recovery when its binding proof or destination identity changed", async () => {
  const changed = await interruptedPredecessor("destination-absent-binding-changed");
  await purgeAuthoredTarget(changed.testCase, changed.paths.destinationPath);
  const journal = await journalOf(changed.testCase);
  journal.retirement.binding.bundleSha256 = "0".repeat(64);
  await writeFile(join(changed.testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  await expect(reconcile(changed.testCase.context, {})).rejects.toMatchObject({
    code: "state-mismatch",
    message: expect.stringContaining("Retirement intent does not match this operation and protected pin"),
  });
  expect(await exists(changed.paths.custodyPath)).toBe(false);

  const occupied = await interruptedPredecessor("destination-absent-occupied");
  await purgeAuthoredTarget(occupied.testCase, occupied.paths.destinationPath);
  await mkdir(occupied.paths.destinationPath);
  await writeFile(join(occupied.paths.destinationPath, "foreign.txt"), "authored replacement\n");
  await expect(reconcile(occupied.testCase.context, {})).rejects.toMatchObject({
    code: "receipt-invalid",
    message: expect.stringContaining("Moved root does not match the exact source"),
  });
  expect(await exists(occupied.paths.custodyPath)).toBe(false);
  expect(await stateOf(occupied.testCase)).toMatchObject({
    current: occupied.second.pin,
    pendingRetirement: { predecessor: { pinId: occupied.first.pin.pinId } },
  });
});

nativeBudgetIt("fails closed on missing, changed or cross-target outside retirement metadata without reading the purged payload", async () => {
  const missing = await interruptedPredecessor("metadata-missing");
  await rm(missing.paths.intentPath);
  await purgeAuthoredTarget(missing.testCase, missing.paths.destinationPath);
  await expect(reconcile(missing.testCase.context, {})).rejects.toMatchObject({ code: "state-mismatch" });
  expect(await exists(missing.paths.custodyPath)).toBe(false);
  expect(await stateOf(missing.testCase)).toMatchObject({
    current: missing.second.pin,
    pendingRetirement: { predecessor: { pinId: missing.first.pin.pinId } },
  });

  const changed = await interruptedPredecessor("metadata-changed");
  const intent = await readJson(changed.paths.intentPath);
  intent.bundleSha256 = "0".repeat(64);
  await writeFile(changed.paths.intentPath, `${JSON.stringify(intent, null, 2)}\n`);
  await purgeAuthoredTarget(changed.testCase, changed.paths.destinationPath);
  await expect(reconcile(changed.testCase.context, {})).rejects.toMatchObject({ code: "state-mismatch" });
  expect(await exists(changed.paths.custodyPath)).toBe(false);

  const crossed = await interruptedPredecessor("metadata-cross-target");
  const journal = await journalOf(crossed.testCase);
  journal.retirement.binding.targetId = randomUUID();
  await writeFile(join(crossed.testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  await purgeAuthoredTarget(crossed.testCase, crossed.paths.destinationPath);
  await expect(reconcile(crossed.testCase.context, {})).rejects.toMatchObject({ code: "state-mismatch" });
  expect(await exists(crossed.paths.custodyPath)).toBe(false);
});

nativeBudgetIt("refuses tampered outside custody metadata without falling back to the purged payload", async () => {
  const testCase = await freshCase("custody-tampered");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  let captured: CapturedRetirementMetadata | null = null;
  const second = await legacyReplace(testCase, first.pin, {
    beforeRetirementMove: async () => {
      captured = await captureRetirementMetadata(testCase);
    },
  });
  if (second.retirement.status !== "retired") throw new Error("Expected predecessor retirement");
  if (!captured) throw new Error("Expected captured pre-move metadata");
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  await restoreInterruptedRetirement(testCase, captured, "predecessor", first.pin.pinId, { complete: false });
  const custody = await readJson(paths.custodyPath);
  custody.decision = "NOT SAFE";
  await writeFile(paths.custodyPath, `${JSON.stringify(custody, null, 2)}\n`);
  await purgeAuthoredTarget(testCase, paths.destinationPath);
  await expect(reconcile(testCase.context, {})).rejects.toMatchObject({ code: "state-mismatch" });
  expect(await exists(paths.custodyPath)).toBe(true);
});

nativeBudgetIt("fails closed without SAFE when a native file lease blocks retirement preparation", async () => {
  const testCase = await freshCase("native-lease-blocked");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const paths = retirementPathsFor(testCase, "predecessor", first.pin.pinId);
  const holder: { lease: { release(): Promise<void> } | null } = { lease: null };
  let secondPinId = "";
  try {
    const second = await legacyReplace(testCase, first.pin, {
      beforeRetirementMove: async (input) => {
        holder.lease = await holdNativeLease(join(input.sourcePath, "bundle", "user.sqlite"), testCase.root);
      },
    });
    secondPinId = second.pin.pinId;
    expect(holder.lease).not.toBeNull();
    expect(second.retirement).toMatchObject({ status: "pending", safeToDelete: false, sourcePath: first.pin.containerPath });
    expect(await exists(first.pin.containerPath)).toBe(true);
    expect(await exists(paths.destinationPath)).toBe(false);
    expect(await exists(paths.intentPath)).toBe(false);
    expect(await exists(paths.custodyPath)).toBe(false);
    expect(await stateOf(testCase)).toMatchObject({
      current: second.pin,
      pendingRetirement: { predecessor: { pinId: first.pin.pinId } },
    });
  } finally {
    if (holder.lease) await holder.lease.release();
  }

  const retired = await reconcile(testCase.context, {});
  expect(retired).toMatchObject({ status: "retired" });
  if (retired.status !== "retired") throw new Error("Expected recovery after the native lease was released");
  expect(retired.current?.pinId).toBe(secondPinId);
  await assertSafeCustody(testCase, retired.receipt, "predecessor", first.pin.pinId);
});

nativeBudgetIt("keeps the current recovery when an incomplete candidate is purged before any pre-move intent", async () => {
  const testCase = await freshCase("incomplete-candidate-purge");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await expect(
    runManagedBackup(
      testCase.context,
      adapter(testCase.root, {
        createBundle: async () => {
          throw new Error("authored incomplete create");
        },
      }),
    ),
  ).rejects.toThrow(/authored incomplete create/u);
  const journal = await journalOf(testCase);
  expect(journal.stage).toBe("creating");
  await purgeAuthoredTarget(testCase, journal.containerPath, {
    root: testCase.destinationDirectory,
    prefix: "managed-backup-",
  });
  await expect(reconcile(testCase.context, {})).rejects.toMatchObject({ code: "receipt-invalid" });
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  expect(await journalOf(testCase)).not.toBeNull();
  expect(await exists(retirementPathsFor(testCase, "candidate", journal.operationId).custodyPath)).toBe(false);
  await expect(runManagedBackup(testCase.context, adapter(testCase.root))).rejects.toMatchObject({
    code: "reconciliation-required",
  });
});

// IA-172: the copy and verify phases are separate; only verification may pin or retire anything.
nativeBudgetIt("copy phase leaves the predecessor pinned and untouched, and a second run is refused while the candidate waits", async () => {
  const testCase = await freshCase("two-phase-copy");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const events: string[] = [];
  const copied = await copyManagedBackup(testCase.context, adapter(testCase.root, { log: events }));
  expect(copied).toMatchObject({ status: "copied", predecessorPinId: first.pin.pinId });
  expect(events).toEqual(["create"]);
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  expect((await journalOf(testCase)).stage).toBe("created");
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await exists(join(testCase.stateDirectory, "custody"))).toBe(false);
  await expect(copyManagedBackup(testCase.context, adapter(testCase.root))).rejects.toMatchObject({ code: "reconciliation-required" });
  await expect(runManagedBackup(testCase.context, adapter(testCase.root))).rejects.toMatchObject({ code: "reconciliation-required" });
  expect((await readInventory(testCase.context)).candidates).toHaveLength(2);
});

nativeBudgetIt("verify phase publishes the copied candidate and deletes the predecessor in place", async () => {
  const testCase = await freshCase("two-phase-verify");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const copied = await copyManagedBackup(testCase.context, adapter(testCase.root));
  const events: string[] = [];
  const result = await verifyManagedBackup(testCase.context, adapter(testCase.root, { log: events }));
  expect(events).toEqual(["verify"]);
  expect(result).toMatchObject({
    status: "published",
    previousPinId: first.pin.pinId,
    retirement: { status: "deleted" },
  });
  expect(result.pin.pinId).toBe(copied.operationId);
  expect(await journalOf(testCase)).toBeNull();
  expect(await exists(first.pin.containerPath)).toBe(false);
  await expect(verifyManagedBackup(testCase.context, adapter(testCase.root))).rejects.toMatchObject({ code: "state-mismatch" });
});

nativeBudgetIt("a first copy with no predecessor verifies and publishes without any retirement", async () => {
  const testCase = await freshCase("two-phase-first");
  await copyManagedBackup(testCase.context, adapter(testCase.root));
  const result = await verifyManagedBackup(testCase.context, adapter(testCase.root));
  expect(result).toMatchObject({ status: "published", previousPinId: null, retirement: { status: "none" } });
});

nativeBudgetIt("a failed verification flags the candidate and keeps the predecessor pinned and unmoved", async () => {
  const testCase = await freshCase("two-phase-verify-fails");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const predecessorIdentity = await identityOf(first.pin.containerPath);
  const predecessorProof = await proofOfBundle(first.pin.bundlePath);
  await copyManagedBackup(testCase.context, adapter(testCase.root));
  const events: string[] = [];
  await expect(
    verifyManagedBackup(testCase.context, adapter(testCase.root, {
      log: events,
      verifyBundle: async () => ({ verificationId: randomUUID(), bundleSha256: "0".repeat(64), manifestSha256: "0".repeat(64) }),
    })),
  ).rejects.toMatchObject({ code: "verification-mismatch" });
  expect(events).not.toContain("before-predecessor");
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  expect(await journalOf(testCase)).toMatchObject({ stage: "failed", notice: expect.stringMatching(/does not match/u) });
  // The failed candidate is the only thing flagged: the verified predecessor
  // keeps its identity and exact bundle bytes, and no retirement intent or SAFE
  // custody record exists for it.
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await identityOf(first.pin.containerPath)).toEqual(predecessorIdentity);
  expect(await proofOfBundle(first.pin.bundlePath)).toEqual(predecessorProof);
  expect(await exists(join(testCase.stateDirectory, "custody"))).toBe(false);
  expect((await readInventory(testCase.context)).current).toEqual(first.pin);
});

nativeBudgetIt("a cancelled verification leaves a resumable candidate that a later verify publishes", async () => {
  const testCase = await freshCase("two-phase-resume");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const copied = await copyManagedBackup(testCase.context, adapter(testCase.root));
  const controller = new AbortController();
  await expect(
    verifyManagedBackup(testCase.context, adapter(testCase.root, {
      verifyBundle: async (input) => {
        controller.abort();
        return { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
      },
    }), { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await stateOf(testCase)).toMatchObject({ current: first.pin, pendingRetirement: null });
  expect((await journalOf(testCase)).stage).toBe("created");
  const result = await verifyManagedBackup(testCase.context, adapter(testCase.root));
  expect(result.pin.pinId).toBe(copied.operationId);
  expect(result.retirement.status).toBe("deleted");
});

// Protects #102: the destination-absent custody writer and verifier fail closed on contradictory, forged or stale input.
nativeBudgetIt("refuses contradictory, forged and tampered destination-absent custody", async () => {
  const stuck = await interruptedPredecessor("destination-absent-refusals");
  await purgeAuthoredTarget(stuck.testCase, stuck.paths.destinationPath);
  const journal = await journalOf(stuck.testCase);
  const binding = { ...journal.retirement.binding, quarantineRootIdentity: journal.retirement.binding.quarantineRootIdentity };
  const intent = { intentPath: stuck.paths.intentPath, intentSha256: journal.retirement.intentSha256 };
  const write = (identityValue: any, options?: { destinationAbsentAtCommit?: true }) =>
    writeManagedRetirementCustody(stuck.testCase.stateDirectory, binding, intent, identityValue, options);
  await expect(write(null)).rejects.toThrow(/Destination absence must be recorded explicitly/u);
  await expect(write(binding.sourceIdentity, { destinationAbsentAtCommit: true })).rejects.toThrow(
    /marker contradicts a read destination/u,
  );
  await mkdir(binding.sourcePath);
  await expect(write(null, { destinationAbsentAtCommit: true })).rejects.toThrow(/requires the source to be gone/u);
  await rmdir(binding.sourcePath);
  await mkdir(binding.destinationPath);
  await expect(write(null, { destinationAbsentAtCommit: true })).rejects.toThrow(/requires the destination to be absent/u);
  await rmdir(binding.destinationPath);
  expect(await exists(stuck.paths.custodyPath)).toBe(false);

  // A real marker custody, then forged variants of it.
  await write(null, { destinationAbsentAtCommit: true });
  const custody: any = await readJson(stuck.paths.custodyPath);
  const original = JSON.stringify(custody, null, 2) + "\n";
  const verify = () => verifyManagedRetirementCustody(stuck.testCase.stateDirectory, binding, custody.intentSha256);
  await expect(verify()).resolves.toMatchObject({ custody: { destinationAbsentAtCommit: true } });
  const store = async (value: any, rehash: boolean) =>
    writeFile(
      stuck.paths.custodyPath,
      JSON.stringify(rehash ? { ...value, recordSha256: retirementRecordHash(value) } : value, null, 2) + "\n",
    );
  // Dropping the marker without re-hashing breaks the record hash (the marker is covered).
  const { destinationAbsentAtCommit: _marker, ...withoutMarker } = custody;
  await store(withoutMarker, false);
  await expect(verify()).rejects.toThrow();
  // Marker plus a destination identity, correctly re-hashed, is still refused.
  await store({ ...custody, destinationIdentity: custody.sourceIdentity }, true);
  await expect(verify()).rejects.toThrow(/must not record a destination identity/u);
  // No marker and no destination identity, re-hashed, is refused as a missing identity.
  await store(withoutMarker, true);
  await expect(verify()).rejects.toThrow(/Custody destination identity does not match the exact source/u);
  await writeFile(stuck.paths.custodyPath, original);
});

// Phase 4 #133: new replacements delete the exact predecessor in place. These
// author only a few KiB in the shared producer fixture and never read a live store.
posixIt("keeps only the current copy after a second and a third managed backup", async () => {
  const testCase = await freshCase("posix-replacement");
  const callbacks = adapter(testCase.root);
  let current = await runManagedBackup(testCase.context, callbacks);
  for (const attempt of [2, 3]) {
    const next = await runManagedBackup(testCase.context, callbacks);
    expect(next, `backup ${attempt}`).toMatchObject({ previousPinId: current.pin.pinId, retirement: { status: "deleted" } });
    expect(await readdir(testCase.destinationDirectory)).toEqual([basename(next.pin.containerPath)]);
    expect(await stateOf(testCase)).toMatchObject({ current: next.pin, pendingRetirement: null });
    expect(await journalOf(testCase)).toBeNull();
    current = next;
  }
});

posixIt("reconciles a partially removed predecessor before copying the next backup", async () => {
  const testCase = await freshCase("posix-interrupted");
  const callbacks = adapter(testCase.root);
  const first = await runManagedBackup(testCase.context, callbacks);
  const manifest = join(first.pin.bundlePath, "backup.json");
  const removal = vi.spyOn(exactRemoval, "removeExactManagedBackupMembers").mockImplementationOnce(async () => {
    await rm(manifest);
    throw new Error("Authored interruption after the first unlink");
  });
  let second: ManagedBackupResult;
  try {
    second = await runManagedBackup(testCase.context, callbacks);
    expect(removal).toHaveBeenCalledOnce();
  } finally {
    removal.mockRestore();
  }
  expect(second.retirement).toMatchObject({ status: "pending", notice: expect.stringContaining("Authored interruption") });
  expect(await exists(manifest)).toBe(false);
  expect(await exists(join(first.pin.bundlePath, "user.sqlite"))).toBe(true);
  expect(await stateOf(testCase)).toMatchObject({
    current: second.pin,
    pendingRetirement: { removal: { intentSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) } },
  });

  // Production reconciles before it creates the next candidate. The missing
  // member's unlink was never acknowledged, so settlement stays unproven.
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "absent", current: second.pin });
  expect(await exists(first.pin.containerPath)).toBe(false);
  const third = await runManagedBackup(testCase.context, callbacks);
  expect(third).toMatchObject({ previousPinId: second.pin.pinId, retirement: { status: "deleted" } });
  expect(await readdir(testCase.destinationDirectory)).toEqual([basename(third.pin.containerPath)]);
});

posixIt("keeps the predecessor with a foreign file and reports the new copy as current", async () => {
  const testCase = await freshCase("posix-foreign");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const foreign = join(first.pin.containerPath, "foreign.txt");
  const original = join(first.pin.bundlePath, "user.sqlite");
  const originalBytes = await readFile(original);
  const second = await runManagedBackup(testCase.context, adapter(testCase.root, {
    verifyBundle: async (input) => {
      const proof = { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
      await writeFile(foreign, "foreign\n");
      return proof;
    },
  }));
  expect(second.retirement).toMatchObject({
    status: "pending", safeToDelete: false, sourcePath: first.pin.containerPath,
    notice: expect.stringContaining("The verified successor remains current"),
  });
  expect(await readFile(foreign, "utf8")).toBe("foreign\n");
  expect(await readFile(original)).toEqual(originalBytes);
  expect(await exists(join(first.pin.bundlePath, "backup.json"))).toBe(true);
  expect(await exists(second.pin.bundlePath)).toBe(true);
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: { predecessor: first.pin } });
});

async function partialRemovalPending(testCase: Case, first: ManagedBackupPin): Promise<ManagedBackupResult> {
  await chmod(join(first.bundlePath, "user.sqlite"), 0o444);
  const second = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(second.retirement).toMatchObject({ status: "pending", safeToDelete: false, sourcePath: first.containerPath });
  expect(second.retirement.status === "pending" ? second.retirement.notice : "").toMatch(/readonly/u);
  return second;
}

// With every exact file read-only the native helper refuses without removing a
// member, so the genuine intent is written while the predecessor stays complete.
// Clearing the bind authors the crash between the intent write and the state write.
async function completeUnboundRemovalPending(
  testCase: Case,
  first: ManagedBackupPin,
): Promise<{ genuine: string; current: ManagedBackupPin }> {
  const files = [join(first.bundlePath, "backup.json"), join(first.bundlePath, "user.sqlite"), join(first.containerPath, names.operation)];
  for (const path of files) await chmod(path, 0o444);
  const second = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(second.retirement).toMatchObject({ status: "pending", safeToDelete: false, sourcePath: first.containerPath });
  expect(second.retirement.status === "pending" ? second.retirement.notice : "").toMatch(/readonly/u);
  for (const path of files) expect(await exists(path)).toBe(true);
  const paths = managedRemovalIntentPaths(testCase.stateDirectory, first.pinId);
  const genuine = await readFile(paths.intentPath, "utf8");
  const state = await stateOf(testCase);
  expect(state.pendingRetirement.removal.intentSha256).toBe(await sha256File(paths.intentPath));
  state.pendingRetirement.removal.intentSha256 = null;
  await writeFile(join(testCase.stateDirectory, names.state), `${JSON.stringify(state, null, 2)}\n`);
  const journal = await journalOf(testCase);
  delete journal.removal;
  await writeFile(join(testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  for (const path of files) await chmod(path, 0o666);
  return { genuine, current: second.pin };
}

nativeBudgetIt("retries a partial in-place removal only after the successor proof and exact member identities hold again", async () => {
  const testCase = await freshCase("in-place-partial-retry");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const successorBytes = await readFile(join(first.pin.bundlePath, "user.sqlite"));
  const second = await partialRemovalPending(testCase, first.pin);
  // The helper removed earlier exact members before refusing the read-only one.
  expect(await exists(join(first.pin.containerPath, "bundle", "backup.json"))).toBe(false);
  const journal = await journalOf(testCase);
  expect(journal.removal.outcomes).toContainEqual({
    relativePath: expect.stringMatching(/\\bundle\\backup\.json$/u), type: "file", status: "removed",
  });
  const intent = await readJson(managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId).intentPath);
  expect(intent).toMatchObject({ predecessorPin: { pinId: first.pin.pinId }, successorPin: { pinId: second.pin.pinId } });
  expect(intent.members).toEqual(expect.arrayContaining([
    expect.objectContaining({ relativePath: expect.stringMatching(/\.managed-operation\.json$/u) }),
  ]));

  // A changed successor proof refuses before any resumed native call.
  await writeFile(join(second.pin.bundlePath, "user.sqlite"), "changed successor proof\n");
  const refused = await reconcile(testCase.context, {});
  expect(refused).toMatchObject({ status: "pending", current: second.pin });
  expect(await exists(first.pin.containerPath)).toBe(true);
  await writeFile(join(second.pin.bundlePath, "user.sqlite"), successorBytes);

  await chmod(join(first.pin.bundlePath, "user.sqlite"), 0o666);
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "deleted", current: second.pin });
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  expect(await exists(join(testCase.stateDirectory, "custody"))).toBe(false);
});

nativeBudgetIt("reports absent when every planned member is already absent after an attempted removal", async () => {
  const testCase = await freshCase("in-place-absent");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await partialRemovalPending(testCase, first.pin);
  await chmod(join(first.pin.bundlePath, "user.sqlite"), 0o666);
  // Simulate a lost response whose exact members are all gone.
  await rm(first.pin.containerPath, { recursive: true, force: true });
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "absent" });
  expect(await stateOf(testCase)).toMatchObject({ pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  expect(settled.current).toBeTruthy();
  expect(await exists(settled.current!.containerPath)).toBe(true);
});

nativeBudgetIt("refuses a foreign member added after the durable intent and resumes after it is gone", async () => {
  const testCase = await freshCase("in-place-foreign-member");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await partialRemovalPending(testCase, first.pin);
  const foreign = join(first.pin.containerPath, "bundle", "foreign.txt");
  await writeFile(foreign, "not planned\n");
  const refused = await reconcile(testCase.context, {});
  expect(refused).toMatchObject({ status: "pending" });
  expect(refused.status === "pending" ? refused.notice : "").toMatch(/unplanned|foreign|outside/u);
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await readFile(foreign, "utf8")).toBe("not planned\n");
  await rm(foreign);
  await chmod(join(first.pin.bundlePath, "user.sqlite"), 0o666);
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "deleted" });
  expect(await exists(first.pin.containerPath)).toBe(false);
});

nativeBudgetIt("treats a corrupt or foreign removal intent as pending and never removes its predecessor", async () => {
  const testCase = await freshCase("in-place-corrupt-intent");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const { genuine: original, current } = await completeUnboundRemovalPending(testCase, first.pin);
  const paths = managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId);
  const intent = JSON.parse(original);
  intent.members[0].identity.ino = `${BigInt(intent.members[0].identity.ino) + 1n}`;
  await writeFile(paths.intentPath, `${JSON.stringify(intent, null, 2)}\n`);
  const corrupt = await reconcile(testCase.context, {});
  expect(corrupt).toMatchObject({ status: "pending", current });
  expect(corrupt.status === "pending" ? corrupt.notice : "").toMatch(/Invalid removal intent/u);
  expect(await exists(first.pin.containerPath)).toBe(true);

  await writeFile(paths.intentPath, original);
  const incomplete = JSON.parse(original);
  incomplete.members = incomplete.members.filter((member: { relativePath: string }) => !member.relativePath.endsWith("\\bundle\\user.sqlite"));
  incomplete.manifestSha256 = removalManifestHash(incomplete.members);
  incomplete.recordSha256 = retirementRecordHash(incomplete);
  await writeFile(paths.intentPath, `${JSON.stringify(incomplete, null, 2)}\n`);
  const incompleteResult = await reconcile(testCase.context, {});
  expect(incompleteResult).toMatchObject({ status: "pending", current });
  expect(incompleteResult.status === "pending" ? incompleteResult.notice : "").toMatch(/does not match the exact persistent operation/u);
  expect(await exists(first.pin.containerPath)).toBe(true);

  await writeFile(paths.intentPath, original);
  const forged = JSON.parse(original);
  const foreignSibling = `managed-backup-${randomUUID()}`;
  forged.members.push({
    relativePath: `${foreignSibling}\\foreign.txt`, type: "file",
    identity: { dev: "1", ino: "2", birthtimeNs: "3" }, size: "1", sha256: "0".repeat(64),
  });
  forged.manifestSha256 = removalManifestHash(forged.members);
  forged.recordSha256 = retirementRecordHash(forged);
  await writeFile(paths.intentPath, `${JSON.stringify(forged, null, 2)}\n`);
  const outside = await reconcile(testCase.context, {});
  expect(outside).toMatchObject({ status: "pending", current });
  expect(outside.status === "pending" ? outside.notice : "").toMatch(/does not match the exact persistent operation/u);
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await exists(join(testCase.destinationDirectory, foreignSibling))).toBe(false);
});

nativeBudgetIt("rebinds a genuine intent left unbound by a crash only after recapturing the complete predecessor", async () => {
  const testCase = await freshCase("in-place-unbound-genuine");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  await completeUnboundRemovalPending(testCase, first.pin);
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "deleted" });
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await stateOf(testCase)).toMatchObject({ pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
});

nativeBudgetIt("refuses an unbound intent that adds a foreign member under the old container and stays unbound", async () => {
  const testCase = await freshCase("in-place-unbound-foreign");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const { genuine } = await completeUnboundRemovalPending(testCase, first.pin);
  const paths = managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId);
  const foreign = join(first.pin.containerPath, "foreign.txt");
  await writeFile(foreign, "not an exact predecessor member\n");
  const forged = JSON.parse(genuine);
  forged.members.push({
    relativePath: relative(testCase.destinationDirectory, foreign), type: "file",
    identity: await identityOf(foreign), size: (await lstat(foreign, { bigint: true })).size.toString(),
    sha256: await sha256File(foreign),
  });
  forged.manifestSha256 = removalManifestHash(forged.members);
  forged.recordSha256 = retirementRecordHash(forged);
  await writeFile(paths.intentPath, `${JSON.stringify(forged, null, 2)}\n`);
  const refused = await reconcile(testCase.context, {});
  expect(refused).toMatchObject({ status: "pending" });
  expect(refused.status === "pending" ? refused.notice : "").toMatch(/Unexpected operation container members|outside its exact container marker and bundle/u);
  expect(await readFile(foreign, "utf8")).toBe("not an exact predecessor member\n");
  expect(await exists(join(first.pin.containerPath, "bundle", "backup.json"))).toBe(true);
  expect((await stateOf(testCase)).pendingRetirement.removal.intentSha256).toBeNull();
  // Restoring the valid plan and tree lets the same unbound state retry exactly.
  await rm(foreign);
  await writeFile(paths.intentPath, genuine);
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "deleted" });
  expect(await exists(first.pin.containerPath)).toBe(false);
});

nativeBudgetIt("settles an unexpected absent predecessor as absent and lets the next backup run", async () => {
  const testCase = await freshCase("in-place-unexpected-absent");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const second = await runManagedBackup(
    testCase.context,
    adapter(testCase.root, {
      verifyBundle: async (input) => {
        const proof = { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
        await writeFile(join(first.pin.containerPath, "foreign.txt"), "added after the pinned proof\n");
        return proof;
      },
    }),
  );
  expect(second.retirement).toMatchObject({ status: "pending", sourcePath: first.pin.containerPath });
  expect(await exists(managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId).intentPath)).toBe(false);
  await rm(first.pin.containerPath, { recursive: true, force: true });
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "absent", current: second.pin });
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: null });
  expect(await exists(second.pin.containerPath)).toBe(true);
  const third = await runManagedBackup(testCase.context, adapter(testCase.root));
  expect(third.pin.pinId).not.toBe(second.pin.pinId);
  expect(await exists(third.pin.containerPath)).toBe(true);
});

nativeBudgetIt("refuses an unplanned member while the predecessor is present, then settles absent once it is gone", async () => {
  const testCase = await freshCase("in-place-foreign-then-absent");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const { current } = await completeUnboundRemovalPending(testCase, first.pin);
  const foreign = join(first.pin.containerPath, "Thumbs.db");
  await writeFile(foreign, "not planned\n");
  const refused = await reconcile(testCase.context, {});
  expect(refused).toMatchObject({ status: "pending", current });
  expect(await readFile(foreign, "utf8")).toBe("not planned\n");
  expect((await stateOf(testCase)).pendingRetirement.removal.intentSha256).toBeNull();
  await rm(first.pin.containerPath, { recursive: true, force: true });
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "absent", current });
  expect(await stateOf(testCase)).toMatchObject({ current, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
});

nativeBudgetIt("preserves a nested empty foreign directory, then retries the exact removal after it is gone", async () => {
  const testCase = await freshCase("in-place-foreign-empty");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const foreign = join(first.pin.bundlePath, "components", "nested", "empty");
  const second = await runManagedBackup(
    testCase.context,
    adapter(testCase.root, {
      createBundle: async (input) => {
        await writeBundle(input);
        await mkdir(foreign, { recursive: true });
      },
    }),
  );
  const intentPath = managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId).intentPath;
  expect(second.retirement).toMatchObject({ status: "pending", sourcePath: first.pin.containerPath });
  expect(second.retirement.status === "pending" ? second.retirement.notice : "").toMatch(/unverified directory/u);
  expect(await stateOf(testCase)).toMatchObject({ current: second.pin, pendingRetirement: { predecessor: { pinId: first.pin.pinId } } });
  expect(await exists(foreign)).toBe(true);
  expect(await exists(join(first.pin.bundlePath, "backup.json"))).toBe(true);
  expect(await exists(intentPath)).toBe(false);
  await rm(join(first.pin.bundlePath, "components", "nested"), { recursive: true });
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "deleted", current: second.pin });
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await journalOf(testCase)).toBeNull();
  expect(await exists(intentPath)).toBe(false);
  expect(await exists(join(testCase.stateDirectory, "custody"))).toBe(false);
  expect(await readdir(testCase.quarantineRoot)).toEqual([]);
});

nativeBudgetIt("refuses captured predecessor bytes that no longer match the verified pin, then retries after restore", async () => {
  const testCase = await freshCase("in-place-capture-digest");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const userPath = join(first.pin.bundlePath, "user.sqlite");
  const original = await readFile(userPath);
  const second = await runManagedBackup(
    testCase.context,
    adapter(testCase.root, {
      createBundle: async (input) => {
        await writeBundle(input);
        await writeFile(userPath, "changed after the verified pin\n");
      },
    }),
  );
  const intentPath = managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId).intentPath;
  expect(second.retirement).toMatchObject({ status: "pending", sourcePath: first.pin.containerPath });
  expect(second.retirement.status === "pending" ? second.retirement.notice : "").toMatch(/captured predecessor content/u);
  expect(await exists(first.pin.containerPath)).toBe(true);
  expect(await exists(intentPath)).toBe(false);
  await writeFile(userPath, original);
  const settled = await reconcile(testCase.context, {});
  expect(settled).toMatchObject({ status: "deleted", current: second.pin });
  expect(await exists(first.pin.containerPath)).toBe(false);
  expect(await exists(intentPath)).toBe(false);
});

async function interruptedRemovalAcknowledgement(
  label: string,
  status: "removed" | "absent",
  attempted = true,
): Promise<{ testCase: Case; first: ManagedBackupPin; second: ManagedBackupPin; intentPath: string }> {
  const testCase = await freshCase(label);
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const second = await partialRemovalPending(testCase, first.pin);
  const paths = managedRemovalIntentPaths(testCase.stateDirectory, first.pin.pinId);
  const intent = await readJson(paths.intentPath);
  const journal = await journalOf(testCase);
  journal.removal = {
    ...journal.removal,
    ...(attempted ? {} : { attemptedAt: null }),
    refusal: null,
    outcomes: intent.members.map((member: { relativePath: string; type: "file" | "directory" }) => ({
      relativePath: member.relativePath, type: member.type, status,
    })),
  };
  journal.updatedAt = new Date().toISOString();
  await writeFile(join(testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  const state = await stateOf(testCase);
  state.pendingRetirement = null;
  await writeFile(join(testCase.stateDirectory, names.state), `${JSON.stringify(state, null, 2)}\n`);
  // The acknowledgement crash follows a completed native attempt or an
  // unconfirmed loss; either way no predecessor payload is left to inspect.
  await rm(first.pin.containerPath, { recursive: true, force: true });
  return { testCase, first: first.pin, second: second.pin, intentPath: paths.intentPath };
}

nativeBudgetIt("acknowledges a completed in-place removal after the pending marker was cleared", async () => {
  const { testCase, first, second, intentPath } = await interruptedRemovalAcknowledgement("ack-removed", "removed");
  const reconciled = await reconcile(testCase.context, {});
  expect(reconciled).toMatchObject({ status: "deleted", current: second });
  expect(await stateOf(testCase)).toMatchObject({ current: second, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  expect(await exists(intentPath)).toBe(false);
  expect(await exists(first.containerPath)).toBe(false);
  expect(await exists(second.containerPath)).toBe(true);
});

nativeBudgetIt("reports an unconfirmed absent in-place removal after the pending marker was cleared", async () => {
  const { testCase, first, second, intentPath } = await interruptedRemovalAcknowledgement("ack-absent", "absent");
  const reconciled = await reconcile(testCase.context, {});
  expect(reconciled).toMatchObject({ status: "absent", current: second });
  expect(await stateOf(testCase)).toMatchObject({ current: second, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  expect(await exists(intentPath)).toBe(false);
  expect(await exists(first.containerPath)).toBe(false);
  expect(await exists(second.containerPath)).toBe(true);
});

nativeBudgetIt("settles a bound removal plan absent when the predecessor vanished before any attempt was recorded", async () => {
  const testCase = await freshCase("in-place-bound-absent");
  const first = await runManagedBackup(testCase.context, adapter(testCase.root));
  const second = await partialRemovalPending(testCase, first.pin);
  const journal = await journalOf(testCase);
  journal.removal = { ...journal.removal, attemptedAt: null, refusal: null, outcomes: [] };
  await writeFile(join(testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  await rm(first.pin.containerPath, { recursive: true, force: true });
  expect(await reconcile(testCase.context, {})).toMatchObject({ status: "absent", current: second.pin });
  expect(await stateOf(testCase)).toMatchObject({ pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
});

nativeBudgetIt("acknowledges an absent settlement that crashed before its journal was removed", async () => {
  const { testCase, first, second, intentPath } = await interruptedRemovalAcknowledgement("ack-absent-unattempted", "absent", false);
  expect((await journalOf(testCase)).removal.attemptedAt).toBeNull();
  const reconciled = await reconcile(testCase.context, {});
  expect(reconciled).toMatchObject({ status: "absent", current: second });
  expect(await stateOf(testCase)).toMatchObject({ current: second, pendingRetirement: null });
  expect(await journalOf(testCase)).toBeNull();
  expect(await exists(intentPath)).toBe(false);
  expect(await exists(first.containerPath)).toBe(false);
});

nativeBudgetIt("refuses a completed in-place removal acknowledgement not bound to the current operation", async () => {
  const { testCase, intentPath } = await interruptedRemovalAcknowledgement("ack-binding", "removed");
  const intent = await readJson(intentPath);
  intent.successorPin.pinId = randomUUID();
  intent.recordSha256 = retirementRecordHash(intent);
  await writeFile(intentPath, `${JSON.stringify(intent, null, 2)}\n`);
  const journal = await journalOf(testCase);
  journal.removal.intentSha256 = await sha256File(intentPath);
  await writeFile(join(testCase.stateDirectory, names.journal), `${JSON.stringify(journal, null, 2)}\n`);
  await expect(reconcile(testCase.context, {})).rejects.toThrow(/does not bind the current operation/u);
  expect(await exists(intentPath)).toBe(true);
  expect(await journalOf(testCase)).not.toBeNull();
});
