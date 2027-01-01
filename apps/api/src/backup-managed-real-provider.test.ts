// IA70 real-provider route proof: the trusted enrollment owner and the
// maintenance routes exercised together over real loopback sockets. Everything
// here is an authored fixture; no Desktop, private store or user backup is read.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { CatalogMaintenanceStore, ManagedBackupRunContext } from "@mtg-tool/data";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  bundleProof,
  type ManagedBackupContext,
  runManagedBackup,
} from "../../../packages/data/scripts/catalog-managed-backup.js";
import {
  createManagedBackupEnrollmentService,
  type SelectedBackupDirectorySetter,
} from "../scripts/managed-storage-provider.js";
import { buildApp } from "./app.js";

const { artifactStatus, beginArtifact, finishArtifact, maintainArtifacts, projectRoot } = await import(
  "../../../scripts/artifacts.mjs"
);
const fixtureParent = join(projectRoot, ".local", "managed-artifacts");
const selectionFormat = "mtg-tool-application-selection-v1" as const;
const budgetBytes = 8 * 1024 * 1024;

async function assertFixtureQuarantined(id: string, source: string) {
  // Quarantine into the Desktop Trash needs Windows delete access; elsewhere the fixture is retained.
  if (process.platform !== "win32") return;
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((candidate) => candidate.id === id);
  assert.equal(entry?.state, "quarantined", "Fixture registry entry must be quarantined");
  assert.equal(entry?.destination, entry?.disposition?.currentPath);
  assert(entry?.batch, "Fixture registry entry must have a batch");
  await assert.rejects(lstat(source), { code: "ENOENT" });
  assert.equal((await lstat(entry.destination)).isDirectory(), true);
  const manifest = JSON.parse(await readFile(join(entry.batch, "manifest.json"), "utf8"));
  const receipt = manifest.entries.find((candidate: { id?: string }) => candidate.id === id);
  assert.equal(receipt?.id, id);
  assert.equal(receipt?.seal, entry.seal);
  assert.equal(receipt?.destination, entry.destination);
  assert.equal(receipt?.decision, "SAFE TO DELETE");
  assert.equal(receipt?.state, "quarantined");
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

interface BackupCall {
  destination: string;
  review: unknown;
  managedContext: ManagedBackupRunContext | undefined;
}

let root: string;
let artifact: Awaited<ReturnType<typeof beginArtifact>> | undefined;
const finishedFixtures: Array<{ id: string; root: string }> = [];
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let writeToken: string;
let selectionPath: string;
let selectionSha256: string;
let configPath: string;
let stateDirectory: string;
let destinationA: string;
let destinationB: string;
let trashRoot: string;
let safeTrash: string;
let recordPath: string;
let setter: SelectedBackupDirectorySetter;
let foreignFile: string;
let foreignSha256: string;
let backupCalls: BackupCall[];

beforeEach(async () => {
  await mkdir(fixtureParent, { recursive: true });
  artifact = await beginArtifact({
    root: projectRoot,
    path: join(fixtureParent, `backup-managed-real-provider-${randomUUID()}`),
    kind: "verification",
    group: "IA70-backup-managed-real-provider",
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "apps/api/src/backup-managed-real-provider.test.ts",
      purpose: "Authored real enrollment owner and managed backup over real loopback sockets",
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    },
  });
  root = artifact.path;
  selectionPath = join(root, "application-selection.json");
  configPath = join(root, "checkpoint.json");
  stateDirectory = join(root, ".application-selection.json.managed-backups");
  destinationA = join(root, "configured");
  destinationB = join(root, "alternate");
  trashRoot = join(root, "Project Trash");
  safeTrash = join(trashRoot, "SAFE TO DELETE");
  recordPath = join(root, `.${basename(selectionPath)}.managed-backup-enrollment.json`);
  await mkdir(destinationA);
  await mkdir(stateDirectory);
  await writeFile(selectionPath, `${JSON.stringify({ format: selectionFormat, revision: 1 })}\n`, {
    flag: "wx",
  });
  await writeFile(configPath, "authored protected configuration\n", { flag: "wx" });
  await writeFile(join(stateDirectory, "state.json"), `${JSON.stringify({ current: "old-recovery" })}\n`, {
    flag: "wx",
  });
  foreignFile = join(destinationA, "user-notes.txt");
  await writeFile(foreignFile, "foreign file\n", { flag: "wx" });
  foreignSha256 = await sha256File(foreignFile);
  selectionSha256 = await sha256File(selectionPath);
  const configSha256 = await sha256File(configPath);

  // The setter is the same persisted-selection owner the enrollment service
  // binds at creation. Calling it changes only what the descriptor reports.
  let destination = destinationA;
  setter = (async (directory: string) => {
    destination = directory;
  }) as SelectedBackupDirectorySetter;
  setter.getManagedBackupContext = async (): Promise<Omit<ManagedBackupContext, "quarantineRoot">> => ({
    enrollment: "managed-selection",
    selection: { format: selectionFormat, path: selectionPath, sha256: selectionSha256 },
    stateDirectory,
    destinationDirectory: destination,
    protectedFiles: [{ path: configPath, sha256: configSha256, role: "config" }],
  });

  backupCalls = [];
  const store: CatalogMaintenanceStore = {
    status: async () => ({ availability: "healthy", active: null }),
    refresh: async () => {
      throw new Error("Not part of this test");
    },
    backup: async (destination, review, options) => {
      backupCalls.push({ destination, review, managedContext: options?.managedContext });
      return {
        backupPath: destination,
        databaseSha256: "c".repeat(64),
        bundleFormat: "mtg-tool-catalog-composition-backup-v1",
        bundleId: "d".repeat(64),
      };
    },
  };
  const enrollment = createManagedBackupEnrollmentService(setter, {
    resolveQuarantineRoot: () => trashRoot,
    now: () => new Date("2026-10-22T12:00:00.000Z"),
  });
  if (!enrollment) throw new Error("Trusted enrollment service was not created");
  app = await buildApp({
    catalogReadStore: {
      acquire: async () => {
        throw new Error("Maintenance routes must not borrow a request lease");
      },
    },
    catalogMaintenanceStore: store,
    backupDirectory: destinationA,
    setBackupDirectory: setter,
    managedBackupEnrollment: enrollment,
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
  });
});
afterEach(async (context) => {
  try {
    await app?.close();
  } finally {
    if (artifact) {
      const passed = context.task.result?.state === "pass";
      await finishArtifact(projectRoot, artifact.id, passed ? "passed" : "failed");
      finishedFixtures.push({ id: artifact.id, root });
    }
  }
});
afterAll(async () => {
  if (!finishedFixtures.length) return;
  const maintenance = await maintainArtifacts(projectRoot, () => {});
  assert.equal(maintenance.error, undefined);
  for (const { id, root: fixtureRoot } of finishedFixtures) {
    const target = resolve(fixtureRoot);
    assert(
      target.startsWith(resolve(fixtureParent) + sep) && basename(target).startsWith("backup-managed-real-provider-"),
    );
    await assertFixtureQuarantined(id, target);
  }
}, 180_000);

