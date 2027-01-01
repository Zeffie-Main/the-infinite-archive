import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), ".."), stage = join(root, "scripts/stage-runtime-proof.mjs");
const windows = process.platform === "win32" && process.arch === "x64";
async function refuses(path) {
  await assert.rejects(promisify(execFile)(process.execPath, [stage, path], { windowsHide: true, timeout: 10000 }), error => error.code === 1 && error.stderr.includes("Output must be outside the repository"));
}
test("staging refuses repository, ancestors, descendants and case aliases before copying", { skip: !windows }, async () => {
  for (const path of [root, dirname(root), parse(root).root, join(root, ".local/proof-must-not-be-created"), join(root, "packages/data/src/proof-must-not-be-created").toUpperCase()]) await refuses(path);
  await assert.rejects(lstat(join(root, ".local/proof-must-not-be-created")), { code: "ENOENT" });
  await assert.rejects(lstat(join(root, "packages/data/src/proof-must-not-be-created")), { code: "ENOENT" });
});
test("an outside existing target reaches exclusive creation and keeps all prior bytes", { skip: !windows }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "archive-stage-existing-"));
  try {
    await writeFile(join(directory, "retain.txt"), "authored retained bytes");
    await assert.rejects(promisify(execFile)(process.execPath, [stage, directory], { windowsHide: true, timeout: 10000 }), error => error.code === 1 && error.stderr.includes("EEXIST"));
    assert.equal(await readFile(join(directory, "retain.txt"), "utf8"), "authored retained bytes");assert.deepEqual(await readdir(directory), ["retain.txt"]);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));assert(directory.startsWith(join(tmpdir(), "archive-stage-existing-")));
    await rm(directory, { recursive: true, force: true });
  }
});
test("staging resolves a junction parent and refuses an aliased source-tree child", { skip: !windows }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "archive-stage-path-")), alias = join(directory, "source-alias");
  try {
    await symlink(root, alias, "junction");await refuses(join(alias, "proof-must-not-be-created"));
    await assert.rejects(lstat(join(root, "proof-must-not-be-created")), { code: "ENOENT" });
  } finally {
    // Remove only the link itself; never recursively traverse its repository target.
    try { await unlink(alias); } catch (error) { if (error.code !== "ENOENT") throw error; }
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));assert(directory.startsWith(join(tmpdir(), "archive-stage-path-")));
    await rm(directory, { recursive: true, force: true });
  }
});
