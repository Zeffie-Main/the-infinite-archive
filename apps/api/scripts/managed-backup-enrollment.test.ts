// IA70/D1/D2 authored proof for the trusted enrollment owner and destination
// volume resolver. Every byte is a small authored fixture under
// .local/managed-artifacts; no Desktop, existing backup or private store is read.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFailed } from "vitest";
import {
  type ManagedBackupCallbacks,
  type ManagedBackupContext,
  readInventory,
  runManagedBackup,
} from "../../../packages/data/scripts/catalog-managed-backup.js";
import { readManagedBackupStorageSummary } from "../../../packages/data/scripts/catalog-managed-backup-inventory-worker.js";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import {
  createManagedBackupEnrollmentService,
  resolveManagedQuarantineRoot,
  type SelectedBackupDirectorySetter,
} from "./managed-storage-provider.js";

const budgetBytes = 8 * 1024 ** 2;
const selectionFormat = "mtg-tool-application-selection-v1";
const safeTrash = (path: string) => join(path, "SAFE TO DELETE");
async function removeLink(path: string): Promise<void> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return;
  if (process.platform === "win32" && !info.isSymbolicLink()) await rmdir(path);
  else await rm(path, { force: true });
}
// Native retirement needs Windows; the deleted-folder and enrollment cases do not.
const nativeIt = process.platform === "win32" ? it : it.skip;
let artifactRoot: string | undefined;
let artifactId: string | undefined;
let artifactFailed = false;

beforeEach(() => {
  onTestFailed(() => {
    artifactFailed = true;
  });
});

