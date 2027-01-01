// IA70 authored proof for the off-process managed-backup inventory and storage
// transport. The fixture is registered before writes, contains only authored
// files, and is released by its producer. No private store, live application or
// native SAFE payload is read.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  managedBackupOperationFormat,
  managedBackupOwnerFormat,
  managedBackupSelectionFormat,
  managedBackupStateFormat,
} from "./catalog-managed-backup.js";
import {
  readManagedBackupInventory,
  readManagedBackupStorageSummary,
} from "./catalog-managed-backup-inventory-worker.js";

const budgetBytes = 8 * 1024 ** 2;
let artifactRoot: string | undefined;
let artifactId: string | undefined;
let artifactFailed = false;

beforeEach(() => {
  onTestFailed(() => {
    artifactFailed = true;
  });
});

beforeAll(async () => {
  const path = join(projectRoot, ".local", "managed-artifacts", `managed-backup-inventory-worker-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path,
    kind: "runtime-proof",
    group: "IA70-managed-backup-inventory-worker",
    reserveOnly: true,
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "packages/data/scripts/catalog-managed-backup-inventory-worker.test.ts",
      purpose:
        "Authored off-process transport proof for managed-backup inventory and bounded storage summaries, including ownership, abort, timeout, protocol and unchanged-root checks",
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
  const finished = await withBusyRetry(() =>
    finishArtifact(projectRoot, artifactId!, artifactFailed ? "failed" : "passed"),
  );
  const maintenance = await withBusyRetry(async () => {
    const result = await maintainArtifacts(projectRoot, () => {});
    if (result?.error) throw new Error(result.error);
    return result;
  });
  const registry = await withBusyRetry(() => artifactStatus(projectRoot));
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  expect(entry).toBeTruthy();
  if (!entry) throw new Error("Inventory worker artifact entry is absent");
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
  // The registry is the only post-producer evidence source. Never reopen the
  // fixture after release; the user may purge it immediately.
  console.log(
    "managed-backup-inventory-worker-fixture-receipt",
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

interface EmptyCase {
  root: string;
  stateDirectory: string;
  quarantineRoot: string;
  context: ManagedBackupContext;
}

async function freshEmptyContext(label: string): Promise<EmptyCase> {
  if (!artifactRoot) throw new Error("Inventory worker artifact root is not initialized");
  const root = join(artifactRoot, `${label}-${randomUUID()}`);
  const selectionPath = join(root, "selection.json");
  const sourcePath = join(root, "source.snapshot");
  const configPath = join(root, "config.json");
  const stateDirectory = join(root, "state");
  const destinationDirectory = join(root, "destination");
  const quarantineRoot = join(root, "quarantine");
  await mkdir(root);
  await mkdir(destinationDirectory);
  await writeFile(selectionPath, `${JSON.stringify({ format: managedBackupSelectionFormat, revision: 1 })}\n`);
  await writeFile(sourcePath, "authored source snapshot\n");
  await writeFile(configPath, "authored configuration v1\n");
  const context: ManagedBackupContext = {
    enrollment: "managed-selection",
    selection: {
      format: managedBackupSelectionFormat,
      path: selectionPath,
      sha256: await sha256File(selectionPath),
    },
    stateDirectory,
    destinationDirectory,
    quarantineRoot,
    protectedFiles: [
      { path: sourcePath, sha256: await sha256File(sourcePath), role: "source" },
      { path: configPath, sha256: await sha256File(configPath), role: "config" },
    ],
  };
  return { root, stateDirectory, quarantineRoot, context };
}

async function identityOf(path: string): Promise<ManagedFileIdentity> {
  const info = await lstat(path, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface AuthoredContainer {
  path: string;
  bundlePath: string;
  identity: ManagedFileIdentity;
  pin: ManagedBackupPin;
}

async function createAuthoredContainer(
  testCase: EmptyCase,
  label: string,
): Promise<AuthoredContainer> {
  const destinationDirectory = testCase.context.destinationDirectory;
  const containerPath = join(destinationDirectory, `managed-backup-${randomUUID()}`);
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
      selectionPath: testCase.context.selection.path,
      selectionSha256: testCase.context.selection.sha256,
      containerPath,
      containerIdentity,
      bundlePath,
      owned: true,
      createdAt: "2026-10-21T09:00:00.000Z",
    })}\n`,
  );
  await writeFile(
    join(bundlePath, "backup.json"),
    `${JSON.stringify({ format: "authored-managed-bundle", label })}\n`,
  );
  await writeFile(join(bundlePath, "user.sqlite"), `SQLite format 3\0${label}\n`);
  return {
    path: containerPath,
    bundlePath,
    identity: containerIdentity,
    pin: {
      pinId: operationId,
      selectionPath: testCase.context.selection.path,
      selectionSha256: testCase.context.selection.sha256,
      destinationDirectory,
      destinationIdentity: await identityOf(destinationDirectory),
      containerPath,
      bundlePath,
      containerIdentity,
      bundleSha256: sha256Text(`bundle-${label}`),
      manifestSha256: sha256Text(`manifest-${label}`),
      verificationId: `verification-${operationId}`,
      verifiedAt: "2026-10-21T10:00:00.000Z",
    },
  };
}

async function writeEnrolledState(testCase: EmptyCase, current: ManagedBackupPin): Promise<void> {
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
      selectionPath: testCase.context.selection.path,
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
      current,
      pendingRetirement: null,
    })}\n`,
  );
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

async function fingerprint(root: string): Promise<string> {
  const rootInfo = await lstat(root, { bigint: true });
  const lines = [
    `root\0${rootInfo.dev}\0${rootInfo.ino}\0${rootInfo.birthtimeNs}\0${rootInfo.size}\0${rootInfo.mtimeNs}`,
  ];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const relative = path.slice(root.length + 1).replaceAll("\\", "/");
    const info = await lstat(path, { bigint: true });
    const kind = info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
    lines.push(
      `${relative}\0${kind}\0${info.dev}\0${info.ino}\0${info.birthtimeNs}\0${info.size}\0${info.mtimeNs}`,
    );
  }
  lines.sort();
  return lines.join("\n");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function assertClosed(pid: number): Promise<void> {
  expect(isAlive(pid), `owned worker PID ${pid} is still alive`).toBe(false);
}

function ownedPid(pid: number | undefined): number {
  expect(pid).toBeGreaterThan(0);
  if (pid === undefined) throw new Error("Worker did not report its owned child PID");
  return pid;
}

it(
  "reads a real authored empty inventory through the owned child without changing the parent root",
  async () => {
    const testCase = await freshEmptyContext("empty");
    const before = await fingerprint(testCase.root);
    let pid: number | undefined;
    const inventory = await readManagedBackupInventory(testCase.context, {
      timeoutMs: 30_000,
      onChildStarted: (value) => {
        pid = value;
      },
    });
    expect(inventory).toEqual({
      enrolled: false,
      current: null,
      pendingRetirement: null,
      journal: null,
      candidates: [],
    });
    const owned = ownedPid(pid);
    await assertClosed(owned);
    expect(await fingerprint(testCase.root)).toBe(before);
    await expect(lstat(testCase.stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(testCase.quarantineRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
  30_000,
);

it(
  "rejects an invalid context returned by Core in the child",
  async () => {
    let pid: number | undefined;
    await expect(
      readManagedBackupInventory({} as ManagedBackupContext, {
        timeoutMs: 30_000,
        onChildStarted: (value) => {
          pid = value;
        },
      }),
    ).rejects.toMatchObject({ name: "ManagedInventoryWorkerError", code: "invalid-context" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

it(
  "rejects a pre-aborted request without spawning a child",
  async () => {
    const testCase = await freshEmptyContext("preabort");
    const controller = new AbortController();
    controller.abort();
    let started = 0;
    await expect(
      readManagedBackupInventory(testCase.context, {
        signal: controller.signal,
        onChildStarted: () => {
          started += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBe(0);
  },
  30_000,
);

it(
  "rejects cancellation during context serialization without spawning a child",
  async () => {
    const testCase = await freshEmptyContext("serialization-abort");
    const controller = new AbortController();
    let started = 0;
    const context = {
      toJSON() {
        controller.abort();
        return testCase.context;
      },
    } as unknown as ManagedBackupContext;
    await expect(
      readManagedBackupInventory(context, {
        signal: controller.signal,
        onChildStarted: () => {
          started += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBe(0);
  },
  30_000,
);

it(
  "kills only the owned child after an in-flight abort and rejects after close",
  async () => {
    const testCase = await freshEmptyContext("abort-after-spawn");
    const controller = new AbortController();
    let pid: number | undefined;
    const pending = readManagedBackupInventory(testCase.context, {
      timeoutMs: 30_000,
      signal: controller.signal,
      onChildStarted: (value) => {
        pid = value;
        controller.abort();
      },
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

it(
  "times out after 1 ms, kills the owned child and waits for close before rejecting",
  async () => {
    const testCase = await freshEmptyContext("timeout");
    let pid: number | undefined;
    await expect(
      readManagedBackupInventory(testCase.context, {
        timeoutMs: 1,
        onChildStarted: (value) => {
          pid = value;
        },
      }),
    ).rejects.toMatchObject({ name: "ManagedInventoryWorkerTimeoutError" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

it(
  "reads a genuine enrolled pin in its historical destination with authored count parity and no paths",
  async () => {
    const testCase = await freshEmptyContext("storage-enrolled");
    const current = await createAuthoredContainer(testCase, "current");
    await writeEnrolledState(testCase, current.pin);
    const nextDestination = join(testCase.root, "next-destination");
    await mkdir(nextDestination);
    const before = await fingerprint(testCase.root);
    let pid: number | undefined;
    const result = await readManagedBackupStorageSummary(
      { ...testCase.context, destinationDirectory: nextDestination },
      {
        timeoutMs: 30_000,
        onChildStarted: (value) => {
          pid = value;
        },
      },
    );
    const owned = ownedPid(pid);
    await assertClosed(owned);
    expect(await fingerprint(testCase.root)).toBe(before);
    expect(result).toMatchObject({
      scope: "managed-recovery-only",
      enrolled: true,
      currentPinId: current.pin.pinId,
      retirementPending: false,
      interrupted: false,
      currentVerifiedAt: current.pin.verifiedAt,
    });
    expect(result.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    expect(result.snapshotKey).toMatch(/^[a-f0-9]{64}$/u);
    expectCategory(result.categories.currentRecovery, await treeExpectation(current.path), 1);
    expectCategory(result.categories.managedMetadata, await treeExpectation(testCase.stateDirectory), 0);
    expect(result.categories.pendingRetirement).toEqual({
      containers: 0,
      files: 0,
      directories: 0,
      bytes: 0,
    });
    expect(result.categories.interruptedCandidates).toEqual({
      containers: 0,
      files: 0,
      directories: 0,
      bytes: 0,
    });
    expect(Object.keys(result).sort()).toEqual([
      "categories",
      "currentPinId",
      "currentVerifiedAt",
      "enrolled",
      "interrupted",
      "observedAt",
      "retirementPending",
      "scope",
      "snapshotKey",
    ]);
    expect(Object.keys(result.categories.currentRecovery).sort()).toEqual([
      "bytes",
      "containers",
      "directories",
      "files",
    ]);
    expect(JSON.stringify(result)).not.toContain(testCase.root);
    expect(JSON.stringify(result)).not.toContain(current.path);
  },
  30_000,
);

it(
  "reports an unenrolled storage summary as zero without creating state or quarantine",
  async () => {
    const testCase = await freshEmptyContext("storage-unenrolled");
    const before = await fingerprint(testCase.root);
    let pid: number | undefined;
    const result = await readManagedBackupStorageSummary(testCase.context, {
      timeoutMs: 30_000,
      onChildStarted: (value) => {
        pid = value;
      },
    });
    const owned = ownedPid(pid);
    await assertClosed(owned);
    expect(result).toMatchObject({
      scope: "managed-recovery-only",
      enrolled: false,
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
    expect(result.snapshotKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(await fingerprint(testCase.root)).toBe(before);
    await expect(lstat(testCase.stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(testCase.quarantineRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
  30_000,
);

it(
  "propagates a native pin ownership refusal from the child and closes it",
  async () => {
    const testCase = await freshEmptyContext("storage-ownership");
    const current = await createAuthoredContainer(testCase, "current");
    await writeEnrolledState(testCase, {
      ...current.pin,
      containerIdentity: { ...current.identity, ino: "999999999999" },
    });
    let pid: number | undefined;
    await expect(
      readManagedBackupStorageSummary(testCase.context, {
        timeoutMs: 30_000,
        onChildStarted: (value) => {
          pid = value;
        },
      }),
    ).rejects.toMatchObject({ name: "ManagedInventoryWorkerError", code: "ownership-uncertain" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

it(
  "rejects an invalid storage context inside the child and closes it",
  async () => {
    let pid: number | undefined;
    await expect(
      readManagedBackupStorageSummary({} as ManagedBackupContext, {
        timeoutMs: 30_000,
        onChildStarted: (value) => {
          pid = value;
        },
      }),
    ).rejects.toMatchObject({ name: "ManagedInventoryWorkerError", code: "invalid-context" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

it(
  "rejects a pre-aborted storage summary without spawning a child",
  async () => {
    const testCase = await freshEmptyContext("storage-preabort");
    const controller = new AbortController();
    controller.abort();
    let started = 0;
    await expect(
      readManagedBackupStorageSummary(testCase.context, {
        signal: controller.signal,
        onChildStarted: () => {
          started += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBe(0);
  },
  30_000,
);

it(
  "kills only the owned storage child after an in-flight abort and rejects after close",
  async () => {
    const testCase = await freshEmptyContext("storage-abort-after-spawn");
    const controller = new AbortController();
    let pid: number | undefined;
    const pending = readManagedBackupStorageSummary(testCase.context, {
      timeoutMs: 30_000,
      signal: controller.signal,
      onChildStarted: (value) => {
        pid = value;
        controller.abort();
      },
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

it(
  "times out a storage child after 1 ms and rejects only after close",
  async () => {
    const testCase = await freshEmptyContext("storage-timeout");
    let pid: number | undefined;
    await expect(
      readManagedBackupStorageSummary(testCase.context, {
        timeoutMs: 1,
        onChildStarted: (value) => {
          pid = value;
        },
      }),
    ).rejects.toMatchObject({ name: "ManagedInventoryWorkerTimeoutError" });
    const owned = ownedPid(pid);
    await assertClosed(owned);
  },
  30_000,
);

function runStorageChildProtocol(input: string): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  const script = fileURLToPath(
    new URL("./catalog-managed-backup-inventory-worker.ts", import.meta.url),
  );
  const child = spawn(process.execPath, ["--import", "tsx", script, "--managed-storage-child"], {
    cwd: projectRoot,
    env: { ...process.env, SQLITE_USE_URI: "1" },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin?.end(input);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

it(
  "keeps the bounded malformed-input protocol envelope inside the existing child seam",
  async () => {
    const result = await runStorageChildProtocol("{not-json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid-input", message: expect.stringContaining("not JSON") },
    });
    expect(result.stderr.length).toBeLessThan(64 * 1024);
  },
  30_000,
);
