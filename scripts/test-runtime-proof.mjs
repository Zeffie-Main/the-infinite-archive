// Main-owned DESKTOP-01 deployment evidence. Inputs are strictly authored; no live selection.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";

const [bundleText, inputText, outputText, ...extra] = process.argv.slice(2);
assert(
  bundleText && inputText && outputText && !extra.length,
  "Expected bundle, authored input, absent report directory",
);
const bundle = resolve(bundleText),
  input = JSON.parse(await readFile(inputText, "utf8")),
  output = resolve(outputText);
const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(checkout, ".git")) && process.env.ARCHIVE_ARTIFACT_CHILD !== process.argv[1]) {
  const { runManagedProducer } = await import("./artifact-run.mjs");
  process.exit(
    await runManagedProducer({
      path: output,
      kind: "runtime-proof",
      group: "runtime-rehearsal",
      dependencies: [bundle, input.root],
    }),
  );
}
assert.equal(input.format, "archive-authored-runtime-input-v1");
assert(resolve(input.root).includes(`${sep}.local${sep}named-collection-api${sep}`), "Authored fixture root required");
assert.equal(resolve(input.checkpoint), join(resolve(input.root), "named-upgrade/restoration.json"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(hash(await readFile(input.checkpoint)), input.pin);
const manifest = JSON.parse(await readFile(join(bundle, "runtime-proof.json"), "utf8"));
assert.equal(manifest.format, "archive-runtime-proof-v1");
for (const item of manifest.files) {
  const path = resolve(bundle, item.path);
  assert(path.startsWith(bundle + sep), "Manifest escape refused");
  assert.equal(hash(await readFile(path)), item.sha256, `Bundle input changed: ${item.path}`);
}
await mkdir(output); // Retain all partial evidence, never overwrite.
const state = join(output, "separate-user-state");
await mkdir(state);
const port = 4325,
  base = `http://127.0.0.1:${port}`;
const report = {
  format: "archive-runtime-rehearsal-v1",
  status: "running",
  bundleBytes: manifest.totalBytes,
  runs: [],
  network: "browser non-loopback blocked; no source or maintenance configured",
  coldOsCache: false,
  installer: false,
  personalAcceptance: false,
};
const preserve = () => writeFile(join(output, "progress.json"), JSON.stringify(report, null, 2) + "\n");
const get = async (path) => {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200, path);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
};
let child, browser;
try {
  // Fail before launch when this fixed owned proof port is occupied.
  const net = await import("node:net");
  const reservation = net.createServer();
  await new Promise((done, reject) => reservation.once("error", reject).listen(port, "127.0.0.1", done));
  await new Promise((done) => reservation.close(done));
  let created, tokenBefore;
  const observations = [];
  for (let index = 0; index < 2; index++) {
    const owner = randomUUID(),
      started = performance.now();
    // PATH cannot find global Node/pnpm; no NODE_PATH/NODE_OPTIONS or loader.
    const env = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: state,
      TMP: state,
      LOCALAPPDATA: state,
      APPDATA: state,
      USERPROFILE: state,
      PATH: [
        join(process.env.SystemRoot, "System32"),
        join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0"),
      ].join(";"),
      SQLITE_USE_URI: "1",
      MTG_RUNTIME_OWNER: owner,
    };
    child = spawn(
      join(bundle, "runtime/node.exe"),
      [
        join(bundle, "apps/api/scripts/catalog-production-server.js"),
        input.checkpoint,
        input.pin,
        join(state, "backups"),
        join(state, "media"),
        String(port),
      ],
      { cwd: state, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    const logs = [];
    child.stdout.on("data", (bytes) => logs.push(bytes.toString()));
    child.stderr.on("data", (bytes) => logs.push(bytes.toString()));
    const exit = new Promise((done, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => done({ code, signal }));
    });
    const ready = await Promise.race([
      new Promise((done) =>
        child.on("message", (message) => {
          if (
            message?.format === "archive-owned-runtime-v1" &&
            message.owner === owner &&
            message.status === "ready" &&
            message.port === port
          )
            done(message);
        }),
      ),
      exit.then((value) => {
        throw new Error(`Runtime exited before readiness: ${JSON.stringify(value)}\n${logs.join("")}`);
      }),
      delay(120000, undefined, { ref: false }).then(() => {
        throw new Error("Authored runtime readiness timeout");
      }),
    ]);
    assert.equal(resolve(ready.runtime.executable), join(bundle, "runtime/node.exe"));
    assert.equal(resolve(ready.runtime.cwd), state);
    const healthy = await get("/api/health");
    const startupHttpMs = performance.now() - started;
    assert.equal(healthy.status, "ok");
    assert.equal(healthy.catalogAvailability, "healthy");
    if (tokenBefore) assert.notEqual(healthy.writeToken, tokenBefore, "Runtime token must rotate on reopen");
    tokenBefore = healthy.writeToken;
    const searchStart = performance.now();
    const search = await get("/api/cards/search?q=Fixture");
    assert(search.matches.length > 0, "Actual local search must return authored cards");
    const firstSearchMs = performance.now() - searchStart;
    const ownership = await get("/api/physical/locations");
    observations.push(hash(JSON.stringify(ownership)));
    const directory = await get("/api/decks");
    if (index === 0) {
      const denied = await fetch(base + "/api/decks", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://example.invalid" },
        body: JSON.stringify({ title: "Denied authored write" }),
      });
      assert.equal(denied.status, 403);
      const response = await fetch(base + "/api/decks", {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "x-mtg-tool-write-token": healthy.writeToken },
        body: JSON.stringify({
          title: "DESKTOP-01 authored persisted deck",
          expectedCatalogReview: directory.catalogReview,
        }),
      });
      assert.equal(response.status, 201, await response.clone().text());
      created = (await response.json()).document;
      const backupStarted = await fetch(base + "/api/system/backup", {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "x-mtg-tool-write-token": healthy.writeToken },
        body: "{}",
      });
      assert.equal(backupStarted.status, 202);
      const backupDeadline = performance.now() + 30000;
      let backup;
      do {
        backup = (await get("/api/system/backup/status")).backup;
        if (backup.state !== "running") break;
        await delay(50);
      } while (performance.now() < backupDeadline);
      assert.equal(backup.state, "succeeded", JSON.stringify(backup));
      report.backup = backup;
      browser = await chromium.launch({ channel: "chromium" });
      const context = await browser.newContext({ viewport: { width: 1280, height: 844 } });
      let writes = 0,
        external = 0;
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin !== base) {
          external++;
          return route.abort();
        }
        if (route.request().method() !== "GET") {
          writes++;
          return route.abort();
        }
        return route.continue();
      });
      const page = await context.newPage();
      const paintStart = performance.now();
      await page.goto(base + "/#decks/" + created.deckId);
      await expect(page.getByRole("button", { name: "Copy / Export", exact: true })).toBeVisible();
      const deckInteractiveMs = performance.now() - paintStart;
      assert.equal(writes, 0);
      report.browser = {
        deckInteractiveMs,
        writes,
        blockedExternalRequests: external,
        source: "packaged web assets; development Chromium outside runtime footprint",
      };
      await browser.close();
      browser = undefined;
    } else assert.deepEqual((await get("/api/decks/" + created.deckId)).document, created);
    // Wrong lifecycle owner cannot close it. Genuine owner drains stores and releases process.
    child.send({ format: "archive-owned-runtime-control-v1", owner: "wrong-owner", action: "close" });
    await delay(30);
    assert.equal((await get("/api/health")).status, "ok");
    const closing = performance.now();
    child.send({ format: "archive-owned-runtime-control-v1", owner, action: "close" });
    const ended = await Promise.race([
      exit,
      delay(10000, undefined, { ref: false }).then(() => {
        throw new Error("Graceful close timeout");
      }),
    ]);
    assert.equal(ended.code, 0);
    assert.equal(ended.signal, null);
    report.runs.push({
      index,
      freshProcess: true,
      startupHttpMs,
      childReady: ready,
      firstSearchMs,
      closeMs: performance.now() - closing,
      exit: ended,
    });
    await writeFile(join(output, `run-${index}.log`), logs.join(""), { flag: "wx" });
    child = undefined;
    for (const entry of await readdir(join(input.root, "named-upgrade")))
      assert(!entry.endsWith("-journal"), "No retained rollback journal after close");
    await preserve();
  }
  assert.equal(observations[0], observations[1], "Deck creation/reopen must not alter copy ownership");
  assert.equal(hash(await readFile(input.checkpoint)), input.pin);
  report.status = "pass";
  report.proofs = {
    entry: "catalog-production-server.js",
    globalNodeOrPnpm: false,
    sourceLoader: false,
    retainedDeck: true,
    copyOwnershipUnchanged: true,
    gracefulCloseAndReopen: true,
    wrongOwnerRefused: true,
    checkpointUnchanged: true,
    bundlesNativeSqliteAndGuard: true,
  };
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(
    JSON.stringify({
      status: report.status,
      freshProcesses: report.runs.length,
      firstSearchMs: report.runs.map((run) => run.firstSearchMs),
      bytes: report.bundleBytes,
    }),
  );
} catch (error) {
  report.status = "failed";
  report.error = error.stack;
  await preserve();
  throw error;
} finally {
  await browser?.close();
  if (child && child.exitCode === null) {
    child.kill();
  }
}
