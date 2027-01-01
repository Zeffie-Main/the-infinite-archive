import assert from "node:assert/strict";
import test from "node:test";
import { discoverTests, selectTests, windowsOnly } from "./test-tooling.mjs";

test("selection keeps new tooling tests by default and drops non-Windows files", () => {
  const files = [
    "scripts/new-thing.test.mjs",
    "scripts/verify.test.mjs",
    "scripts/runtime-job.test.mjs",
    "scripts/artifacts.mjs",
    "scripts/nested/deep.test.mjs",
    "apps/api/src/app.test.ts",
  ];
  assert.deepEqual(selectTests(files, "linux"), ["scripts/new-thing.test.mjs", "scripts/verify.test.mjs"]);
  assert.deepEqual(selectTests(files, "win32"), [
    "scripts/new-thing.test.mjs",
    "scripts/runtime-job.test.mjs",
    "scripts/verify.test.mjs",
  ]);
});

test("every named exclusion exists and discovery finds this file", async () => {
  const found = new Set(await discoverTests("win32"));
  for (const name of windowsOnly) assert.ok(found.has(name), `${name} is listed as Windows-only but does not exist`);
  assert.ok(found.has("scripts/test-tooling.test.mjs"));
});
