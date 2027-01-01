import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeApplicationSelection } from "./application-selection.mjs";
import { planLaunch } from "./start-api.mjs";

const script = fileURLToPath(new URL("./start-api.mjs", import.meta.url));

// Only invalid values: a valid one would start a real server.
for (const value of ["abc", "0", "65536", "4311abc", "1e3", "0x10FF", " 4310 ", "4310.0", "-1", ""])
  test(`MTG_TOOL_PORT=${JSON.stringify(value)} stops before starting`, () => {
    const run = spawnSync(process.execPath, [script], {
      env: { ...process.env, MTG_TOOL_PORT: value },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /MTG_TOOL_PORT must be an integer from 1 to 65535/u);
  });

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "mtg-start-api-plan-"));
  roots.push(root);
  return root;
}

test("no selection enters first run and serves the legacy index", async () => {
  const repoRoot = await repository();
  const plan = await planLaunch({ repoRoot, environment: {}, port: 4310, development: true });
  assert.equal(plan.firstRun, true);
  assert.equal(plan.environment.MTG_TOOL_FIRST_RUN, "1");
  assert.equal(plan.environment.SQLITE_USE_URI, undefined);
  assert.match(plan.argumentsForServer.at(-1), /apps[\\/]api[\\/]src[\\/]index\.ts$/u);
});

test("an existing selection never enters first run and serves that store", async () => {
  const repoRoot = await repository();
  const store = join(repoRoot, "store");
  await mkdir(store);
  const checkpoint = join(store, "initialization.json");
  await writeFile(
    checkpoint,
    JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1" }),
  );
  const backupDirectory = join(store, "backups");
  const mediaDirectory = join(store, "media");
  await mkdir(backupDirectory);
  await mkdir(mediaDirectory);
  const environment = {};
  await writeApplicationSelection(
    repoRoot,
    {
      format: "mtg-tool-application-selection-v1",
      checkpoint: {
        path: checkpoint,
        sha256: createHash("sha256")
          .update(await readFile(checkpoint))
          .digest("hex"),
      },
      backupDirectory,
      mediaDirectory,
    },
    environment,
  );
  const plan = await planLaunch({ repoRoot, environment, port: 4310, development: true });
  assert.equal(plan.firstRun, false);
  assert.equal(plan.environment.MTG_TOOL_FIRST_RUN, undefined);
  assert.equal(plan.environment.SQLITE_USE_URI, "1");
  assert.equal(plan.environment.MTG_TOOL_SELECTED_PRODUCTION, "0");
  assert.match(plan.argumentsForServer.join(" "), /catalog-production-server\.ts/u);
  assert.doesNotMatch(plan.argumentsForServer.join(" "), /apps[\\/]api[\\/]src[\\/]index\.ts/u);

  // The selected production launch (not the watcher) is the one reporting the
  // completed build; the watched dev launch above stays quiet.
  const production = await planLaunch({ repoRoot, environment, port: 4310, development: false });
  assert.equal(production.environment.MTG_TOOL_SELECTED_PRODUCTION, "1");
  assert.equal(production.environment.SQLITE_USE_URI, "1");
  assert.match(production.argumentsForServer.join(" "), /catalog-production-server\.ts/u);
  assert.doesNotMatch(production.argumentsForServer.join(" "), /watch/u);
});

test("an explicit database path keeps combined storage and never enters first run", async () => {
  const repoRoot = await repository();
  const plan = await planLaunch({
    repoRoot,
    environment: { MTG_TOOL_DATABASE_PATH: join(repoRoot, "combined.sqlite") },
    port: 4310,
    development: false,
  });
  assert.equal(plan.firstRun, false);
  assert.equal(plan.environment.MTG_TOOL_FIRST_RUN, undefined);
  assert.match(plan.argumentsForServer.at(-1), /apps[\\/]api[\\/]dist[\\/]index\.js$/u);
});
