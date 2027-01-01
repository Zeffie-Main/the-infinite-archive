import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  beginBuild,
  computeProductRevision,
  markerPath,
  PRODUCT_PATHS,
  publishBuildReceipt,
  receiptPath,
} from "./build-receipt.mjs";
import { runBuild } from "./build.mjs";

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "mtg-build-receipt-"));
  roots.push(root);
  return root;
}

function git(root, args) {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

async function gitRepository() {
  const root = await temporaryRoot();
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "fixture@example.invalid"]);
  git(root, ["config", "user.name", "Fixture"]);
  await mkdir(join(root, "apps", "web", "src"), { recursive: true });
  await writeFile(join(root, "apps", "web", "src", "main.ts"), "export const value = 1;\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
  return root;
}

test("the product revision ignores docs-only commits and follows application source", async () => {
  const root = await gitRepository();
  const initial = await computeProductRevision(root);
  assert.match(initial, /^[a-f0-9]{64}$/u);

  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "note.md"), "docs only\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "docs only"]);
  assert.equal(await computeProductRevision(root), initial);

  await writeFile(join(root, "apps", "web", "src", "main.ts"), "export const value = 2;\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "application change"]);
  assert.notEqual(await computeProductRevision(root), initial);
});

test("an uncommitted product edit changes the revision while docs-only dirt stays quiet", async () => {
  const root = await gitRepository();
  const initial = await computeProductRevision(root);

  await writeFile(join(root, "apps", "web", "src", "main.ts"), "export const value = 3;\n");
  assert.notEqual(await computeProductRevision(root), initial);
  git(root, ["checkout", "--", "apps/web/src/main.ts"]);
  assert.equal(await computeProductRevision(root), initial);

  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "draft.md"), "uncommitted docs\n");
  assert.equal(await computeProductRevision(root), initial);
});

test("a non-repository has no product revision", async () => {
  assert.equal(await computeProductRevision(await temporaryRoot()), null);
});

test("publishing replaces only a complete receipt and cleans its pending file", async () => {
  const root = await temporaryRoot();
  const path = receiptPath(root);
  await mkdir(join(root, "apps", "api", "dist"), { recursive: true });
  await writeFile(path, "old");
  await publishBuildReceipt({
    repoRoot: root,
    revision: "c".repeat(64),
    now: () => new Date("2026-11-29T12:00:00.000Z"),
  });

  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    format: "infinite-archive-build-receipt-v1",
    revision: "c".repeat(64),
    builtAt: "2026-11-29T12:00:00.000Z",
  });
  assert.deepEqual(
    (await readdir(join(root, "apps", "api", "dist"))).filter((name) => name.endsWith(".pending")),
    [],
  );
});

test("an invalid revision never replaces the previous receipt", async () => {
  const root = await temporaryRoot();
  const path = receiptPath(root);
  await mkdir(join(root, "apps", "api", "dist"), { recursive: true });
  await writeFile(path, "old");
  await assert.rejects(publishBuildReceipt({ repoRoot: root, revision: "not-a-hash" }), /Invalid product revision/u);
  assert.equal(await readFile(path, "utf8"), "old");
});

test("a new build invalidates the prior receipt before output changes", async () => {
  const root = await gitRepository();
  await publishBuildReceipt({ repoRoot: root, revision: await computeProductRevision(root) });
  await beginBuild({ repoRoot: root });
  await assert.rejects(readFile(receiptPath(root)), /ENOENT/u);
  assert.match(await readFile(markerPath(root), "utf8"), /infinite-archive-build-in-progress-v1/u);
});

test("only the build that still owns the marker may publish", async () => {
  const root = await gitRepository();
  const revision = await computeProductRevision(root);
  const first = await beginBuild({ repoRoot: root });
  const second = await beginBuild({ repoRoot: root });
  assert.equal(await publishBuildReceipt({ repoRoot: root, revision, token: first }), false);
  await assert.rejects(readFile(receiptPath(root)), /ENOENT/u);
  assert.match(await readFile(markerPath(root), "utf8"), /infinite-archive-build-in-progress-v1/u);
  assert.equal(await publishBuildReceipt({ repoRoot: root, revision, token: second }), true);
  await assert.rejects(readFile(markerPath(root)), /ENOENT/u);
  assert.equal(JSON.parse(await readFile(receiptPath(root), "utf8")).revision, revision);
});

test("a build without Git clears its marker and publishes no receipt", async () => {
  const root = await temporaryRoot();
  assert.deepEqual(await runBuild({ repoRoot: root, run: async () => 0 }), {
    status: "published-without-receipt",
    code: 0,
  });
  await assert.rejects(readFile(receiptPath(root)), /ENOENT/u);
  await assert.rejects(readFile(markerPath(root)), /ENOENT/u);
});

test("a failed build leaves the marker and no completed receipt", async () => {
  const root = await gitRepository();
  const result = await runBuild({ repoRoot: root, run: async () => 1 });
  assert.deepEqual(result, { status: "failed", code: 1 });
  await assert.rejects(readFile(receiptPath(root)), /ENOENT/u);
  assert.match(await readFile(markerPath(root), "utf8"), /infinite-archive-build-in-progress-v1/u);
});

test("a successful unchanged build publishes, while a source change during the build does not", async () => {
  const root = await gitRepository();
  assert.deepEqual(await runBuild({ repoRoot: root, run: async () => 0 }), { status: "published", code: 0 });
  assert.equal(JSON.parse(await readFile(receiptPath(root), "utf8")).revision, await computeProductRevision(root));
  await assert.rejects(readFile(markerPath(root)), /ENOENT/u);

  const changed = await gitRepository();
  const changedResult = await runBuild({
    repoRoot: changed,
    run: async () => {
      await writeFile(join(changed, "apps", "web", "src", "main.ts"), "export const value = 9;\n");
      return 0;
    },
  });
  assert.deepEqual(changedResult, { status: "source-changed", code: 0 });
  await assert.rejects(readFile(receiptPath(changed)), /ENOENT/u);
  assert.match(await readFile(markerPath(changed), "utf8"), /infinite-archive-build-in-progress-v1/u);
});

test("an overlapping newer build supersedes the older publisher", async () => {
  const root = await gitRepository();
  let newerToken;
  const result = await runBuild({
    repoRoot: root,
    run: async () => {
      newerToken = await beginBuild({ repoRoot: root });
      return 0;
    },
  });
  assert.deepEqual(result, { status: "superseded", code: 0 });
  await assert.rejects(readFile(receiptPath(root)), /ENOENT/u);
  assert.equal(
    await publishBuildReceipt({ repoRoot: root, revision: await computeProductRevision(root), token: newerToken }),
    true,
  );
});

// The API recomputes the revision the build writes; drifting lists would leave the notice stuck pending.
test("the API status read hashes the same product paths as the build receipt", async () => {
  const source = await readFile(new URL("../apps/api/src/build-status.ts", import.meta.url), "utf8");
  const list = /const PRODUCT_PATHS = \[([^\]]*)\]/u.exec(source)?.[1] ?? "";
  assert.deepEqual(
    [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]),
    PRODUCT_PATHS,
  );
});
