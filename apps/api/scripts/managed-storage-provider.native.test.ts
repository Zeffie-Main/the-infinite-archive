// IA70 authored native transport proof for the trusted managed-storage
// provider. Every byte belongs to one registered fixture root below
// .local/managed-artifacts; no private store, live application, normal port or
// Desktop Trash payload is opened. The provider and its owned worker child are
// real: the summary is produced inside that child, and the malformed selection
// hash is refused by Core inside the same child transport.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFailed } from "vitest";
import { managedBackupStorageResultSchema } from "@mtg-tool/shared";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import type { ManagedBackupContext } from "../../../packages/data/scripts/catalog-managed-backup.js";
import {
  createManagedStorageObservationProvider,
  type SelectedBackupDirectorySetter,
} from "./managed-storage-provider.js";

const budgetBytes = 8 * 1024 ** 2;
const selectionFormat = "mtg-tool-application-selection-v1";
let artifactRoot: string | undefined;
let artifactId: string | undefined;
let artifactFailed = false;

beforeEach(() => {
  onTestFailed(() => {
    artifactFailed = true;
  });
});

beforeAll(async () => {
  const path = join(projectRoot, ".local", "managed-artifacts", `managed-storage-provider-native-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path,
    kind: "runtime-proof",
    group: "IA70-managed-storage-provider-native",
    reserveOnly: true,
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "apps/api/scripts/managed-storage-provider.native.test.ts",
      purpose:
        "Tiny authored transport composition proof: trusted managed-storage provider, real owned native child summary, real child selection-hash refusal",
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
  if (!entry) throw new Error("Managed storage provider artifact entry is absent");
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
  // The registry is the only post-producer evidence source. The moved fixture
  // is never reopened; the user may purge it immediately.
  console.log(
    "ia70-managed-storage-provider-native-receipt",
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

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function fingerprint(root: string): Promise<string> {
  const rootInfo = await lstat(root, { bigint: true });
  const lines = [
    `root\0${rootInfo.dev}\0${rootInfo.ino}\0${rootInfo.birthtimeNs}\0${rootInfo.size}\0${rootInfo.mtimeNs}`,
  ];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const info = await lstat(path, { bigint: true });
    const relative = path.slice(root.length + 1).replaceAll("\\", "/");
    lines.push(
      `${relative}\0${info.isDirectory() ? "directory" : "file"}\0${info.dev}\0${info.ino}\0${info.birthtimeNs}\0${info.size}\0${info.mtimeNs}`,
    );
  }
  lines.sort();
  return lines.join("\n");
}

function zeroCategory() {
  return { containers: 0, files: 0, directories: 0, bytes: 0 };
}

function selectedSetter(getter: () => Promise<Omit<ManagedBackupContext, "quarantineRoot">>) {
  const setter = (async () => undefined) as SelectedBackupDirectorySetter;
  setter.getManagedBackupContext = getter;
  return setter;
}

it(
  "returns a strict unenrolled summary through the real child and surfaces its selection-hash refusal",
  async () => {
    if (!artifactRoot) throw new Error("Managed storage provider artifact root is not initialized");
    const root = join(artifactRoot, `tiny-${randomUUID()}`);
    const selectionPath = join(root, "selection.json");
    const configPath = join(root, "config.json");
    const stateDirectory = join(root, "state");
    const destinationDirectory = join(root, "destination");
    const quarantineRoot = join(root, "quarantine");
    await mkdir(root);
    await mkdir(destinationDirectory);
    await writeFile(
      selectionPath,
      `${JSON.stringify({ format: selectionFormat, revision: 1 })}\n`,
      { flag: "wx" },
    );
    await writeFile(configPath, "authored configuration v1\n", { flag: "wx" });
    const descriptor: Omit<ManagedBackupContext, "quarantineRoot"> = {
      enrollment: "managed-selection",
      selection: { format: selectionFormat, path: selectionPath, sha256: await sha256File(selectionPath) },
      stateDirectory,
      destinationDirectory,
      protectedFiles: [{ path: configPath, sha256: await sha256File(configPath), role: "config" }],
    };

    let reads = 0;
    const provider = await createManagedStorageObservationProvider(
      selectedSetter(async () => {
        reads += 1;
        return descriptor;
      }),
      { getQuarantineRoot: () => quarantineRoot },
    );
    expect(provider).toBeTypeOf("function");
    if (!provider) throw new Error("Trusted managed storage provider was not created");

    const before = await fingerprint(root);
    const result = await provider(new AbortController().signal);
    const summary = managedBackupStorageResultSchema.parse(result);
    expect(summary).toEqual({
      scope: "managed-recovery-only",
      enrolled: false,
      observedAt: summary.observedAt,
      snapshotKey: summary.snapshotKey,
      currentPinId: null,
      retirementPending: false,
      interrupted: false,
      currentVerifiedAt: null,
      categories: {
        currentRecovery: zeroCategory(),
        pendingRetirement: zeroCategory(),
        interruptedCandidates: zeroCategory(),
        managedMetadata: zeroCategory(),
      },
    });
    expect(summary.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    expect(summary.snapshotKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(summary)).not.toContain(root);
    expect(reads).toBe(1);

    const malformed = {
      ...descriptor,
      selection: { ...descriptor.selection, sha256: "0".repeat(64) },
    };
    const malformedProvider = await createManagedStorageObservationProvider(
      selectedSetter(async () => malformed),
      { getQuarantineRoot: () => quarantineRoot },
    );
    if (!malformedProvider) throw new Error("Malformed-context provider was not created");
    const failure = await malformedProvider(new AbortController().signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ name: "ManagedInventoryWorkerError", code: "selection-changed" });
    expect((failure as Error).message).toContain("Application selection changed externally");

    expect(await fingerprint(root)).toBe(before);
    await expect(lstat(stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(quarantineRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
  60_000,
);
