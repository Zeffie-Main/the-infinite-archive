// IA70 focused regression for the managed state-directory creation race.
// The filesystem shim below is scoped to this test file: it exclusively creates
// an authored foreign root plus sentinel exactly once, then reports EEXIST just
// as another actor would. All other filesystem calls and the native SQLite path
// remain the real implementation. The registered fixture is authored locally
// and producer-closed; no private store, Trash payload or live app is read.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFailed, vi } from "vitest";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import {
  type ManagedBackupCallbacks,
  type ManagedBackupContext,
  managedBackupFileNames as names,
  managedBackupSelectionFormat,
  runManagedBackup,
} from "./catalog-managed-backup.js";

const budgetBytes = 8 * 1024 ** 2;
const race = vi.hoisted(() => ({
  target: "",
  armed: false,
  hits: 0,
  sentinel: "authored foreign sentinel\n",
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { join: joinPath } = await import("node:path");
  const makeDirectory = actual.mkdir as (path: string, options?: unknown) => Promise<string | undefined>;
  return {
    ...actual,
    async mkdir(path: string, options?: unknown) {
      if (race.armed && typeof path === "string" && path.toLowerCase() === race.target) {
        race.armed = false;
        race.hits += 1;
        await makeDirectory(path);
        await makeDirectory(joinPath(path, "foreign-child"));
        await actual.writeFile(joinPath(path, "sentinel.txt"), race.sentinel, { flag: "wx" });
        const error = new Error(`EEXIST: authored foreign root already exists: ${path}`) as NodeJS.ErrnoException;
        error.code = "EEXIST";
        throw error;
      }
      return await makeDirectory(path, options);
    },
  };
});

let artifactRoot: string | undefined;
let artifactId: string | undefined;
let artifactFailed = false;

beforeEach(() => {
  onTestFailed(() => {
    artifactFailed = true;
  });
});

beforeAll(async () => {
  const path = join(projectRoot, ".local", "managed-artifacts", `managed-backup-owner-race-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path,
    kind: "runtime-proof",
    group: "IA70-managed-backup-owner-race",
    reserveOnly: true,
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "packages/data/scripts/catalog-managed-backup-owner-race.test.ts",
      purpose:
        "Authored owner-creation race refusal for an unowned managed state root, released by the producer after native quarantine proof",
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
  if (!entry) throw new Error("Managed owner-race artifact entry is absent");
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
  // Only the external registry is read after the producer closes. The fixture is
  // never reopened, so the user may purge it immediately after this receipt.
  console.log(
    "managed-backup-owner-race-fixture-receipt",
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

it("refuses an unowned root created after the absence check instead of adopting it", async () => {
  if (!artifactRoot) throw new Error("Managed owner-race artifact root is not initialized");
  const root = join(artifactRoot, `owner-race-${randomUUID()}`);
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

  let callbacksCalled = 0;
  const unreachable = (operation: string): never => {
    callbacksCalled += 1;
    throw new Error(`owner-race ${operation} callback must not be reached`);
  };
  const callbacks: ManagedBackupCallbacks = {
    async createBundle() {
      return unreachable("createBundle");
    },
    async verifyBundle() {
      return unreachable("verifyBundle");
    },
    async beforeRetirementMove() {
      return unreachable("beforeRetirementMove");
    },
    async afterRetirementMove() {
      return unreachable("afterRetirementMove");
    },
  };

  race.target = stateDirectory.toLowerCase();
  race.hits = 0;
  race.armed = true;
  const error = await runManagedBackup(context, callbacks).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  race.armed = false;

  const entries = (await readdir(stateDirectory)).sort();
  const sentinel = await readFile(join(stateDirectory, "sentinel.txt"), "utf8");
  const foreignChild = await lstat(join(stateDirectory, "foreign-child"));
  console.log(
    "managed-backup-owner-race-result",
    JSON.stringify({
      error: error instanceof Error ? { name: error.name, code: (error as NodeJS.ErrnoException).code, message: error.message } : String(error),
      entries,
      callbacksCalled,
      mkdirHits: race.hits,
      foreignChildDirectory: foreignChild.isDirectory(),
    }),
  );

  expect.soft(error).toMatchObject({ code: "unknown-state" });
  expect.soft(callbacksCalled).toBe(0);
  expect.soft(race.hits).toBe(1);
  expect.soft(entries).toEqual(["foreign-child", "sentinel.txt"]);
  expect.soft(sentinel).toBe(race.sentinel);
  expect.soft(foreignChild.isDirectory()).toBe(true);
  for (const name of [names.owner, names.lock, names.state, names.journal])
    expect.soft(await exists(join(stateDirectory, name))).toBe(false);
});
