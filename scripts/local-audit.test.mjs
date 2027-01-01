import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initializeArtifacts, maintainArtifacts } from "./artifacts.mjs";
import { auditLocal, codeReferences } from "./local-audit.mjs";

// Local-time instants: the cutoff is midnight of the day before NOW (2026-10-24).
const NOW = new Date("2026-10-25T12:00:00").getTime();
const OLD = new Date("2026-10-20T12:00:00");
const YESTERDAY = new Date("2026-10-24T09:00:00");
const mine = { owners: (paths) => new Map(paths.map((path) => [path, "mine"])), references: () => new Set() };

async function fixture(run) {
  const parent = await mkdtemp(join(tmpdir(), "archive-local-audit-"));
  const root = join(parent, "repo");
  const trash = join(parent, "trash");
  await mkdir(join(root, ".local"), { recursive: true });
  await mkdir(trash);
  try {
    await run({ root, local: join(root, ".local"), trash, safe: join(trash, "SAFE TO DELETE"), parent });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}
async function put(path, text, when) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await utimes(path, when, when);
}
function memberPathOfLength(length) {
  const parts = [];
  let left = length;
  while (left > 100) {
    parts.push("d".repeat(80));
    left -= 81;
  }
  parts.push("f".repeat(left));
  return join(...parts);
}
const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );
const names = (results, action) =>
  results
    .filter((item) => item.action === action)
    .map((item) => item.path.split(/[\\/]/).pop())
    .sort();

test("moves stale directories and loose files with a receipt, keeps young ones, and a second run does nothing", () =>
  fixture(async ({ root, local, trash, safe }) => {
    await put(join(local, "old-run", "a.txt"), "payload", OLD);
    await put(join(local, "old-note.log"), "note", OLD);
    await put(join(local, "yesterday-run", "b.txt"), "x", YESTERDAY);
    await put(join(local, "today.txt"), "t", new Date(NOW));

    const results = await auditLocal({ root, trash, now: NOW, ...mine });
    assert.deepEqual(names(results, "moved"), ["old-note.log", "old-run"]);
    assert.equal(await exists(join(local, "old-run")), false);
    assert.equal(await exists(join(local, "old-note.log")), false);
    assert.equal(await exists(join(local, "yesterday-run", "b.txt")), true);
    assert.equal(await exists(join(local, "today.txt")), true);
    assert.deepEqual(await readdir(local).then((list) => list.filter((item) => item.startsWith(".audit"))), []);

    const [batch] = await readdir(safe);
    assert.equal(await readFile(join(safe, batch, "old-run", "a.txt"), "utf8"), "payload");
    assert.equal(await readFile(join(safe, batch, "loose-files", "old-note.log"), "utf8"), "note");
    const manifest = JSON.parse(await readFile(join(safe, batch, "manifest.json"), "utf8"));
    assert.deepEqual(
      manifest.entries.map((entry) => entry.status),
      ["SAFE TO DELETE", "SAFE TO DELETE"],
    );
    assert.match(await readFile(join(safe, batch, "SAFE-TO-DELETE.txt"), "utf8"), /SAFE TO DELETE/);

    assert.deepEqual(await auditLocal({ root, trash, now: NOW, ...mine }), []);
    assert.equal((await readdir(safe)).length, 1);
  }));

test(
  "a local payload whose member would reach 260 characters is blocked in place with a plain reason",
  { skip: process.platform !== "win32" },
  () =>
    fixture(async ({ root, local, trash, safe }) => {
      const batch = `${new Date(NOW).toISOString().replaceAll(":", "-")}-unmanaged-local-${"0".repeat(8)}`;
      const destinationLength = join(safe, batch, "old-long").length;
      const member = memberPathOfLength(260 - destinationLength - 1);
      await put(join(local, "old-long", member), "payload", OLD);
      const results = await auditLocal({ root, trash, now: NOW, ...mine });
      assert.deepEqual(names(results, "blocked"), ["old-long"]);
      assert.match(results[0].reason, /260/);
      assert.equal(results[0].reason.includes("\n"), false);
      assert.equal(await readFile(join(local, "old-long", member), "utf8"), "payload");
      assert.deepEqual(await readdir(safe), []);
    }),
);

test("skips dot names, tool roots, kept, registered, selected and code-named entries", () =>
  fixture(async ({ root, local, trash }) => {
    for (const name of [".hidden", "workers", "kept", "registered", "coded"])
      await put(join(local, name, "x.txt"), name, OLD);
    await put(join(local, "selected", "inner", "x.txt"), "s", OLD);
    await writeFile(join(local, "keep.txt"), "# comment\nkept # reason\n");
    const results = await auditLocal({
      root,
      trash,
      now: NOW,
      owners: mine.owners,
      references: () => new Set(["coded"]),
      registered: [join(local, "registered")],
      selected: [join(local, "selected", "inner")],
    });
    assert.deepEqual(results, []);
    assert.equal((await readdir(local)).length, 7);
    assert.equal((await readdir(trash)).length, 0);
  }));

test("blocks foreign-owned and unreadable-owner entries even when young, and moves nothing", () =>
  fixture(async ({ root, local, trash }) => {
    await put(join(local, "foreign-run", "a.txt"), "a", new Date(NOW));
    await put(join(local, "mystery", "a.txt"), "a", OLD);
    const owners = (paths) =>
      new Map(paths.map((path) => [path, path.endsWith("foreign-run") ? "foreign" : "unreadable"]));
    const results = await auditLocal({ root, trash, now: NOW, owners, references: mine.references });
    assert.deepEqual(names(results, "blocked"), ["foreign-run", "mystery"]);
    assert.match(results[0].reason, /another account|unreadable/);
    assert.equal(await exists(join(local, "foreign-run", "a.txt")), true);
    assert.equal((await readdir(trash)).length, 0);
  }));