function writeHeaders(): Record<string, string> {
  return { origin: base, "x-mtg-tool-write-token": writeToken };
}

async function getJson(path: string) {
  const response = await fetch(`${base}${path}`);
  return { response, body: await response.json() };
}

function postJson(path: string, payload: unknown) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...writeHeaders(), "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function rootEntryNames(): Promise<string[]> {
  return (await readdir(root)).sort();
}

async function terminalBackup() {
  for (let attempt = 0; attempt < 1_500; attempt += 1) {
    const { body } = await getJson("/api/system/backup/status");
    if (body.backup.state !== "running") return body;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("Authored backup did not settle");
}

it("drives the real enrollment owner and managed backup over real loopback sockets", async () => {
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  const health = await (await fetch(`${base}/api/health`)).json();
  writeToken = health.writeToken;
  const initialEntries = await rootEntryNames();

  // (1) Reading status is inert: no Trash, no record, no new entry.
  const initial = await getJson("/api/system/backup/managed/status");
  expect(initial.response.status).toBe(200);
  expect(initial.response.headers.get("cache-control")).toBe("no-store");
  expect(initial.body).toMatchObject({
    supported: true,
    enrolled: false,
    destinationDirectory: destinationA,
    quarantineRoot: safeTrash,
  });
  await assert.rejects(lstat(trashRoot), { code: "ENOENT" });
  await assert.rejects(lstat(recordPath), { code: "ENOENT" });
  expect(await rootEntryNames()).toEqual(initialEntries);
  expect(await sha256File(foreignFile)).toBe(foreignSha256);

  // (2) Explicit enrollment creates the Trash root, its SAFE TO DELETE folder and the record.
  const enrollResponse = await postJson("/api/system/backup/managed/enroll", { confirm: true });
  expect(enrollResponse.status).toBe(200);
  expect(await enrollResponse.json()).toMatchObject({
    supported: true,
    enrolled: true,
    destinationDirectory: destinationA,
    quarantineRoot: safeTrash,
    enrolledAt: "2026-10-22T12:00:00.000Z",
  });
  expect((await lstat(trashRoot)).isDirectory()).toBe(true);
  expect((await lstat(recordPath)).isFile()).toBe(true);
  const recordBytes = await readFile(recordPath);
  expect(JSON.parse(recordBytes.toString("utf8"))).toMatchObject({
    selectionPath,
    destinationDirectory: destinationA,
    quarantineRoot: safeTrash,
  });
  const healthy = await getJson("/api/system/backup/managed/status");
  expect(healthy.body).toEqual({
    supported: true,
    enrolled: true,
    destinationDirectory: destinationA,
    quarantineRoot: safeTrash,
    enrolledAt: "2026-10-22T12:00:00.000Z",
    backupLocation: "unknown",
    automaticRetirement: false,
  });
  await writeFile(recordPath, "corrupt");
  const corrupt = await getJson("/api/system/backup/managed/status");
  expect(corrupt.body).toMatchObject({ supported: true, enrolled: false });
  expect(corrupt.body.reason).toContain("unreadable");
  await writeFile(recordPath, recordBytes);
  const afterEnroll = await rootEntryNames();
  expect(afterEnroll.filter((name) => !initialEntries.includes(name)).sort()).toEqual(
    [basename(recordPath), basename(trashRoot)].sort(),
  );
  expect(afterEnroll).toHaveLength(initialEntries.length + 2);
  expect(await sha256File(foreignFile)).toBe(foreignSha256);

  // (3) An unreviewed backup start resolves the enrolled context and passes it
  // to the store exactly once, bound to the persisted folder and Trash root.
  const started = await postJson("/api/system/backup", {});
  expect(started.status).toBe(202);
  const completed = await terminalBackup();
  expect(completed.backup.state).toBe("succeeded");
  expect(completed.backup.managed).toBe(true);
  expect(backupCalls).toHaveLength(1);
  const managed = backupCalls[0]!.managedContext;
  expect(managed?.destinationDirectory).toBe(destinationA);
  expect(managed?.quarantineRoot).toBe(safeTrash);
  expect(managed?.selection.path).toBe(selectionPath);
  expect(managed?.selection.sha256).toBe(selectionSha256);
  expect(dirname(backupCalls[0]!.destination)).toBe(destinationA);
  expect(backupCalls[0]!.review).toBeUndefined();
  expect(await sha256File(foreignFile)).toBe(foreignSha256);

  // (4) The persisted folder changes through the setter. Replacement is still
  // on for A until it is explicitly released; the old record and Trash stay
  // byte-for-byte untouched, and a start must fall back to the ordinary
  // one-time path with no managed context.
  await setter(destinationB);
  const changed = await getJson("/api/system/backup/managed/status");
  expect(changed.response.status).toBe(200);
  expect(changed.body).toMatchObject({
    supported: true,
    enrolled: true,
    destinationDirectory: destinationA,
    quarantineRoot: safeTrash,
  });
  expect(changed.body.reason).toContain(`Replacement is on for ${destinationA}. Stop managing it first`);
  expect((await lstat(trashRoot)).isDirectory()).toBe(true);
  expect(await readFile(recordPath)).toEqual(recordBytes);
  expect(await sha256File(foreignFile)).toBe(foreignSha256);

  const oneTimeStarted = await postJson("/api/system/backup", {});
  expect(oneTimeStarted.status).toBe(202);
  const oneTime = await terminalBackup();
  expect(oneTime.backup.state).toBe("succeeded");
  expect(oneTime.backup.managed).toBeUndefined();
  expect(backupCalls).toHaveLength(2);
  expect(backupCalls[1]!.managedContext).toBeUndefined();
  expect(backupCalls[1]!.review).toBeUndefined();
  expect((await lstat(trashRoot)).isDirectory()).toBe(true);
  expect(await readFile(recordPath)).toEqual(recordBytes);
  expect(await sha256File(foreignFile)).toBe(foreignSha256);

  // (5) The foreign file was checked before every step above; it is still in
  // the old folder and unchanged at the end.

  // (6) Unenrolling removes only the record: Trash, old folder and foreign
  // file stay exactly where they are.
  const unenrollResponse = await postJson("/api/system/backup/managed/unenroll", { confirm: true });
  expect(unenrollResponse.status).toBe(200);
  expect(await unenrollResponse.json()).toMatchObject({
    supported: true,
    enrolled: false,
    destinationDirectory: destinationB,
  });
  await assert.rejects(lstat(recordPath), { code: "ENOENT" });
  expect((await lstat(trashRoot)).isDirectory()).toBe(true);
  expect((await lstat(destinationA)).isDirectory()).toBe(true);
  expect(await sha256File(foreignFile)).toBe(foreignSha256);
  const finalEntries = await rootEntryNames();
  expect(finalEntries.filter((name) => !initialEntries.includes(name)).sort()).toEqual([basename(trashRoot)]);
  expect(finalEntries).toHaveLength(initialEntries.length + 1);
  const finalStatus = await getJson("/api/system/backup/managed/status");
  expect(finalStatus.body).toMatchObject({
    supported: true,
    enrolled: false,
    destinationDirectory: destinationB,
  });
});

// #1931: the real selection owner, enrollment service and replacement coordinator
// together; only the bundle content is authored.
it("replaces the previous backup during overlapping status reads and refuses when the folder cannot be checked", async () => {
  await app.close();
  const { createApplicationSelectionBackupDirectorySetter } = await import(
    "../../../scripts/application-selection.mjs" as string
  );
  const configSha256 = await sha256File(configPath);
  await writeFile(
    selectionPath,
    JSON.stringify({
      format: selectionFormat,
      checkpoint: { path: configPath, sha256: configSha256 },
      backupDirectory: destinationA,
      mediaDirectory: join(root, "media"),
    }),
  );
  await rm(stateDirectory, { recursive: true });
  const selected: SelectedBackupDirectorySetter = await createApplicationSelectionBackupDirectorySetter({
    repoRoot: root,
    environment: { MTG_TOOL_APPLICATION_SELECTION: selectionPath },
    checkpoint: configPath,
    checkpointSha256: configSha256,
    initialBackupDirectory: destinationA,
  });
  const writeBundle = async (bundlePath: string) => {
    await mkdir(join(bundlePath, "components"), { recursive: true });
    await writeFile(join(bundlePath, "backup.json"), JSON.stringify({ id: randomUUID() }));
    await writeFile(join(bundlePath, "user.sqlite"), "authored\n");
  };
  const enrollment = createManagedBackupEnrollmentService(selected, { resolveQuarantineRoot: () => trashRoot });
  app = await buildApp({
    catalogReadStore: {
      acquire: async () => {
        throw new Error("Maintenance routes must not borrow a request lease");
      },
    },
    catalogMaintenanceStore: {
      status: async () => ({ availability: "healthy", active: null }),
      refresh: async () => {
        throw new Error("Not part of this test");
      },
      backup: async (destination, _review, options) => {
        let backupPath = destination;
        if (options?.managedContext) {
          const result = await runManagedBackup(options.managedContext, {
            createBundle: ({ bundlePath }) => writeBundle(bundlePath),
            verifyBundle: async ({ bundlePath }) => ({
              verificationId: randomUUID(),
              ...(await bundleProof(bundlePath)),
            }),
          });
          backupPath = result.pin.bundlePath;
        } else await writeBundle(destination);
        return {
          backupPath,
          databaseSha256: "c".repeat(64),
          bundleFormat: "mtg-tool-catalog-composition-backup-v1",
          bundleId: "d".repeat(64),
        };
      },
    },
    backupDirectory: destinationA,
    setBackupDirectory: selected,
    managedBackupEnrollment: enrollment,
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  writeToken = (await (await fetch(`${base}/api/health`)).json()).writeToken;
  const copies = async () => (await readdir(destinationA)).filter((name) => name !== basename(foreignFile)).sort();
  const statuses = () => Array.from({ length: 10 }, () => getJson("/api/system/backup/managed/status"));

  expect((await postJson("/api/system/backup", {})).status).toBe(202);
  expect((await terminalBackup()).backup).toMatchObject({ state: "succeeded", managed: true });
  const firstCopies = await copies();
  expect(firstCopies).toHaveLength(1);

  const reads = statuses();
  const started = await postJson("/api/system/backup", {});
  expect(started.status).toBe(202);
  const answers = (await Promise.all(reads)).map(({ body }) => body);
  expect(answers[0]).toMatchObject({ enrolled: false, destinationDirectory: destinationA, automaticRetirement: true });
  expect(answers[0].reason).toBeUndefined();
  for (const answer of answers) expect(answer).toEqual(answers[0]);
  expect((await terminalBackup()).backup).toMatchObject({ state: "succeeded", managed: true });
  const kept = await copies();
  expect(kept).toHaveLength(1);
  expect(kept).not.toEqual(firstCopies);

  // A changed pinned file makes the folder state unreadable while the folder itself is fine.
  await writeFile(configPath, "changed outside the app\n");
  const entries = await rootEntryNames();
  const refused = await postJson("/api/system/backup", {});
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toBe(
    "The backup folder could not be checked, so no new backup was made and the old backup was kept.",
  );
  expect(await copies()).toEqual(kept);
  expect(await rootEntryNames()).toEqual(entries);
});
