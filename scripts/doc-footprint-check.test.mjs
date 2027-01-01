import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDocFootprint } from "./doc-footprint-check.mjs";

const check = (sizes = {}, text = "## 2026-11-28\n", entries = []) =>
  checkDocFootprint("unused", {
    files: Object.keys(sizes),
    readSize: async (file) => sizes[file],
    readText: async () => text,
    localEntries: async () => entries,
  });
test("clean tree and exception cap", async () => {
  assert.deepEqual(await check({ "docs/DECISIONS.md": 90000 }), { errors: [], notes: [] });
});
test("reports each footprint violation", async () => {
  const result = await check(
    { "docs/reports/a.txt": 1, "docs/2026-11-28.md": 1, "docs/large.md": 1000001, "docs/DECISIONS.md": 200001 },
    "## 2026-11-28\n## 2026-10-01\n",
  );
  for (const rule of [
    "Forbidden directory",
    "Dated filename",
    "Tree budget",
    "File cap: docs/large.md",
    "File cap: docs/DECISIONS.md",
    "Changelog:",
  ])
    assert.ok(
      result.errors.some((error) => error.includes(rule)),
      rule,
    );
});
test("missing and invalid dates fail", async () => {
  assert.equal((await check({}, "none")).errors.length, 1);
  assert.equal((await check({}, "## 2026-02-30")).errors.length, 1);
});
test("changelog tolerates 8 days and fails at 9", async () => {
  assert.equal((await check({}, "## 2026-12-09\n## 2026-12-01\n")).errors.length, 0);
  const result = await check({}, "## 2026-12-09\n## 2026-11-30\n");
  assert.deepEqual(result.errors, [
    "Changelog: 1 entries older than 8 days; oldest 2026-11-30. Trim to the newest 7 days (D118); git keeps them.",
  ]);
});
test("local stray is advisory", async () => {
  const result = await check({}, undefined, ["stray", "first-run-test", ".application-selection.json.managed-backups"]);
  assert.equal(result.errors.length, 0);
  assert.equal(result.notes.length, 1);
});