test("blocks entries with unreadable members before any move", () =>
  fixture(async ({ root, local, trash }) => {
    await put(join(local, "denied", "a.txt"), "a", OLD);
    const measure = async () => ({ bytes: 1, files: 1, newest: OLD.getTime(), unreadable: 2, linked: 0 });
    const results = await auditLocal({ root, trash, now: NOW, measure, ...mine });
    assert.deepEqual(names(results, "blocked"), ["denied"]);
    assert.match(results[0].reason, /2 unreadable paths/);
    assert.equal(await exists(join(local, "denied", "a.txt")), true);
  }));

test("dry run reports would-move without changing anything, and empty directories are ignored", () =>
  fixture(async ({ root, local, trash }) => {
    await put(join(local, "old-run", "a.txt"), "payload", OLD);
    await mkdir(join(local, "hollow"));
    const results = await auditLocal({ root, trash, now: NOW, dryRun: true, ...mine });
    assert.deepEqual(names(results, "would-move"), ["old-run"]);
    assert.equal(await exists(join(local, "old-run", "a.txt")), true);
    assert.equal((await readdir(trash)).length, 0);
  }));

test("a failed delete-access probe leaves directories and loose files in place and removes the empty batch", () =>
  fixture(async ({ root, local, trash, safe }) => {
    await put(join(local, "old-run", "a.txt"), "payload", OLD);
    await put(join(local, "old-note.log"), "note", OLD);
    const probe = async () => {
      throw new Error("probe denied");
    };
    const results = await auditLocal({ root, trash, now: NOW, probe, ...mine });
    assert.deepEqual(names(results, "blocked"), ["old-note.log", "old-run"]);
    assert.match(results[0].reason, /probe denied/);
    assert.equal(await readFile(join(local, "old-run", "a.txt"), "utf8"), "payload");
    assert.equal(await readFile(join(local, "old-note.log"), "utf8"), "note");
    assert.equal(
      (await readdir(local)).some((item) => item.startsWith(".audit")),
      false,
    );
    assert.deepEqual(await readdir(safe), []);
  }));

test("a file named SAFE TO DELETE blocks stale moves without throwing", () =>
  fixture(async ({ root, local, trash }) => {
    await put(join(local, "old-run", "a.txt"), "payload", OLD);
    await writeFile(join(trash, "SAFE TO DELETE"), "not a folder");
    const results = await auditLocal({ root, trash, now: NOW, ...mine });
    assert.deepEqual(names(results, "blocked"), ["old-run"]);
    assert.match(results[0].reason, /not a plain directory/);
    assert.equal(await exists(join(local, "old-run", "a.txt")), true);
    assert.deepEqual(await readdir(trash), ["SAFE TO DELETE"]);
  }));

test("warns about a large young unmanaged entry without moving it", () =>
  fixture(async ({ root, local, trash }) => {
    await put(join(local, "big-run", "a.bin"), "0123456789", new Date(NOW));
    const results = await auditLocal({ root, trash, now: NOW, largeYoungBytes: 5, ...mine });
    assert.deepEqual(names(results, "warn"), ["big-run"]);
    assert.match(results[0].reason, /pnpm artifacts begin/);
    assert.equal(await exists(join(local, "big-run", "a.bin")), true);
  }));

test("code references fail closed outside a repository and match untracked files case-insensitively", () =>
  fixture(async ({ root }) => {
    assert.deepEqual(codeReferences(root, ["Alpha", "beta"]), new Set(["alpha", "beta"]));
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    await put(join(root, "scripts", "tool.mjs"), 'join(".local", "Alpha-Root")', new Date(NOW));
    assert.deepEqual(codeReferences(root, ["alpha-root", "beta"]), new Set(["alpha-root"]));
    assert.deepEqual(codeReferences(root, ["beta"]), new Set());
  }));

test("an unreadable keep.txt stops the audit, SQLite sidecars follow their database and leftover staging is reported", () =>
  fixture(async ({ root, local, trash }) => {
    await mkdir(join(local, "keep.txt"));
    await assert.rejects(auditLocal({ root, trash, now: NOW, ...mine }), /EISDIR/);
    await rm(join(local, "keep.txt"), { recursive: true });

    await put(join(local, "state.sqlite-wal"), "w", OLD);
    await put(join(local, ".audit-staging-dead", "lost.txt"), "x", OLD);
    const results = await auditLocal({
      root,
      trash,
      now: NOW,
      owners: mine.owners,
      references: () => new Set(["state.sqlite"]),
    });
    assert.deepEqual(names(results, "blocked"), [".audit-staging-dead"]);
    assert.equal(await exists(join(local, "state.sqlite-wal")), true);
    assert.equal((await readdir(trash)).length, 0);
  }));

test("maintenance quarantines stale unmanaged output through the registry sweep with the real owner check", () =>
  fixture(async ({ root, local, parent }) => {
    const desktop = join(parent, "desktop");
    await mkdir(desktop);
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    await initializeArtifacts(root, desktop);
    await put(join(local, "old-scratch", "x.txt"), "x", new Date("2020-01-01T00:00:00"));
    const result = await maintainArtifacts(root, () => {});
    assert.equal(result.error, undefined);
    assert.deepEqual(names(result.results, "moved"), ["old-scratch"], JSON.stringify(result.results));
    assert.equal(
      result.results.some((item) => item.action === "blocked"),
      false,
    );
    assert.equal(await exists(join(local, "old-scratch")), false);
  }));
