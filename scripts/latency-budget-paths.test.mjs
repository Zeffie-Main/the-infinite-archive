// #574 benchmark path contract: writes and reused handles stay inside the managed fixture root.
import assert from "node:assert/strict";
import { basename, dirname, resolve } from "node:path";
import { test } from "node:test";
import {
  assertStoredFixtureHandle,
  managedFixtureRoot,
  resolveManagedOutput,
} from "../apps/api/scripts/latency-budget-paths.mjs";

const projectRoot = process.platform === "win32" ? "C:\\repo" : "/repo";
const root = managedFixtureRoot(projectRoot);

test("accepts a relative path inside the managed fixture root and a label-derived default", () => {
  assert.equal(resolveManagedOutput(projectRoot, "report.json", "after"), resolve(root, "report.json"));
  const derived = resolveManagedOutput(projectRoot, undefined, "after");
  assert.equal(dirname(derived), root);
  assert.match(basename(derived), /^report-after-\d+\.json$/u);
});

test("refuses traversal and absolute paths outside the managed root", () => {
  for (const target of ["../outside.json", "../../outside.json", resolve(projectRoot, "..", "outside.json")]) {
    assert.throws(() => resolveManagedOutput(projectRoot, target, "after"), /inside the managed fixture root/u);
  }
  for (const label of ["../x", "..\\x", "a/b", "", "x".repeat(65)]) {
    assert.throws(() => resolveManagedOutput(projectRoot, undefined, label), /Label must be/u);
  }
});

test("validates a stored handle before it is opened", () => {
  const stored = assertStoredFixtureHandle(projectRoot, {
    root: resolve(root, "named"),
    checkpoint: resolve(root, "named", "restoration.json"),
    pin: "a".repeat(64),
  });
  assert.equal(stored.root, resolve(root, "named"));
  for (const handle of [
    {
      root: resolve(projectRoot, "outside"),
      checkpoint: resolve(projectRoot, "outside", "restoration.json"),
      pin: "a".repeat(64),
    },
    { root: resolve(root, "named"), checkpoint: resolve(root, "elsewhere.json"), pin: "a".repeat(64) },
    { root: resolve(root, "named"), checkpoint: resolve(root, "named", "restoration.json"), pin: "nope" },
  ]) {
    assert.throws(() => assertStoredFixtureHandle(projectRoot, handle));
  }
});
