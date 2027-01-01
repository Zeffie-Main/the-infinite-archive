import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function start(dataRoot: string) {
  const environment = { ...process.env, MTG_TOOL_DATA_ROOT: dataRoot, MTG_TOOL_PORT: "4399" };
  for (const name of [
    "MTG_TOOL_DATABASE_PATH",
    "MTG_TOOL_APPLICATION_SELECTION",
    "MTG_TOOL_MEDIA_PATH",
    "MTG_TOOL_FIRST_RUN",
  ])
    delete environment[name];
  return spawnSync(process.execPath, ["--import", "tsx", entry], {
    cwd: repoRoot,
    env: environment,
    windowsHide: true,
    encoding: "utf8",
    timeout: 30_000,
  });
}

it("refuses a relative MTG_TOOL_DATA_ROOT at startup and writes nothing", async () => {
  const result = start("relative-data-root");
  assert.equal(result.status, 1, result.stderr || result.stdout);
  expect(`${result.stderr}${result.stdout}`).toContain("MTG_TOOL_DATA_ROOT must be an absolute path");
  await expect(lstat(join(repoRoot, "relative-data-root"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a MTG_TOOL_DATA_ROOT whose parent is missing at startup and writes nothing", async () => {
  const parent = join(repoRoot, `missing-data-parent-${process.pid}`);
  const result = start(join(parent, "data"));
  assert.equal(result.status, 1, result.stderr || result.stdout);
  expect(`${result.stderr}${result.stdout}`).toContain("MTG_TOOL_DATA_ROOT parent directory does not exist");
  await expect(lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
});
