// Times the first binder open (#171) against the store from packages/data/scripts/first-open-perf-fixture.ts.
// Usage: node scripts/first-open-timing.mjs <fixture-parent> [--browser]   (needs SQLITE_USE_URI=1 and built shared/data/web)
// Starts its own API on a free port, never the normal app ports. The marker file is the verification stamp.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv[2]) throw new Error("Usage: node scripts/first-open-timing.mjs <fixture-parent> [--browser]");
const parent = resolve(process.argv[2]);
const withBrowser = process.argv.includes("--browser");
const browserOnly = process.argv.includes("--browser-only");
const handle = JSON.parse(readFileSync(join(parent, "handle.json"), "utf8"));
const markerPath = join(handle.root, "retirement-application", "components", "legacy-catalog.sqlite.verified.json");
const state = join(parent, "state");
mkdirSync(join(state, "backups"), { recursive: true });
mkdirSync(join(state, "media"), { recursive: true });
const loader = pathToFileURL(join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
const ms = (value) => Math.round(value);
const freePort = () =>
  new Promise((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

async function start() {
  const port = await freePort();
  assertSafe(port);
  const began = performance.now();
  const child = spawn(
    process.execPath,
    [
      "--import",
      loader,
      "apps/api/scripts/catalog-production-server.ts",
      handle.checkpoint,
      handle.pin,
      join(state, "backups"),
      join(state, "media"),
      String(port),
    ],
    { cwd: repoRoot, env: { ...process.env, SQLITE_USE_URI: "1" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const log = [];
  let ready;
  const readyAt = new Promise((done, fail) => {
    ready = done;
    child.on("exit", (code) => fail(new Error(`server exited ${code}\n${log.join("\n")}`)));
  });
  const onLine = (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/).filter(Boolean)) {
      const at = ms(performance.now() - began);
      log.push(`+${at}ms ${line}`);
      if (line.includes("is listening on")) ready(at);
    }
  };
  child.stdout.on("data", onLine);
  child.stderr.on("data", onLine);
  const listeningMs = await readyAt;
  return { port, child, log, listeningMs, base: `http://127.0.0.1:${port}`, stop: () => stop(child) };
}
function assertSafe(port) {
  if ([4310, 4311, 4312, 4313, 4314].includes(port)) throw new Error("Refusing a normal-app port");
}
function stop(child) {
  return new Promise((done) => {
    child.once("exit", () => done());
    child.kill();
  });
}
async function timedGet(server, path) {
  const began = performance.now();
  const response = await fetch(server.base + path);
  const body = await response.text();
  return { status: response.status, ms: ms(performance.now() - began), bytes: body.length, body };
}
async function binders(server) {
  const list = JSON.parse((await timedGet(server, "/api/collection/named/collections")).body);
  // Empty binders answer instantly and prove nothing: use only binders that hold lots.
  const ids = list.collections.filter((entry) => entry.totalLots > 100).map((entry) => entry.collectionId);
  if (ids.length < 5) throw new Error(`Need at least 5 binders with lots, found ${ids.length}`);
  return ids;
}
async function waitForMarker(seconds) {
  const began = performance.now();
  while (!existsSync(markerPath)) {
    if (performance.now() - began > seconds * 1000) return null;
    await new Promise((done) => setTimeout(done, 1000));
  }
  return ms(performance.now() - began);
}
const binderPath = (id) => `/api/collection/named/collections/${id}?offset=0&limit=60`;

const result = {};
let server;
if (!browserOnly) {
  // (a)+(b) no marker: startup verifies in full; the first binder request follows immediately.
  rmSync(markerPath, { force: true });
  server = await start();
  result.noMarker = { listeningMs: server.listeningMs };
  const ids = await binders(server);
  result.binders = ids.length;
  result.noMarker.firstBinder = (({ status, ms: took }) => ({ status, ms: took }))(
    await timedGet(server, binderPath(ids[0])),
  );
  result.noMarker.secondBinder = (({ status, ms: took }) => ({ status, ms: took }))(
    await timedGet(server, binderPath(ids[1])),
  );
  result.noMarker.markerAppearedAfterMs = await waitForMarker(300);
  if (result.noMarker.markerAppearedAfterMs === null)
    throw new Error("The first full verification never wrote the marker; the marker phase would be invalid");
  result.noMarker.log = server.log;
  await server.stop();

  // Marker present: startup trusts it, then re-verifies in the background (clearing it until done).
  server = await start();
  result.marker = { listeningMs: server.listeningMs };
  result.marker.firstBinder = (({ status, ms: took }) => ({ status, ms: took }))(
    await timedGet(server, binderPath(ids[0])),
  );
  result.marker.secondBinder = (({ status, ms: took }) => ({ status, ms: took }))(
    await timedGet(server, binderPath(ids[1])),
  );
  // (c) a save, then the first binder open.
  const token = JSON.parse((await timedGet(server, "/api/health")).body).writeToken;
  const detail = JSON.parse((await timedGet(server, binderPath(ids[2]).split("?")[0])).body);
  const name = detail.displayName ?? detail.collection?.displayName;
  const rename = await fetch(`${server.base}/api/collection/named/collections/${ids[2]}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: server.base, "x-mtg-tool-write-token": token },
    body: JSON.stringify({ displayName: `${name} x`, expectedDisplayName: name }),
  });
  result.marker.saveStatus = rename.status;
  if (!rename.ok) result.marker.saveBody = await rename.text();
  result.marker.firstBinderAfterSave = (({ status, ms: took }) => ({ status, ms: took }))(
    await timedGet(server, binderPath(ids[3])),
  );
  result.marker.nextBinderAfterSave = (({ status, ms: took }) => ({ status, ms: took }))(
    await timedGet(server, binderPath(ids[4])),
  );
  result.marker.log = server.log;
  await server.stop();

  console.log(JSON.stringify(result, null, 2));
}
if (withBrowser || browserOnly) {
  const { chromium } = await import("@playwright/test");
  server = await start();
  const ids = await binders(server);
  const browser = await chromium.launch({ channel: "chromium" });
  const page = await browser.newPage();
  const began = performance.now();
  await page.goto(`${server.base}/#collection/named/${ids[0]}`);
  // Synthetic cards have no offline art, so the first card name in the contents is the "first card" signal.
  const shown = await page
    .locator('[aria-label="Collection contents"]')
    .getByText(/Fixture Dawn/)
    .first()
    .waitFor({ state: "visible", timeout: 120_000 })
    .then(
      () => true,
      () => false,
    );
  result.browser = { shown, timeToFirstCardMs: ms(performance.now() - began) };
  await page.screenshot({ path: join(parent, "first-open.png") });
  await browser.close();
  console.log(JSON.stringify({ browser: result.browser, log: server.log }, null, 2));
  await server.stop();
}
