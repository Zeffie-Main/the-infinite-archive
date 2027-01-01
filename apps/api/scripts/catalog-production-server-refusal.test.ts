import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "@mtg-tool/data";
import { expect, it } from "vitest";
import { isCurrentControlFormat } from "../../../packages/data/scripts/catalog-production-application.js";

const server = fileURLToPath(new URL("./catalog-production-server.ts", import.meta.url));
const root = fileURLToPath(new URL("../../..", import.meta.url));
const refusal = "This store uses an older format. Create a new empty store and select that instead.";

function run(checkpoint: string, directory: string) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      server,
      checkpoint,
      "0".repeat(64),
      join(directory, "backups"),
      join(directory, "media"),
      "4329",
    ],
    {
      cwd: root,
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 60_000,
    },
  );
}

it("accepts only the current registered-deck control formats", () => {
  expect(isCurrentControlFormat("composition-compact-evidence-v2")).toBe(true);
  expect(isCurrentControlFormat("composition-named-collections-registered-decks-v1")).toBe(true);
  expect(isCurrentControlFormat("composition-facts-named-collections-registered-decks-v1")).toBe(true);
  for (const old of [
    "composition-v1",
    "composition-facts-v1",
    "composition-named-collections-v1",
    "composition-facts-named-collections-v1",
    "composition-named-collections-v2",
    "composition-compact-evidence-v3",
    null,
    undefined,
  ])
    expect(isCurrentControlFormat(old), String(old)).toBe(false);
});

it.skipIf(process.platform !== "win32")("refuses an old control format before checkpoint parsing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-server-refusal-"));
  try {
    const checkpoint = join(directory, "restoration.json");
    await writeFile(
      checkpoint,
      `${JSON.stringify({ controlFormat: "composition-facts-named-collections-v1", userFile: "user.sqlite" })}\n`,
    );
    const result = run(checkpoint, directory);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    expect(`${result.stderr}${result.stdout}`).toContain(refusal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32")(
  "refuses a current-format checkpoint whose store lacks the registered-deck facet",
  async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-server-refusal-"));
  try {
    const store = openDatabase(join(directory, "user.sqlite"));
    store.close();
    const checkpoint = join(directory, "restoration.json");
    await writeFile(
      checkpoint,
      `${JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1", userFile: "user.sqlite" })}\n`,
    );
    const result = run(checkpoint, directory);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    expect(`${result.stderr}${result.stdout}`).toContain(refusal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  },
);
