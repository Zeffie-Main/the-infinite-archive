// IA133 authored Windows proof: exact managed-backup member removal binds
// identity and content to the same handle that deletes, and refuses every
// replacement, link, hardlink or unproven condition. No private store or live
// application data is read or changed; the whole authored tree is a few KiB.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  ExactRemovalError,
  type ExactRemovalIdentity,
  type ExactRemovalMember,
  type ExactRemovalOutcome,
  removeExactManagedBackupMembers,
} from "./catalog-managed-backup-remove-exact.js";

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const refusalReason = (outcome: ExactRemovalOutcome | undefined) =>
  outcome?.status === "refused" ? outcome.reason : undefined;

let base: string;

async function identity(path: string): Promise<ExactRemovalIdentity> {
  const info = await lstat(path, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

async function fileMember(path: string, root: string): Promise<ExactRemovalMember> {
  const info = await lstat(path, { bigint: true });
  const content = await readFile(path);
  return {
    relativePath: relative(root, path),
    type: "file",
    identity: await identity(path),
    size: info.size.toString(),
    sha256: sha256(content),
  };
}

async function directoryMember(path: string, root: string): Promise<ExactRemovalMember> {
  return { relativePath: relative(root, path), type: "directory", identity: await identity(path) };
}

async function remove(root: string, members: ExactRemovalMember[]) {
  return await removeExactManagedBackupMembers({ root, rootIdentity: await identity(root), members });
}

async function assertAbsent(path: string): Promise<void> {
  await assert.rejects(lstat(path), (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT");
}

async function caseDirectory(name: string): Promise<string> {
  const path = join(base, name);
  await mkdir(path);
  return path;
}

async function assertInvalidRemoval(root: string, members: ExactRemovalMember[]): Promise<void> {
  await assert.rejects(
    remove(root, members),
    (error: unknown) => error instanceof ExactRemovalError && error.code === "invalid-input",
  );
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("POSIX exact backup removal", () => {
  beforeAll(async () => {
    base = await mkdtemp(join(await realpath(tmpdir()), "mtg-posix-remove-exact-"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("removes exact members children first and reports missing members as unproven", async () => {
    const root = await caseDirectory("posix-exact");
    const folder = join(root, "bundle");
    const file = join(folder, "user.sqlite");
    const missing = join(folder, "absent");
    await mkdir(folder);
    await writeFile(file, "exact");
    await writeFile(missing, "exact");
    const members = [await directoryMember(folder, root), await fileMember(file, root), await fileMember(missing, root)];
    await unlink(missing);
    assert.deepEqual((await remove(root, members)).outcomes, [
      { relativePath: "bundle\\absent", type: "file", status: "absent", proven: false },
      { relativePath: "bundle\\user.sqlite", type: "file", status: "removed" },
      { relativePath: "bundle", type: "directory", status: "removed" },
    ]);
    await assertAbsent(folder);
    assert((await lstat(root)).isDirectory());
  });

  it.each([
    ["changed bytes", "content-changed", async (path: string) => writeFile(path, "other")],
    ["another inode", "replaced", async (path: string) => {
      await rename(path, `${path}.original`);
      await writeFile(path, "exact");
    }],
    ["a symbolic link", "reparse", async (path: string, later: string) => {
      await unlink(path);
      await symlink(later, path);
    }],
    ["a hard link", "hardlink", async (path: string) => link(path, `${path}.linked`)],
  ] as const)("refuses %s and leaves all later members in place", async (label, reason, change) => {
    const root = await caseDirectory(`posix-${reason}`);
    const file = join(root, "a");
    const later = join(root, "z");
    const last = join(root, "zz");
    await writeFile(file, "exact");
    await writeFile(later, "later");
    await mkdir(last);
    const members = [await fileMember(file, root), await fileMember(later, root), await directoryMember(last, root)];
    await change(file, later);
    const { outcomes } = await remove(root, members);
    assert.equal(refusalReason(outcomes[0]), reason, label);
    assert.equal(outcomes.length, 1);
    await lstat(file);
    assert.equal(await readFile(later, "utf8"), "later");
    assert((await lstat(last)).isDirectory());
  });

  it("refuses a symbolic link in place of a recorded ancestor", async () => {
    const root = await caseDirectory("posix-ancestor-link");
    const directory = join(root, "bundle");
    const file = join(directory, "user.sqlite");
    const moved = join(base, "posix-moved-bundle");
    await mkdir(directory);
    await writeFile(file, "exact");
    const members = [await directoryMember(directory, root), await fileMember(file, root)];
    await rename(directory, moved);
    await symlink(moved, directory);
    const { outcomes } = await remove(root, members);
    assert.equal(refusalReason(outcomes[0]), "reparse");
    assert.equal(outcomes[0]?.relativePath, "bundle\\user.sqlite");
    assert.equal(outcomes.length, 1);
    assert.equal(await readFile(join(moved, "user.sqlite"), "utf8"), "exact");
  });

  it("refuses a nonempty directory without touching the foreign file", async () => {
    const root = await caseDirectory("posix-nonempty");
    const directory = join(root, "bundle");
    const foreign = join(directory, "foreign");
    await mkdir(directory);
    const member = await directoryMember(directory, root);
    await writeFile(foreign, "foreign");
    const { outcomes } = await remove(root, [member]);
    assert.equal(refusalReason(outcomes[0]), "not-empty");
    assert.equal(await readFile(foreign, "utf8"), "foreign");
  });

  it("throws root-changed before touching members of a replacement root", async () => {
    const root = await caseDirectory("posix-root");
    const moved = join(base, "posix-moved-root");
    const file = join(root, "file");
    await writeFile(file, "exact");
    const request = { root, rootIdentity: await identity(root), members: [await fileMember(file, root)] };
    await rename(root, moved);
    await mkdir(root);
    await writeFile(file, "replacement");
    await assert.rejects(removeExactManagedBackupMembers(request), { code: "root-changed" });
    assert.equal(await readFile(file, "utf8"), "replacement");
    assert.equal(await readFile(join(moved, "file"), "utf8"), "exact");
  });

  it("throws root-changed instead of reporting absent members when the root is gone", async () => {
    const root = await caseDirectory("posix-root-gone");
    const file = join(root, "file");
    await writeFile(file, "exact");
    const request = { root, rootIdentity: await identity(root), members: [await fileMember(file, root)] };
    await rename(root, join(base, "posix-unmounted"));
    await assert.rejects(removeExactManagedBackupMembers(request), { code: "root-changed" });
  });

  it("compares even a zero recorded birth time against the observed value", async () => {
    const root = await caseDirectory("posix-birthtime");
    const path = join(root, "file");
    await writeFile(path, "exact");
    const member = await fileMember(path, root);
    const recorded = member.identity.birthtimeNs === "0" ? "1" : "0";
    const { outcomes } = await remove(root, [{ ...member, identity: { ...member.identity, birthtimeNs: recorded } }]);
    assert.equal(refusalReason(outcomes[0]), "replaced");
    assert.match(outcomes[0]?.status === "refused" ? outcomes[0].detail : "", /birthtimeNs recorded \d+, observed \d+/u);
    assert.equal(await readFile(path, "utf8"), "exact");
  });
});

describe.skipIf(process.platform !== "win32")("exact managed-backup member removal", () => {
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "mtg-ia133-remove-exact-"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("removes the exact persisted file and empty directory, and refuses path escape", async () => {
    const root = await caseDirectory("positive");
    const file = join(root, "alpha.txt");
    const unicode = join(root, "café.txt");
    const directory = join(root, "empty");
    await writeFile(file, "alpha");
    await writeFile(unicode, "accent");
    await mkdir(directory);
    const record = await fileMember(file, root);
    const result = await remove(root, [
      await directoryMember(directory, root),
      await fileMember(unicode, root),
      record,
    ]);
    assert.deepEqual(result.outcomes, [
      { relativePath: "alpha.txt", type: "file", status: "removed" },
      { relativePath: "café.txt", type: "file", status: "removed" },
      { relativePath: "empty", type: "directory", status: "removed" },
    ]);
    await assertAbsent(file);
    await assertAbsent(unicode);
    await assertAbsent(directory);
    assert((await lstat(root)).isDirectory(), "the chosen backup root must survive");

    const outside = join(base, "outside.txt");
    await writeFile(outside, "outside");
    await assertInvalidRemoval(root, [{ ...record, relativePath: "..\\outside.txt" }]);
    await assertInvalidRemoval(root, [{ ...record, relativePath: join(base, "outside.txt") }]);
    assert.equal(await readFile(outside, "utf8"), "outside");
  });

  it("refuses a same-named replacement with the persisted identity", async () => {
    const root = await caseDirectory("replacement");
    const file = join(root, "backup.bin");
    await writeFile(file, "old payload");
    const record = await fileMember(file, root);
    await rename(file, join(root, "parked.bin"));
    await writeFile(file, "old payload");
    const result = await remove(root, [record]);
    assert.equal(result.outcomes.length, 1);
    assert.equal(result.outcomes[0]?.status, "refused");
    assert.equal(refusalReason(result.outcomes[0]), "replaced");
    assert.equal(await readFile(file, "utf8"), "old payload");
  });

  it("compares identity at full decimal precision, including values beyond 2^53", async () => {
    const root = await caseDirectory("precision");
    const file = join(root, "identity.txt");
    await writeFile(file, "identity");
    const record = await fileMember(file, root);
    const nextNanosecond = {
      ...record,
      identity: { ...record.identity, birthtimeNs: (BigInt(record.identity.birthtimeNs) + 1n).toString() },
    };
    assert.equal(refusalReason((await remove(root, [nextNanosecond])).outcomes[0]), "replaced");
    const hugeIndex = { ...record, identity: { ...record.identity, ino: "18446744073709551615" } };
    assert.equal(refusalReason((await remove(root, [hugeIndex])).outcomes[0]), "replaced");
    assert.equal(await readFile(file, "utf8"), "identity");
    assert.equal((await remove(root, [record])).outcomes[0]?.status, "removed");
    await assertAbsent(file);
  });

  it("refuses in-place changed content before removal", async () => {
    const root = await caseDirectory("content");
    const file = join(root, "changed.txt");
    await writeFile(file, "before");
    const record = await fileMember(file, root);
    await writeFile(file, "after and longer");
    const result = await remove(root, [record]);
    assert.equal(refusalReason(result.outcomes[0]), "content-changed");
    assert.equal(await readFile(file, "utf8"), "after and longer");
  });

  it("refuses named data streams on the exact file and directory and leaves their data unchanged", async () => {
    const root = await caseDirectory("named-streams");
    const file = join(root, "streamed.txt");
    await writeFile(file, "default");
    await writeFile(`${file}:secret`, "foreign-file");
    const fileResult = await remove(root, [await fileMember(file, root)]);
    assert.equal(refusalReason(fileResult.outcomes[0]), "named-stream");
    assert.equal(await readFile(file, "utf8"), "default");
    assert.equal(await readFile(`${file}:secret`, "utf8"), "foreign-file");

    const directory = join(root, "streamed-dir");
    await mkdir(directory);
    await writeFile(`${directory}:secret`, "foreign-dir");
    const directoryResult = await remove(root, [await directoryMember(directory, root)]);
    assert.equal(refusalReason(directoryResult.outcomes[0]), "named-stream");
    assert((await lstat(directory)).isDirectory());
    assert.equal(await readFile(`${directory}:secret`, "utf8"), "foreign-dir");
  });

  it("refuses an ancestor reparse point and a final reparse point without touching targets", async () => {
    const root = await caseDirectory("reparse");
    const outside = join(base, "reparse-target");
    await mkdir(outside);
    await writeFile(join(outside, "victim.txt"), "victim");
    await symlink(outside, join(root, "linked"), "junction");
    const linkedDirectory = await directoryMember(join(root, "linked"), root);
    const throughLink = await fileMember(join(root, "linked", "victim.txt"), root);
    assert.equal(refusalReason((await remove(root, [linkedDirectory, throughLink])).outcomes[0]), "reparse");
    assert.equal(await readFile(join(outside, "victim.txt"), "utf8"), "victim");

    await symlink(outside, join(root, "final-link"), "junction");
    const finalLink = await directoryMember(join(root, "final-link"), root);
    assert.equal(refusalReason((await remove(root, [finalLink])).outcomes[0]), "reparse");
    assert((await lstat(outside)).isDirectory(), "the reparse target must survive");
  });

  it("refuses a same-name ancestor replacement containing a known child", async () => {
    const root = await caseDirectory("ancestor-replacement");
    const container = join(root, "container");
    await mkdir(container);
    const child = join(container, "child.txt");
    await writeFile(child, "known");
    const childRecord = await fileMember(child, root);
    const containerRecord = await directoryMember(container, root);
    const parked = join(root, "parked");
    await rename(container, parked);
    await mkdir(container);
    await rename(join(parked, "child.txt"), child);
    const result = await remove(root, [childRecord, containerRecord]);
    assert.equal(result.outcomes.length, 1, "the child must not be opened through the replacement ancestor");
    assert.equal(refusalReason(result.outcomes[0]), "replaced");
    assert.equal(await readFile(child, "utf8"), "known");
    assert((await lstat(parked)).isDirectory(), "the original directory must survive");
  });

  it("requires every ancestor directory beneath the root to be a persisted member", async () => {
    const root = await caseDirectory("ancestor-contract");
    const directory = join(root, "parent");
    await mkdir(directory);
    const file = join(directory, "child.txt");
    await writeFile(file, "keep");
    const record = await fileMember(file, root);
    await assert.rejects(
      remove(root, [record]),
      (error: unknown) => error instanceof ExactRemovalError && error.code === "invalid-input",
    );
    assert.equal(await readFile(file, "utf8"), "keep");
  });

  it("refuses a hardlinked file", async () => {
    const root = await caseDirectory("hardlink");
    const file = join(root, "hard.txt");
    const outside = join(base, "hard-outside.txt");
    await writeFile(file, "linked");
    await link(file, outside);
    const result = await remove(root, [await fileMember(file, root)]);
    assert.equal(refusalReason(result.outcomes[0]), "hardlink");
    assert.equal(await readFile(file, "utf8"), "linked");
    assert.equal(await readFile(outside, "utf8"), "linked");
  });

  it("refuses a nonempty directory", async () => {
    const root = await caseDirectory("nonempty");
    const directory = join(root, "occupied");
    await mkdir(directory);
    await writeFile(join(directory, "foreign.txt"), "foreign");
    const result = await remove(root, [await directoryMember(directory, root)]);
    assert.equal(refusalReason(result.outcomes[0]), "not-empty");
    assert.equal(await readFile(join(directory, "foreign.txt"), "utf8"), "foreign");
  });

  it("reports a missing member as an unproven absence and leaves the root", async () => {
    const root = await caseDirectory("absence");
    const file = join(root, "gone.txt");
    await writeFile(file, "gone");
    const record = await fileMember(file, root);
    await unlink(file);
    const result = await remove(root, [record]);
    assert.deepEqual(result.outcomes, [{ relativePath: "gone.txt", type: "file", status: "absent", proven: false }]);
    assert((await lstat(root)).isDirectory());
  });

  it("refuses a busy member without removing it", async () => {
    const root = await caseDirectory("busy");
    const file = join(root, "busy.txt");
    await writeFile(file, "busy");
    const record = await fileMember(file, root);
    const holder = await open(file, "r");
    try {
      const result = await remove(root, [record]);
      assert.equal(refusalReason(result.outcomes[0]), "busy");
      assert.equal(await readFile(file, "utf8"), "busy");
    } finally {
      await holder.close();
    }
  });

  it("retains earlier outcomes across a partial refusal and resumes with a proven-unproven absence", async () => {
    const root = await caseDirectory("resume");
    const directory = join(root, "tree");
    await mkdir(directory);
    const first = join(directory, "a.txt");
    const second = join(directory, "b.txt");
    const outside = join(base, "b-outside.txt");
    await writeFile(first, "a");
    await writeFile(second, "b");
    await link(second, outside);
    const members = [
      await directoryMember(directory, root),
      await fileMember(second, root),
      await fileMember(first, root),
    ];
    const partial = await remove(root, members);
    assert.equal(partial.outcomes.length, 2, "the parent must not be processed after a refusal");
    assert.deepEqual(partial.outcomes[0], { relativePath: "tree\\a.txt", type: "file", status: "removed" });
    assert.equal(refusalReason(partial.outcomes[1]), "hardlink");
    await assertAbsent(first);
    assert.equal(await readFile(second, "utf8"), "b");
    assert((await lstat(directory)).isDirectory(), "the unprocessed parent must survive the refusal");

    await unlink(outside);
    const resumed = await remove(root, members);
    assert.deepEqual(resumed.outcomes, [
      { relativePath: "tree\\a.txt", type: "file", status: "absent", proven: false },
      { relativePath: "tree\\b.txt", type: "file", status: "removed" },
      { relativePath: "tree", type: "directory", status: "removed" },
    ]);
    await assertAbsent(directory);
  });

  it("refuses a read-only member without clearing the attribute", async () => {
    const root = await caseDirectory("readonly");
    const file = join(root, "sealed.txt");
    await writeFile(file, "sealed");
    await chmod(file, 0o444);
    try {
      const result = await remove(root, [await fileMember(file, root)]);
      assert.equal(refusalReason(result.outcomes[0]), "readonly");
      assert.equal((await lstat(file)).mode & 0o200, 0, "the read-only attribute must remain");
    } finally {
      await chmod(file, 0o666);
    }
  });

  it("refuses a reparse-point root without touching the target", async () => {
    const outside = join(base, "root-target");
    await mkdir(outside);
    await writeFile(join(outside, "victim.txt"), "victim");
    const link = join(base, "root-link");
    await symlink(outside, link, "junction");
    const record = await fileMember(join(link, "victim.txt"), link);
    await assert.rejects(
      removeExactManagedBackupMembers({ root: link, rootIdentity: await identity(link), members: [record] }),
      (error: unknown) => error instanceof ExactRemovalError && error.code === "root-changed",
    );
    assert.equal(await readFile(join(outside, "victim.txt"), "utf8"), "victim");
  });

  it("refuses a changed root identity before removing any member", async () => {
    const root = await caseDirectory("root-identity");
    const file = join(root, "keep.txt");
    await writeFile(file, "keep");
    const record = await fileMember(file, root);
    const rootIdentity = await identity(root);
    const changedRoot = { ...rootIdentity, birthtimeNs: (BigInt(rootIdentity.birthtimeNs) + 1n).toString() };
    await assert.rejects(
      removeExactManagedBackupMembers({ root, rootIdentity: changedRoot, members: [record] }),
      (error: unknown) => error instanceof ExactRemovalError && error.code === "root-changed",
    );
    assert.equal(await readFile(file, "utf8"), "keep");
  });
});