beforeAll(async () => {
  const path = join(projectRoot, ".local", "managed-artifacts", `ia70-enrollment-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path,
    kind: "verification",
    group: "IA70-managed-enrollment",
    reserveOnly: true,
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "apps/api/scripts/managed-backup-enrollment.test.ts",
      purpose: "Authored enrollment persistence, folder-change and quarantine-volume resolver proof",
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    },
  });
  artifactId = entry.id;
  artifactRoot = path;
  await mkdir(path);
});

afterAll(async () => {
  if (!artifactId || !artifactRoot) return;
  const finished = await finishArtifact(projectRoot, artifactId, artifactFailed ? "failed" : "passed");
  const maintenance = await maintainArtifacts(projectRoot, () => {});
  if (maintenance?.error) throw new Error(maintenance.error);
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  assert(entry, "Own enrollment artifact is missing from the registry");
  // Quarantine into the Desktop Trash needs Windows delete access; elsewhere the registry keeps the entry complete.
  if (process.platform !== "win32") return;
  assert.equal(entry.state, "quarantined", "Own enrollment artifact was not quarantined");
  assert.equal(entry.path, artifactRoot);
  assert(entry.batch && entry.destination);
  assert.match(String(entry.seal), /^[a-f0-9]{64}$/u);
  assert(Number(entry.bytes) > 0 && Number(entry.bytes) <= budgetBytes);
  console.log(
    "ia70-managed-enrollment-receipt",
    JSON.stringify({
      id: entry.id,
      path: entry.path,
      batch: entry.batch,
      destination: entry.destination,
      seal: entry.seal,
      bytes: entry.bytes,
      status: finished.status,
      decision: "SAFE TO DELETE",
      releaseWhen: "producer-closed",
    }),
  );
}, 300_000); // longer than the artifact lock's own 135 s wait

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function identityOf(path: string): Promise<{ dev: string; ino: string; birthtimeNs: string }> {
  const info = await lstat(path, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

async function recordOf(fixture: EnrolledFixture): Promise<any> {
  return JSON.parse(await readFile(fixture.recordPath, "utf8"));
}

async function writeBundle({ bundlePath }: { bundlePath: string }): Promise<void> {
  await mkdir(bundlePath);
  await mkdir(join(bundlePath, "components"));
  await writeFile(join(bundlePath, "backup.json"), `${JSON.stringify({ format: "authored-managed-bundle", id: randomUUID() })}\n`);
  await writeFile(join(bundlePath, "user.sqlite"), "SQLite format 3\0authored\n");
}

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
  return {
    bundleSha256: createHash("sha256").update(`${lines.join("\n")}\n`).digest("hex"),
    manifestSha256: await sha256File(join(bundlePath, "backup.json")),
  };
}

function managedAdapter(): ManagedBackupCallbacks {
  return {
    async createBundle(input) {
      await writeBundle(input);
    },
    async verifyBundle(input) {
      return { verificationId: randomUUID(), ...(await proofOfBundle(input.bundlePath)) };
    },
  };
}

async function fingerprint(directory: string): Promise<unknown[]> {
  const members = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const rows: unknown[] = [];
  for (const member of members) {
    const path = join(directory, member.name);
    if (member.isDirectory()) rows.push({ name: member.name, kind: "directory" });
    else rows.push({ name: member.name, kind: "file", size: (await lstat(path)).size, sha256: await sha256File(path) });
  }
  return rows;
}

function selectedSetter(
  getter: () => Promise<Omit<ManagedBackupContext, "quarantineRoot">>,
  selectionPath: string,
): SelectedBackupDirectorySetter {
  const setter = (async () => undefined) as { -readonly [K in keyof SelectedBackupDirectorySetter]: SelectedBackupDirectorySetter[K] };
  setter.getManagedBackupContext = getter;
  setter.selectionPath = selectionPath;
  return setter as SelectedBackupDirectorySetter;
}

function fixtureRoot(label: string): string {
  if (!artifactRoot) throw new Error("Enrollment artifact root is not initialized");
  return join(artifactRoot, `${label}-${randomUUID()}`);
}

interface EnrolledFixture {
  root: string;
  selectionPath: string;
  configPath: string;
  stateDirectory: string;
  recordPath: string;
  destinationA: string;
  destinationB: string;
  trashA: string;
  trashB: string;
  switchDestination(next: string): void;
  setDescriptorFault(fail: boolean): void;
  descriptor: () => Promise<Omit<ManagedBackupContext, "quarantineRoot">>;
}

async function createFixture(): Promise<EnrolledFixture> {
  const root = fixtureRoot("enrollment");
  const selectionPath = join(root, "selection.json");
  const configPath = join(root, "config.json");
  const stateDirectory = join(root, "state");
  const destinationA = join(root, "destination-a");
  const destinationB = join(root, "destination-b");
  const trashA = join(root, "trash-a");
  const trashB = join(root, "trash-b");
  await mkdir(root);
  await mkdir(destinationA);
  await mkdir(destinationB);
  await mkdir(stateDirectory);
  await writeFile(join(stateDirectory, "state.json"), `${JSON.stringify({ current: "old-recovery" })}\n`, {
    flag: "wx",
  });
  await writeFile(selectionPath, `${JSON.stringify({ format: selectionFormat, revision: 1 })}\n`, { flag: "wx" });
  await writeFile(configPath, "authored protected configuration\n", { flag: "wx" });
  const selectionSha256 = await sha256File(selectionPath);
  const configSha256 = await sha256File(configPath);
  let destination = destinationA;
  let descriptorFault = false;
  return {
    root,
    selectionPath,
    configPath,
    stateDirectory,
    recordPath: join(root, `.${basename(selectionPath)}.managed-backup-enrollment.json`),
    destinationA,
    destinationB,
    trashA,
    trashB,
    async descriptor() {
      if (descriptorFault) throw new Error("The selected backup folder is unavailable");
      return {
        enrollment: "managed-selection",
        selection: { format: selectionFormat, path: selectionPath, sha256: selectionSha256 },
        stateDirectory,
        destinationDirectory: destination,
        protectedFiles: [{ path: configPath, sha256: configSha256, role: "config" }],
      };
    },
    switchDestination(next: string) {
      destination = next;
    },
    setDescriptorFault(fail: boolean) {
      descriptorFault = fail;
    },
  };
}

function enrollmentServiceWith(fixture: EnrolledFixture, resolveQuarantineRoot: (destination: string) => string) {
  const service = createManagedBackupEnrollmentService(selectedSetter(fixture.descriptor, fixture.selectionPath), {
    resolveQuarantineRoot,
    now: () => new Date("2026-10-22T12:00:00.000Z"),
  });
  if (!service) throw new Error("Trusted enrollment service was not created");
  return service;
}

function enrollmentService(fixture: EnrolledFixture) {
  return enrollmentServiceWith(fixture, (destination) =>
    destination === fixture.destinationA ? fixture.trashA : fixture.trashB,
  );
}

it.skipIf(process.platform !== "win32")("resolves the Desktop Trash on the same volume and a volume-root Trash elsewhere", async () => {
  const desktop = "C:\\Users\\fixture\\Desktop\\Project Trash";
  await expect(
    resolveManagedQuarantineRoot("C:\\fixtures\\backups", {
      resolveDesktopTrashRoot: async () => desktop,
    }),
  ).resolves.toBe(desktop);
  await expect(
    resolveManagedQuarantineRoot("D:\\fixtures\\backups", {
      resolveDesktopTrashRoot: async () => desktop,
    }),
  ).resolves.toBe("D:\\Project Trash");
  await expect(
    resolveManagedQuarantineRoot("D:\\fixtures\\backups", {
      resolveDesktopTrashRoot: async () => "D:\\Users\\fixture\\Desktop\\Not Our Trash",
    }),
  ).rejects.toThrow(/named "Project Trash"/u);
  await expect(
    resolveManagedQuarantineRoot("relative\\backups", {
      resolveDesktopTrashRoot: async () => desktop,
    }),
  ).rejects.toThrow(/absolute local path/u);
});

it("refuses a second folder until the managed one is released, then enrolls it without deleting anything", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  const recordPath = fixture.recordPath;

  // Reading status creates nothing and reports the persisted current folder.
  const before = await service.status();
  expect(before).toMatchObject({
    supported: true,
    enrolled: false,
    destinationDirectory: fixture.destinationA,
    // The predicted Trash location is named before enrollment but never created.
    quarantineRoot: safeTrash(fixture.trashA),
  });
  await expect(lstat(fixture.trashA)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(recordPath)).rejects.toMatchObject({ code: "ENOENT" });

  const enrolled = await service.enroll();
  expect(enrolled).toEqual({
    supported: true,
    enrolled: true,
    destinationDirectory: fixture.destinationA,
    quarantineRoot: safeTrash(fixture.trashA),
    enrolledAt: "2026-10-22T12:00:00.000Z",
  });
  expect((await lstat(fixture.trashA)).isDirectory()).toBe(true);
  const status = await service.status();
  expect(status.supported && status.enrolled).toBe(true);
  const context = await service.contextFor(fixture.destinationA);
  expect(context).toMatchObject({
    destinationDirectory: fixture.destinationA,
    quarantineRoot: safeTrash(fixture.trashA),
    selection: { path: fixture.selectionPath },
  });
  expect(await service.contextFor(fixture.destinationB)).toBeUndefined();

  // A prior recovery and a foreign file stay exactly where they are.
  const oldRecovery = join(fixture.destinationA, "managed-backup-old");
  const foreign = join(fixture.destinationA, "user-notes.txt");
  await mkdir(oldRecovery);
  await writeFile(join(oldRecovery, "backup.json"), "{}\n");
  await writeFile(foreign, "foreign file\n");
  const oldRecoveryIdentity = await lstat(oldRecovery, { bigint: true });
  const foreignSha256 = await sha256File(foreign);

  const recordBytes = await readFile(recordPath);
  fixture.switchDestination(fixture.destinationB);
  const changed = await service.status();
  // Replacement is still on for A, and the UI can name it and release it.
  expect(changed).toMatchObject({
    supported: true,
    enrolled: true,
    destinationDirectory: fixture.destinationA,
    quarantineRoot: safeTrash(fixture.trashA),
  });
  expect("reason" in changed && changed.reason).toContain(
    `Replacement is on for ${fixture.destinationA}. Stop managing it first, then choose the new folder.`,
  );
  expect(await service.contextFor(fixture.destinationB)).toBeUndefined();
  // The old record and quarantine root are not rewritten or pruned.
  expect(await service.contextFor(fixture.destinationA)).toBeUndefined();
  await expect(service.enroll()).rejects.toThrow(/Replacement is on for .*Stop managing it first/u);
  expect(await readFile(recordPath)).toEqual(recordBytes);
  await expect(lstat(fixture.trashB)).rejects.toMatchObject({ code: "ENOENT" });

  // Release A while its folder and recovery are present: only the record goes.
  const stopped = await service.unenroll();
  expect(stopped).toMatchObject({
    supported: true,
    enrolled: false,
    destinationDirectory: fixture.destinationB,
  });
  await expect(lstat(recordPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await lstat(fixture.trashA)).isDirectory()).toBe(true);
  expect((await lstat(oldRecovery)).isDirectory()).toBe(true);
  expect((await lstat(oldRecovery, { bigint: true })).ino).toBe(oldRecoveryIdentity.ino);
  expect(await sha256File(foreign)).toBe(foreignSha256);
  const oldState = await readFile(join(fixture.stateDirectory, "state.json"), "utf8");
  expect(JSON.parse(oldState)).toEqual({ current: "old-recovery" });

  const reenrolled = await service.enroll();
  expect(reenrolled).toMatchObject({
    enrolled: true,
    destinationDirectory: fixture.destinationB,
    quarantineRoot: safeTrash(fixture.trashB),
  });
  expect((await lstat(fixture.trashB)).isDirectory()).toBe(true);
  expect((await lstat(fixture.trashA)).isDirectory()).toBe(true);
  expect((await lstat(oldRecovery)).isDirectory()).toBe(true);
  expect(await sha256File(foreign)).toBe(foreignSha256);
  expect(JSON.parse(await readFile(join(fixture.stateDirectory, "state.json"), "utf8"))).toEqual({
    current: "old-recovery",
  });
});

// #216: records written before the SAFE TO DELETE move stored the Trash root;
// they keep working and still refuse a genuinely different Trash location.
it("accepts an enrollment recorded before the SAFE TO DELETE move", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await service.enroll();
  const legacy = JSON.parse(await readFile(fixture.recordPath, "utf8"));
  legacy.quarantineRoot = fixture.trashA;
  await writeFile(fixture.recordPath, JSON.stringify(legacy));

  await expect(service.status()).resolves.toMatchObject({
    supported: true,
    enrolled: true,
    destinationDirectory: fixture.destinationA,
    quarantineRoot: safeTrash(fixture.trashA),
  });
  await expect(service.contextFor(fixture.destinationA)).resolves.toMatchObject({
    destinationDirectory: fixture.destinationA,
    quarantineRoot: safeTrash(fixture.trashA),
  });
  // Status is read-only and still names the move destination when the resolver
  // is unavailable; the saved record keeps its pre-SAFE value.
  expect(JSON.parse(await readFile(fixture.recordPath, "utf8")).quarantineRoot).toBe(fixture.trashA);
  const failing = createManagedBackupEnrollmentService(selectedSetter(fixture.descriptor, fixture.selectionPath), {
    resolveQuarantineRoot: () => {
      throw new Error("Authored resolver failure");
    },
    now: () => new Date("2026-10-22T12:00:00.000Z"),
  });
  if (!failing) throw new Error("Trusted enrollment service was not created");
  const unavailable = await failing.status();
  expect(unavailable).toMatchObject({
    supported: true,
    enrolled: true,
    destinationDirectory: fixture.destinationA,
    quarantineRoot: safeTrash(fixture.trashA),
  });
  expect("reason" in unavailable && unavailable.reason).toMatch(/could not be resolved/u);

  legacy.quarantineRoot = join(fixture.root, "moved-trash");
  await writeFile(fixture.recordPath, JSON.stringify(legacy));
  const changed = await service.status();
  expect(changed).toMatchObject({ supported: true, enrolled: false });
  expect("reason" in changed && changed.reason).toMatch(/Trash location changed/u);
  await expect(service.contextFor(fixture.destinationA)).rejects.toThrow(/Trash location changed/u);
});

it("reports an unusable saved Trash path as a reason instead of throwing", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await service.enroll();
  const record = JSON.parse(await readFile(fixture.recordPath, "utf8"));
  record.quarantineRoot = "relative\\trash";
  await writeFile(fixture.recordPath, JSON.stringify(record));

  const status = await service.status();
  expect(status).toMatchObject({ supported: true, enrolled: false, destinationDirectory: fixture.destinationA });
  expect("reason" in status && status.reason).toMatch(/absolute local path/u);
  await expect(service.autoBackupStatus()).resolves.toMatchObject({ supported: true, enabled: false });
});

it("refuses a redirected Desktop above the Trash root and a linked Trash root", async () => {
  const fixture = await createFixture();
  const real = join(fixture.root, "real-desktop");
  const alias = join(fixture.root, "desktop-alias");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const other = await createFixture();
  const target = join(other.root, "trash-target");
  const linkedTrash = join(other.root, "linked-trash");
  try {
    await mkdir(real);
    await symlink(real, alias, linkType);
    const linkedRoot = join(alias, "Project Trash");
    const linked = createManagedBackupEnrollmentService(selectedSetter(fixture.descriptor, fixture.selectionPath), {
      resolveQuarantineRoot: () => linkedRoot,
      now: () => new Date("2026-10-22T12:00:00.000Z"),
    });
    if (!linked) throw new Error("Trusted enrollment service was not created");
    // Managed backups require a plain path in the data layer, so enrollment
    // must refuse a redirected Desktop rather than accept a backup it cannot run.
    await expect(linked.enroll()).rejects.toThrow(
      /grandparent is not a plain local directory|parent traverses a link/u,
    );
    expect(await readdir(real)).toEqual([]);

    // The owned Trash root itself must still be a plain directory, not a link.
    await mkdir(target);
    await symlink(target, linkedTrash, linkType);
    const refused = createManagedBackupEnrollmentService(selectedSetter(other.descriptor, other.selectionPath), {
      resolveQuarantineRoot: () => linkedTrash,
      now: () => new Date("2026-10-22T12:00:00.000Z"),
    });
    if (!refused) throw new Error("Trusted enrollment service was not created");
    await expect(refused.enroll()).rejects.toThrow(/not a plain local directory|traverses a link/u);
    expect(await readdir(target)).toEqual([]);
  } finally {
    // Remove only the links; the authored fixture tree keeps no link for its own retirement.
    // Both are attempted even when one removal fails.
    await Promise.all([removeLink(alias), removeLink(linkedTrash)]);
  }
});

it("accepts an already-suffixed Trash path without nesting SAFE TO DELETE", async () => {
  const fixture = await createFixture();
  const service = enrollmentServiceWith(fixture, () => safeTrash(fixture.trashA));
  const enrolled = await service.enroll();
  expect(enrolled).toMatchObject({ enrolled: true, quarantineRoot: safeTrash(fixture.trashA) });
  expect((await lstat(safeTrash(fixture.trashA))).isDirectory()).toBe(true);
  await expect(lstat(join(safeTrash(fixture.trashA), "SAFE TO DELETE"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a file or link at the SAFE TO DELETE name without touching its target", async () => {
  const fixture = await createFixture();
  const fileRoot = join(fixture.root, "trash-file-root");
  await mkdir(fileRoot);
  const fileSafe = safeTrash(fileRoot);
  await writeFile(fileSafe, "not a folder");
  const fileService = enrollmentServiceWith(fixture, () => fileRoot);
  await expect(fileService.enroll()).rejects.toThrow(/SAFE TO DELETE folder is not a plain local directory/u);
  expect(await readFile(fileSafe, "utf8")).toBe("not a folder");

  const linkRoot = join(fixture.root, "trash-link-root");
  const target = join(fixture.root, "trash-link-target");
  const linkSafe = safeTrash(linkRoot);
  await mkdir(linkRoot);
  await mkdir(target);
  await writeFile(join(target, "keep.txt"), "authored");
  await symlink(target, linkSafe, process.platform === "win32" ? "junction" : "dir");
  try {
    const linkService = enrollmentServiceWith(fixture, () => linkRoot);
    await expect(linkService.enroll()).rejects.toThrow(/not a plain local directory|traverses a link/u);
    expect(await readdir(target)).toEqual(["keep.txt"]);
  } finally {
    await removeLink(linkSafe);
  }
});

it("refuses a backup destination inside the Trash root", async () => {
  const fixture = await createFixture(),
    inside = join(fixture.trashA, "backups");
  await mkdir(inside, { recursive: true });
  fixture.switchDestination(inside);
  const service = createManagedBackupEnrollmentService(selectedSetter(fixture.descriptor, fixture.selectionPath), {
    resolveQuarantineRoot: () => fixture.trashA,
    now: () => new Date("2026-10-22T12:00:00.000Z"),
  });
  if (!service) throw new Error("Trusted enrollment service was not created");
  await expect(service.enroll()).rejects.toThrow(/overlaps the backup folder/u);
  await expect(lstat(join(fixture.trashA, "SAFE TO DELETE"))).rejects.toMatchObject({ code: "ENOENT" });
});

nativeIt("refuses a second folder until release, then backs up the released-to folder", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await rm(fixture.stateDirectory, { recursive: true, force: true });
  await service.enroll();
  const contextA = await service.contextFor(fixture.destinationA);
  expect(contextA).toBeTruthy();
  const first = await runManagedBackup(contextA, managedAdapter());
  expect(first).toMatchObject({ status: "published", retirement: { status: "none" } });
  const stateBefore = await readFile(join(fixture.stateDirectory, "state.json"), "utf8");
  const aBefore = await fingerprint(fixture.destinationA);

  fixture.switchDestination(fixture.destinationB);
  await expect(service.enroll()).rejects.toThrow(
    new RegExp(`Replacement is on for .*${basename(fixture.destinationA)}.*Stop managing it first`, "u"),
  );
  expect(await readFile(join(fixture.stateDirectory, "state.json"), "utf8")).toBe(stateBefore);
  expect(await fingerprint(fixture.destinationA)).toEqual(aBefore);
  expect(await readdir(fixture.destinationB)).toEqual([]);

  await service.unenroll();
  expect(await fingerprint(fixture.destinationA)).toEqual(aBefore);
  await service.enroll();
  const contextB = await service.contextFor(fixture.destinationB);
  expect(contextB).toBeTruthy();
  const second = await runManagedBackup(contextB, managedAdapter());
  // A's backup stays where it is: releasing A made it history, not B's predecessor.
  expect(second).toMatchObject({ status: "published", retirement: { status: "none" } });
  await expect(readInventory(contextB)).resolves.toMatchObject({
    enrolled: true,
    current: second.pin,
    pendingRetirement: null,
    journal: null,
  });
  expect((await readdir(fixture.destinationB)).filter((name) => name.startsWith("managed-backup-"))).toHaveLength(1);
  expect(await fingerprint(fixture.destinationA)).toEqual(aBefore);
  expect((await readdir(fixture.trashB)).filter((name) => name.startsWith("managed-retired-"))).toEqual([]);

  // Going back to A starts a fresh enrollment, and A's older backup is refused plainly, not adopted.
  await service.unenroll();
  fixture.switchDestination(fixture.destinationA);
  await service.enroll();
  const contextA2 = await service.contextFor(fixture.destinationA);
  await expect(runManagedBackup(contextA2, managedAdapter())).rejects.toThrow(/Choose another folder/u);
  expect(await fingerprint(fixture.destinationA)).toEqual(aBefore);
});

it("releases a deleted folder and then backs up a new folder without reading the old pin", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await rm(fixture.stateDirectory, { recursive: true, force: true });
  await service.enroll();
  const contextA = await service.contextFor(fixture.destinationA);
  expect(contextA).toBeTruthy();
  await runManagedBackup(contextA, managedAdapter());

  // Simulate the user deleting A and then choosing B in the folder picker.
  await rm(fixture.destinationA, { recursive: true, force: true });
  fixture.switchDestination(fixture.destinationB);
  const status = await service.status();
  expect(status).toMatchObject({ supported: true, enrolled: true, destinationDirectory: fixture.destinationA });
  expect("reason" in status && status.reason).toContain(`Replacement is on for ${fixture.destinationA}`);
  await service.unenroll();
  await expect(lstat(fixture.recordPath)).rejects.toMatchObject({ code: "ENOENT" });
  await service.enroll();
  const contextB = await service.contextFor(fixture.destinationB);
  expect(contextB).toBeTruthy();
  if (!contextB) throw new Error("Enrolled folder context is missing");
  // B's storage observation succeeds before its first backup even though the
  // old deleted folder's pin is still in managed state: that pin is history.
  await expect(readManagedBackupStorageSummary(contextB)).resolves.toMatchObject({
    enrolled: true,
    currentPinId: null,
    currentVerifiedAt: null,
    categories: { currentRecovery: { containers: 0, files: 0, directories: 0, bytes: 0 } },
  });
  const published = await runManagedBackup(contextB, managedAdapter());
  // A's old pin is unavailable, so it is not treated as B's predecessor and is
  // never invented as moved.
  expect(published).toMatchObject({ status: "published", retirement: { status: "none" } });
  await expect(readInventory(contextB)).resolves.toMatchObject({
    enrolled: true,
    current: published.pin,
    pendingRetirement: null,
    journal: null,
  });
  expect((await readdir(fixture.destinationB)).filter((name) => name.startsWith("managed-backup-"))).toHaveLength(1);
});

it("releases the managed folder when its folder or descriptor can no longer be read", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await service.enroll();
  // A fresh service stands for an app restart: nothing was read from A beforehand.
  const restarted = enrollmentService(fixture);
  fixture.setDescriptorFault(true);
  // Status still names the saved folder so the UI can offer the release control.
  const status = await restarted.status();
  expect(status).toMatchObject({ supported: true, enrolled: true, destinationDirectory: fixture.destinationA });
  expect("reason" in status && status.reason).toMatch(/unavailable/u);
  // Release uses the selection path from the setter and never reads A or its pin.
  await restarted.unenroll();
  await expect(lstat(fixture.recordPath)).rejects.toMatchObject({ code: "ENOENT" });
  fixture.setDescriptorFault(false);
  fixture.switchDestination(fixture.destinationB);
  await expect(service.enroll()).resolves.toMatchObject({
    enrolled: true,
    destinationDirectory: fixture.destinationB,
  });
});

it("re-enrolls each folder with its own identity after A -> B -> A", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await service.enroll();
  const firstA = await recordOf(fixture);
  expect(firstA.destinationIdentity).toEqual(await identityOf(fixture.destinationA));

  await service.unenroll();
  fixture.switchDestination(fixture.destinationB);
  await service.enroll();
  expect((await recordOf(fixture)).destinationIdentity).toEqual(await identityOf(fixture.destinationB));
  await service.unenroll();
  fixture.switchDestination(fixture.destinationA);
  await service.enroll();
  const secondA = await recordOf(fixture);
  expect(secondA.destinationIdentity).toEqual(await identityOf(fixture.destinationA));
  expect(secondA.destinationIdentity).toEqual(firstA.destinationIdentity);

  // Replacing the folder at the same path is not the folder that was enrolled.
  await rm(fixture.destinationA, { recursive: true, force: true });
  await new Promise((done) => setTimeout(done, 25));
  await mkdir(fixture.destinationA);
  const replaced = await identityOf(fixture.destinationA);
  expect(replaced).not.toEqual(secondA.destinationIdentity);
  const status = await service.status();
  expect(status).toMatchObject({ supported: true, enrolled: true, destinationDirectory: fixture.destinationA });
  expect("reason" in status && status.reason).toContain(`Replacement is on for ${fixture.destinationA}`);
  await expect(service.contextFor(fixture.destinationA)).rejects.toThrow(/Replacement is on for/u);
  await expect(service.enroll()).rejects.toThrow(/Replacement is on for/u);
  // The user can still release the stale record, then enroll the replacement.
  await service.unenroll();
  await service.enroll();
  expect((await recordOf(fixture)).destinationIdentity).toEqual(replaced);
});

it("refuses an unreadable enrollment record instead of silently replacing backups", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await service.enroll();
  const recordPath = join(
    fixture.root,
    `.${basename(fixture.selectionPath)}.managed-backup-enrollment.json`,
  );
  await writeFile(recordPath, "{not json\n");
  const status = await service.status();
  expect(status).toMatchObject({ supported: true, enrolled: false });
  expect("reason" in status && status.reason).toMatch(/unreadable|invalid/u);
  await expect(service.contextFor(fixture.destinationA)).rejects.toThrow(/unreadable|invalid/u);
  expect((await lstat(fixture.trashA)).isDirectory()).toBe(true);
  // Enrolling is the explicit way out: it replaces the unreadable record.
  await expect(service.enroll()).resolves.toMatchObject({ enrolled: true, destinationDirectory: fixture.destinationA });
});

it("keeps automatic backup off by default and persists the choice across a restart", async () => {
  const fixture = await createFixture();
  const service = enrollmentService(fixture);
  await expect(service.autoBackupStatus()).resolves.toEqual({
    supported: true,
    enabled: false,
    reason: "No backup folder is enrolled.",
  });
  await expect(service.setAutoBackup(true)).rejects.toThrow(/Enroll a backup folder/u);

  await service.enroll();
  await expect(service.autoBackupStatus()).resolves.toEqual({ supported: true, enabled: false });
  await expect(service.setAutoBackup(true)).resolves.toEqual({ supported: true, enabled: true });
  expect((await recordOf(fixture)).autoBackup).toBe(true);

  // A fresh service over the same persisted selection is the restart case.
  await expect(enrollmentService(fixture).autoBackupStatus()).resolves.toEqual({
    supported: true,
    enabled: true,
  });

  await service.unenroll();
  await expect(enrollmentService(fixture).autoBackupStatus()).resolves.toEqual({
    supported: true,
    enabled: false,
    reason: "No backup folder is enrolled.",
  });
});

// Protects #116: the status says whether the backup folder shares the live store's volume; unknown is never reported as a separate copy.
it("reports same-volume, different-volume and unknown for the backup folder without blocking enrollment", async () => {
  const fixture = await createFixture();
  const withSource = async () => {
    const descriptor = await fixture.descriptor();
    return { ...descriptor, protectedFiles: [{ ...descriptor.protectedFiles[0]!, role: "source" as const }] };
  };
  const locate = async (volumeStat: (path: string) => Promise<{ dev: bigint }>, descriptor: typeof withSource | typeof fixture.descriptor) => {
    const service = createManagedBackupEnrollmentService(selectedSetter(descriptor, fixture.selectionPath), {
      resolveQuarantineRoot: () => fixture.trashA,
      now: () => new Date("2026-10-22T12:00:00.000Z"),
      volumeStat,
    });
    if (!service) throw new Error("Trusted enrollment service was not created");
    const status = await service.status();
    return { service, status };
  };
  const statted: string[] = [];
  const same = await locate(async (path) => {
    statted.push(path);
    return { dev: 5n };
  }, withSource);
  // The live store is the folder holding the source file; the other stat is the backup folder.
  expect(statted.sort()).toEqual([dirname(fixture.configPath), fixture.destinationA].sort());
  expect(same.status).toMatchObject({ supported: true, backupLocation: "same-volume" });
  const different = await locate(async (path) => ({ dev: path === fixture.destinationA ? 6n : 5n }), withSource);
  expect(different.status).toMatchObject({ supported: true, backupLocation: "different-volume" });
  const unreadable = await locate(async () => {
    throw new Error("stat failed");
  }, withSource);
  expect(unreadable.status).toMatchObject({ supported: true, backupLocation: "unknown" });
  // No source file in the descriptor: the relation cannot be determined.
  const noSource = await locate(async () => ({ dev: 5n }), fixture.descriptor);
  expect(noSource.status).toMatchObject({ supported: true, backupLocation: "unknown" });
  // A descriptor that cannot be read names no folder at all: no location claim is made (the field is absent, never "different-volume").
  const failing = await locate(async () => ({ dev: 5n }), async () => {
    throw new Error("descriptor unavailable");
  });
  expect(failing.status).toMatchObject({ supported: true, enrolled: false, reason: expect.stringContaining("unavailable") });
  expect((failing.status as { backupLocation?: string }).backupLocation).toBeUndefined();
  // A candidate folder gets the same read-only comparison before enrollment.
  await expect(same.service.backupLocation(fixture.destinationA)).resolves.toBe("same-volume");
  await expect(different.service.backupLocation(fixture.destinationA)).resolves.toBe("different-volume");
  await expect(unreadable.service.backupLocation(fixture.destinationA)).resolves.toBe("unknown");
  await expect(noSource.service.backupLocation(fixture.destinationA)).resolves.toBe("unknown");
  // A missing or non-local candidate is unknown, never a safe second copy.
  await expect(same.service.backupLocation("relative\\folder")).resolves.toBe("unknown");
  await expect(same.service.backupLocation("\\\\server\\share\\backups")).resolves.toBe("unknown");
  await expect(same.service.backupLocation("")).resolves.toBe("unknown");
  // An existing file is not a folder and gets no volume relation at all.
  await expect(same.service.backupLocation(fixture.configPath)).resolves.toBe("unknown");
  // The warning never blocks: enrollment still works on a same-volume folder.
  await expect(same.service.enroll()).resolves.toMatchObject({ supported: true, enrolled: true });
});

// Protects #1932: the page needs the last verified date after a restart, and must not claim a backup that is gone.
it("reports when the selected folder's current backup was verified, only while it exists", async () => {
  const fixture = await createFixture();
  await expect(enrollmentService(fixture).status()).resolves.not.toHaveProperty("lastVerifiedAt");
  await rm(fixture.stateDirectory, { recursive: true, force: true });
  const service = enrollmentService(fixture);
  await service.enroll();
  const published = await runManagedBackup(await service.contextFor(fixture.destinationA), managedAdapter());
  assert(published.status === "published");

  // A fresh service over the same selection is the restart case.
  await expect(enrollmentService(fixture).status()).resolves.toMatchObject({ lastVerifiedAt: published.pin.verifiedAt });
  fixture.switchDestination(fixture.destinationB);
  await expect(service.status()).resolves.not.toHaveProperty("lastVerifiedAt");
  fixture.switchDestination(fixture.destinationA);
  await rm(published.pin.bundlePath, { recursive: true });
  await expect(service.status()).resolves.not.toHaveProperty("lastVerifiedAt");
});
