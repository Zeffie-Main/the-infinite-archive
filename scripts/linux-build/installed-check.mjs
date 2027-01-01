// Runs inside the Linux check container as the normal checker user.
// It starts the AppImage under Xvfb, exercises the installed behaviours and
// writes one JSON result file for the host script to print and report.
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (typeof process.getuid === "function" && process.getuid() === 0) {
  console.error("linux-installed-check must run as a normal user, not root.");
  process.exit(2);
}

const APPIMAGE_PATH = "/app/The-Infinite-Archive.AppImage";
const DATA_ROOT = "/data";
const READONLY_ROOT = "/readonly";
const OUTPUT_DIR = "/out";
const XVFB_BINARY = "/usr/bin/Xvfb";
const XDOTOOL_BINARY = "/usr/bin/xdotool";
const IMPORT_BINARY = "/usr/bin/import";
const RESULT_PATH = join(OUTPUT_DIR, "linux-result.json");
const HOME = "/home/checker";
const DISPLAY = ":99";
const WORK = "/tmp/linux-installed-check";
const APP_DIR = join(WORK, "squashfs-root");
const REPO_DIR = process.env.MTG_REPO_DIR ?? "";
const DECK_TITLE = "Linux check deck";
const SCREENSHOT_NAME = "readonly-folder.png";
const EXPECTED_CASES = [
  "first-start",
  "smoke",
  "deck-kept-1",
  "card-update",
  "clean-stop",
  "second-start",
  "second-copy",
  "sidecar-killed",
  "read-only-folder",
];
const LIMITS = {
  extractMs: 180_000,
  firstStartMs: 300_000,
  smokeMs: 180_000,
  updateMs: 480_000,
  secondStartMs: 120_000,
  secondCopyMs: 30_000,
  noticeMs: 15_000,
  closeMs: 15_000,
  readonlyMs: 20_000,
  globalMs: 22 * 60_000,
};

const results = [];
let appVersion = null;
let xvfb = null;
let setupError = null;
const state = {
  origin: null,
  child: null,
  firstSeconds: null,
  deckId: null,
  firstCleanStop: false,
  secondChild: null,
  secondOrigin: null,
};

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function oneLine(value, limit = 600) {
  return String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, limit);
}

function childEnded(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function tailText(path, limit = 800) {
  const text = readText(path);
  return oneLine(text.slice(-limit), limit);
}

function desktopLogFile(dataRoot) {
  return join(dataRoot, "logs", "desktop.log");
}

function logSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function readLogSince(path, offset) {
  try {
    const buffer = readFileSync(path);
    return buffer.subarray(Math.min(offset, buffer.length)).toString("utf8");
  } catch {
    return "";
  }
}

function runCommand(command, args, { cwd, env = process.env, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, error });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr, timedOut, error });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function runLogged(command, args, { cwd, env = process.env, timeoutMs = 30_000, logPath }) {
  return new Promise((resolve) => {
    const fd = openSync(logPath, "w");
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ["ignore", fd, fd], windowsHide: true });
    } catch (error) {
      closeSync(fd);
      resolve({ code: null, signal: null, timedOut: false, error });
      return;
    }
    closeSync(fd);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, timedOut, error });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut });
    });
  });
}

function waitForExit(child, timeoutMs) {
  if (childEnded(child)) {
    return Promise.resolve({ exited: true, code: child.exitCode, signal: child.signalCode, timedOut: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    child.once("exit", (code, signal) => finish({ exited: true, code, signal, timedOut: false }));
    const timer = setTimeout(() => finish({ exited: false, code: null, signal: null, timedOut: true }), timeoutMs);
    timer.unref();
  });
}

function processRecords() {
  const records = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let cmd = "";
    let stateCode = "";
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      stateCode = stat.slice(close + 2).split(" ")[0] ?? "";
      cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
    } catch {
      continue;
    }
    if (
      cmd.includes(APP_DIR) ||
      cmd.includes("the-infinite-archive") ||
      cmd.includes("catalog-production-server.js") ||
      cmd.includes("resources/bundle/runtime/node")
    ) {
      records.push({ pid, state: stateCode, cmd, alive: stateCode !== "Z" && stateCode !== "X" });
    }
  }
  return records;
}

function appProcesses() {
  return processRecords().filter((record) => record.alive);
}

function zombieAppProcesses() {
  return processRecords().filter((record) => record.state === "Z");
}

function pidAlive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const stateCode = stat.slice(close + 2).split(" ")[0] ?? "";
    return stateCode !== "Z" && stateCode !== "X";
  } catch {
    return false;
  }
}

function killAppProcesses() {
  for (const record of processRecords()) {
    if (!record.alive) continue;
    try {
      process.kill(record.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

async function waitGone(timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (appProcesses().length === 0) return { gone: true, ms: Date.now() - started };
    await delay(200);
  }
  return { gone: appProcesses().length === 0, ms: Date.now() - started };
}

function xdotool(args) {
  return spawnSync(XDOTOOL_BINARY, args, {
    env: { ...process.env, HOME, DISPLAY },
    encoding: "utf8",
    timeout: 5_000,
  });
}

function visibleWindowIds() {
  const result = xdotool(["search", "--onlyvisible", "--name", "."]);
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function visibleWindows() {
  return visibleWindowIds().map((id) => ({
    id,
    title: (xdotool(["getwindowname", id]).stdout ?? "").trim(),
  }));
}

function clickMainWindowClose() {
  const windows = visibleWindows();
  const target = windows.find((window) => window.title === "The Infinite Archive");
  if (!target) {
    throw new Error(
      `No visible window titled "The Infinite Archive"; visible: ${windows.map((w) => w.title).join(", ") || "none"}`,
    );
  }
  const geometryResult = xdotool(["getwindowgeometry", "--shell", target.id]);
  if (geometryResult.status !== 0) throw new Error("Could not read the window geometry");
  const values = {};
  for (const line of geometryResult.stdout.split(/\r?\n/u)) {
    const [key, value] = line.split("=");
    if (key) values[key] = Number(value);
  }
  if (![values.X, values.Y, values.WIDTH, values.HEIGHT].every(Number.isFinite)) {
    throw new Error("Invalid window geometry");
  }
  // The frameless window draws its own close control at the title bar's right edge.
  const x = values.X + values.WIDTH - 28;
  const y = values.Y + 18;
  const clicked = xdotool(["mousemove", String(x), String(y), "click", "1"]);
  if (clicked.status !== 0) throw new Error("xdotool could not click the close control");
  return { windowId: target.id, x, y, width: values.WIDTH, height: values.HEIGHT };
}

function launchApp(dataRoot, logPath) {
  mkdirSync(WORK, { recursive: true });
  const fd = openSync(logPath, "w");
  let child;
  try {
    child = spawn(join(APP_DIR, "AppRun"), [], {
      cwd: HOME,
      env: {
        ...process.env,
        HOME,
        DISPLAY,
        LANG: "C.UTF-8",
        MTG_TOOL_DATA_ROOT: dataRoot,
      },
      stdio: ["ignore", fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  return child;
}

function readOrigin(dataRoot) {
  try {
    const record = JSON.parse(readFileSync(join(dataRoot, "app-origin.json"), "utf8"));
    return typeof record?.origin === "string" ? record.origin : null;
  } catch {
    return null;
  }
}

async function cardSearchAnswers(origin, query = "lightning+bolt") {
  try {
    const response = await fetch(`${origin}/api/cards/search?q=${query}&limit=2`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return false;
    return (await response.text()).includes("Lightning Bolt");
  } catch {
    return false;
  }
}

async function waitReady(dataRoot, child, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (childEnded(child)) {
      throw new Error(
        `app exited (code ${child.exitCode ?? "none"}, signal ${child.signalCode ?? "none"}) before ready; ${tailText(
          desktopLogFile(dataRoot),
        )}`,
      );
    }
    const origin = readOrigin(dataRoot);
    if (origin && (await cardSearchAnswers(origin))) {
      const ms = Date.now() - started;
      return { origin, ms, seconds: ms / 1000 };
    }
    await delay(250);
  }
  throw new Error(`not ready within ${round(timeoutMs / 1000)}s; last log: ${tailText(desktopLogFile(dataRoot))}`);
}

async function ensureXvfb() {
  mkdirSync(WORK, { recursive: true });
  if (xvfb && !childEnded(xvfb) && existsSync("/tmp/.X11-unix/X99")) return;
  xvfb = spawn(XVFB_BINARY, [DISPLAY, "-screen", "0", "1400x900x24"], {
    env: { ...process.env, HOME },
    stdio: "ignore",
  });
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    if (childEnded(xvfb)) throw new Error(`Xvfb exited (code ${xvfb.exitCode ?? "none"})`);
    if (existsSync("/tmp/.X11-unix/X99")) return;
    await delay(100);
  }
  throw new Error("Xvfb did not become ready within 10s");
}

async function extractApp() {
  mkdirSync(WORK, { recursive: true });
  const result = await runLogged(APPIMAGE_PATH, ["--appimage-extract"], {
    cwd: WORK,
    env: { ...process.env, HOME, DISPLAY },
    timeoutMs: LIMITS.extractMs,
    logPath: join(WORK, "extract.log"),
  });
  if (result.timedOut || result.code !== 0 || !existsSync(join(APP_DIR, "AppRun"))) {
    throw new Error(
      `AppImage extraction failed (exit ${result.code ?? "none"}${result.timedOut ? ", timeout" : ""}): ${tailText(
        join(WORK, "extract.log"),
        400,
      )}`,
    );
  }
}

function readAppVersion() {
  try {
    const buffer = readFileSync(join(APP_DIR, "resources", "app.asar"));
    const headerPickleSize = buffer.readUInt32LE(4);
    const headerStringSize = buffer.readUInt32LE(12);
    const header = JSON.parse(buffer.subarray(16, 16 + headerStringSize).toString("utf8"));
    const entry = header.files?.["package.json"];
    if (!entry) return null;
    const start = 8 + headerPickleSize + Number(entry.offset);
    const manifest = JSON.parse(buffer.subarray(start, start + entry.size).toString("utf8"));
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

async function setup() {
  await ensureXvfb();
  await extractApp();
  appVersion = readAppVersion();
}

function requireSetup() {
  if (setupError) throw new Error(`setup failed: ${setupError.message}`);
}

async function runCase(name, action) {
  const started = Date.now();
  let record;
  try {
    requireSetup();
    const outcome = await action();
    const seconds = outcome.seconds ?? (Date.now() - started) / 1000;
    record = {
      name,
      status: outcome.ok ? "PASS" : "FAIL",
      ok: outcome.ok === true,
      seconds: round(seconds),
      detail: oneLine(outcome.detail),
      values: outcome.values ?? {},
    };
  } catch (error) {
    record = {
      name,
      status: "FAIL",
      ok: false,
      seconds: round((Date.now() - started) / 1000),
      detail: oneLine(error instanceof Error ? error.message : String(error)),
      values: { error: oneLine(error instanceof Error ? error.message : String(error), 1000) },
    };
  }
  results.push(record);
  return record;
}

function record(name, ok, detail, values = {}, seconds) {
  return { ok, detail, values, ...(seconds === undefined ? {} : { seconds }) };
}

async function firstStartCase() {
  if (existsSync(DATA_ROOT)) {
    const existing = readdirSync(DATA_ROOT);
    if (existing.length > 0) throw new Error(`data volume is not empty: ${existing.join(", ")}`);
  }
  await rm(join(DATA_ROOT, "app-origin.json"), { force: true });
  const logPath = join(WORK, "first-start.log");
  const child = launchApp(DATA_ROOT, logPath);
  state.child = child;
  const ready = await waitReady(DATA_ROOT, child, LIMITS.firstStartMs);
  state.origin = ready.origin;
  state.firstSeconds = ready.seconds;
  return record(
    "first-start",
    true,
    `ready in ${round(ready.seconds)}s at ${ready.origin}`,
    { seconds: round(ready.seconds), milliseconds: ready.ms, origin: ready.origin },
    ready.seconds,
  );
}

function smokeCheckStatus(check) {
  if (check.level === "warn") return "skipped";
  // The browser pass reports "no binders/decks to open" as a pass; without the
  // user's own collection data that check did not run, so report it as skipped.
  if (check.level === "pass" && /^no (?:binders|decks) to open$/u.test(String(check.message ?? ""))) return "skipped";
  return check.level;
}

function readSmokeChecks(result) {
  const checks = Array.isArray(result?.checks) ? result.checks : [];
  const withStatus = checks.map((check) => ({ ...check, status: smokeCheckStatus(check) }));
  const passed = withStatus.filter((check) => check.status === "pass");
  const skipped = withStatus.filter((check) => check.status === "skipped");
  const failed = withStatus.filter((check) => check.status === "fail");
  return { checks: withStatus, passed, skipped, failed };
}

async function smokeCase() {
  if (!state.origin || !state.child || childEnded(state.child)) {
    throw new Error("the app started by first-start is not running");
  }
  if (!REPO_DIR || !existsSync(join(REPO_DIR, "scripts", "live-smoke.mjs"))) {
    throw new Error(`live-smoke repository is not mounted (MTG_REPO_DIR=${REPO_DIR || "unset"})`);
  }
  const pnpm = await runCommand("readlink", ["-f", "/usr/local/bin/pnpm"], { timeoutMs: 5_000 });
  const pnpmEntry = pnpm.code === 0 ? pnpm.stdout.trim() : "/usr/local/lib/node_modules/pnpm/bin/pnpm.mjs";
  const logPath = join(WORK, "live-smoke.log");
  const started = Date.now();
  const run = await runLogged(process.execPath, ["scripts/live-smoke.mjs", "--url", state.origin], {
    cwd: REPO_DIR,
    env: {
      ...process.env,
      HOME,
      DISPLAY,
      MTG_TOOL_DATA_ROOT: DATA_ROOT,
      npm_execpath: pnpmEntry,
      pnpm_config_verify_deps_before_run: "warn",
    },
    timeoutMs: LIMITS.smokeMs,
    logPath,
  });
  const resultPath = join(REPO_DIR, ".local", "smoke", "live-latest.json");
  let result = null;
  let parseProblem = "";
  try {
    result = JSON.parse(readFileSync(resultPath, "utf8"));
  } catch (error) {
    parseProblem = error instanceof Error ? error.message : String(error);
  }
  const seconds = (Date.now() - started) / 1000;
  if (!result) {
    throw new Error(
      `live-smoke wrote no readable result (${parseProblem}; exit ${run.code ?? "none"}${
        run.timedOut ? ", timeout" : ""
      }): ${tailText(logPath, 400)}`,
    );
  }
  const { checks, passed, skipped, failed } = readSmokeChecks(result);
  const skipNames = skipped.map((check) => check.name);
  const ok = run.code === 0 && !run.timedOut && result.result === "pass" && failed.length === 0 && passed.length > 0;
  const firstFailure = failed[0];
  const detail = `${passed.length} pass, ${skipped.length} skipped, ${failed.length} fail in ${round(
    Number(result.durationMs ?? 0) / 1000,
  )}s${firstFailure ? `; first failure: ${firstFailure.name}: ${firstFailure.message}` : ""}${
    skipNames.length ? `; skipped: ${skipNames.join(", ")}` : ""
  }`;
  return record(
    "smoke",
    ok,
    detail,
    {
      totals: { pass: passed.length, skipped: skipped.length, fail: failed.length },
      durationMs: result.durationMs ?? null,
      result: result.result ?? null,
      exitCode: run.code,
      skippedChecks: skipped.map((check) => ({ name: check.name, message: check.message ?? "" })),
      checks: checks.map((check) => ({
        name: check.name,
        status: check.status,
        message: check.message ?? "",
      })),
    },
    seconds,
  );
}

async function deckKeptCase() {
  if (!state.origin || !state.child || childEnded(state.child)) {
    throw new Error("the app started by first-start is not running");
  }
  const healthResponse = await fetch(`${state.origin}/api/health`, { signal: AbortSignal.timeout(10_000) });
  if (!healthResponse.ok) throw new Error(`GET /api/health answered HTTP ${healthResponse.status}`);
  const health = await healthResponse.json();
  if (typeof health.writeToken !== "string" || health.writeToken === "") {
    throw new Error("GET /api/health did not return a write token");
  }
  const listResponse = await fetch(`${state.origin}/api/decks`, { signal: AbortSignal.timeout(10_000) });
  if (!listResponse.ok) throw new Error(`GET /api/decks answered HTTP ${listResponse.status}`);
  const list = await listResponse.json();
  if (!list || typeof list !== "object" || list.catalogReview === undefined) {
    throw new Error("GET /api/decks did not return catalogReview");
  }
  const createResponse = await fetch(`${state.origin}/api/decks`, {
    method: "POST",
    headers: {
      origin: state.origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": health.writeToken,
    },
    body: JSON.stringify({ title: DECK_TITLE, expectedCatalogReview: list.catalogReview }),
    signal: AbortSignal.timeout(10_000),
  });
  const bodyText = await createResponse.text();
  if (createResponse.status !== 201) {
    throw new Error(`POST /api/decks answered HTTP ${createResponse.status}: ${oneLine(bodyText, 300)}`);
  }
  let created = null;
  try {
    created = JSON.parse(bodyText);
  } catch {
    // The list lookup below still identifies the deck.
  }
  const createdDeck = created?.deck ?? created;
  state.deckId = createdDeck?.deckId ?? createdDeck?.id ?? null;
  const afterResponse = await fetch(`${state.origin}/api/decks`, { signal: AbortSignal.timeout(10_000) });
  const after = afterResponse.ok ? await afterResponse.json() : null;
  const kept = (after?.decks ?? []).find((deck) =>
    state.deckId ? deck.deckId === state.deckId : deck.title === DECK_TITLE,
  );
  const deckId = state.deckId ?? kept?.deckId ?? null;
  if (!kept) throw new Error("the created deck is not in GET /api/decks");
  state.deckId = deckId;
  return record("deck-kept-1", true, `created deck "${DECK_TITLE}" (${deckId ?? "no deckId shown"}) with HTTP 201`, {
    title: DECK_TITLE,
    deckId,
    status: createResponse.status,
    kept: true,
  });
}

async function cardUpdateCase() {
  if (!state.origin || !state.child || childEnded(state.child)) {
    throw new Error("the app started by first-start is not running");
  }
  const { origin } = state;
  const started = Date.now();
  let asked = false;
  let refresh = {};
  while (Date.now() - started < LIMITS.updateMs) {
    const response = await fetch(`${origin}/api/catalog/status`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GET /api/catalog/status answered HTTP ${response.status}`);
    refresh = (await response.json()).refresh ?? {};
    if (refresh.state === "succeeded" || refresh.state === "failed") break;
    // The app starts an update by itself soon after a first start; ask for one only if it has not.
    if (refresh.state === "idle" && !asked && Date.now() - started > 60_000) {
      asked = true;
      const { writeToken } = await (await fetch(`${origin}/api/health`)).json();
      const request = await fetch(`${origin}/api/catalog/refresh`, {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-mtg-tool-write-token": writeToken },
        body: "{}",
      });
      if (request.status !== 202) throw new Error(`POST /api/catalog/refresh answered HTTP ${request.status}`);
    }
    await delay(2_000);
  }
  const seconds = round((Date.now() - started) / 1000);
  return record(
    "card-update",
    refresh.state === "succeeded",
    `card update ${refresh.state ?? "unknown"} after ${seconds}s${refresh.error ? `: ${refresh.error}` : ""}`,
    { seconds, asked, state: refresh.state ?? null, error: refresh.error ?? null },
  );
}

async function cleanStopCase() {
  if (!state.child || childEnded(state.child)) {
    throw new Error("the app started by first-start is not running");
  }
  const click = clickMainWindowClose();
  const stopped = await waitGone(LIMITS.closeMs);
  state.firstCleanStop = stopped.gone;
  const zombies = zombieAppProcesses().length;
  if (!stopped.gone) {
    const leftover = appProcesses().map((process) => `${process.pid}:${process.state}:${process.cmd.slice(0, 80)}`);
    return record("clean-stop", false, `processes left after ${round(stopped.ms / 1000)}s: ${leftover.join(" | ")}`, {
      stopSeconds: round(stopped.ms / 1000),
      click,
      leftover,
      zombies,
    });
  }
  state.origin = null;
  state.child = null;
  return record(
    "clean-stop",
    true,
    `window close clicked at ${click.x},${click.y}; 0 app/sidecar processes left in ${round(stopped.ms / 1000)}s${
      zombies ? `; ${zombies} zombie entries ignored` : ""
    }`,
    { stopSeconds: round(stopped.ms / 1000), click, leftover: [], zombies },
  );
}

async function secondStartCase() {
  if (!state.firstCleanStop) throw new Error("clean-stop did not finish before second-start");
  const logPath = desktopLogFile(DATA_ROOT);
  const offset = logSize(logPath);
  const firstSeconds = state.firstSeconds;
  const childLog = join(WORK, "second-start.log");
  const child = launchApp(DATA_ROOT, childLog);
  state.secondChild = child;
  const ready = await waitReady(DATA_ROOT, child, LIMITS.secondStartMs);
  state.secondOrigin = ready.origin;
  const newLog = readLogSince(logPath, offset);
  const lines = newLog.split(/\r?\n/u).filter(Boolean);
  const selectionLine = lines.find((line) => /\bselection (?!first-run\b).*initialization\.json/u.test(line)) ?? null;
  const newImport = /sidecar first-run timings|\bselection first-run\b/u.test(newLog);
  const decksResponse = await fetch(`${ready.origin}/api/decks`, { signal: AbortSignal.timeout(10_000) });
  if (!decksResponse.ok) throw new Error(`GET /api/decks answered HTTP ${decksResponse.status}`);
  const decks = await decksResponse.json();
  const deckPresent = (decks?.decks ?? []).some((deck) =>
    state.deckId ? deck.deckId === state.deckId : deck.title === DECK_TITLE,
  );
  const under30 = ready.seconds < 30;
  const faster = typeof firstSeconds === "number" && ready.seconds < firstSeconds;
  const ok = under30 && faster && deckPresent && !newImport && selectionLine !== null;
  const problems = [];
  if (!under30) problems.push(`not under 30s (${round(ready.seconds)}s)`);
  if (!faster) problems.push(`not faster than first start (${round(firstSeconds ?? 0)}s)`);
  if (!deckPresent) problems.push("the deck was not found");
  if (newImport) problems.push("a new first-run import ran");
  if (!selectionLine) problems.push("no selection line in the log");
  const detail = `ready in ${round(ready.seconds)}s (first start ${round(firstSeconds ?? 0)}s)${
    problems.length ? `; ${problems.join("; ")}` : ""
  }; deck ${deckPresent ? "present" : "missing"}; no new import ${
    newImport ? "NO" : "proven"
  }: ${selectionLine ?? "selection line missing"}`;
  return record(
    "second-start",
    ok,
    detail,
    {
      seconds: round(ready.seconds),
      firstStartSeconds: round(firstSeconds ?? 0),
      under30,
      faster,
      deckPresent,
      deckId: state.deckId,
      newImport,
      proofLogLine: selectionLine,
    },
    ready.seconds,
  );
}

async function secondCopyCase() {
  if (!state.secondChild || childEnded(state.secondChild) || !state.secondOrigin) {
    throw new Error("the app started by second-start is not running");
  }
  const logPath = desktopLogFile(DATA_ROOT);
  const offset = logSize(logPath);
  const logFile = join(WORK, "second-copy.log");
  const started = Date.now();
  const second = launchApp(DATA_ROOT, logFile);
  const exited = await waitForExit(second, LIMITS.secondCopyMs);
  const seconds = (Date.now() - started) / 1000;
  let secondLog = "";
  if (!exited.exited) {
    try {
      second.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  } else {
    secondLog = tailText(logFile, 300);
  }
  const firstAnswers = (await cardSearchAnswers(state.secondOrigin)) && !childEnded(state.secondChild);
  const secondInstanceLogged = readLogSince(logPath, offset).includes("second-instance");
  const ok = exited.exited && !exited.timedOut && exited.code === 0 && firstAnswers;
  const problems = [];
  if (exited.timedOut) problems.push(`second instance still running after ${round(LIMITS.secondCopyMs / 1000)}s`);
  else if (exited.code !== 0) problems.push(`second instance exit code ${exited.code ?? "none"}`);
  if (!exited.exited) problems.push("second instance did not exit by itself");
  if (!firstAnswers) problems.push("first instance stopped answering");
  return record(
    "second-copy",
    ok,
    `second instance exited code ${exited.code ?? "none"} in ${round(seconds)}s; first ${
      firstAnswers ? "still answers" : "does not answer"
    }${secondInstanceLogged ? "; log: second-instance" : ""}${problems.length ? `; ${problems.join("; ")}` : ""}`,
    {
      seconds: round(seconds),
      exitCode: exited.code,
      signal: exited.signal,
      timedOut: exited.timedOut,
      firstAnswers,
      secondInstanceLogged,
      secondLog,
    },
    seconds,
  );
}

function sidecarProcess() {
  const matches = processRecords().filter(
    (process) =>
      process.alive &&
      process.cmd.includes(APP_DIR) &&
      (process.cmd.includes("catalog-production-server.js") || process.cmd.includes("apps/api/src/index.js")),
  );
  return matches;
}

async function sidecarKilledCase() {
  if (!state.secondChild || childEnded(state.secondChild) || !state.secondOrigin) {
    throw new Error("the app started by second-start is not running");
  }
  const sidecars = sidecarProcess();
  if (sidecars.length !== 1) {
    throw new Error(`expected exactly one sidecar process, found ${sidecars.length}`);
  }
  const sidecar = sidecars[0];
  const mainPid = (() => {
    try {
      return Number(JSON.parse(readFileSync(join(DATA_ROOT, "app-origin.json"), "utf8")).pid);
    } catch {
      return state.secondChild.pid;
    }
  })();
  const logPath = desktopLogFile(DATA_ROOT);
  const offset = logSize(logPath);
  process.kill(sidecar.pid, "SIGKILL");
  const started = Date.now();
  let newLog = "";
  let errorWindow = null;
  while (Date.now() - started < LIMITS.noticeMs) {
    newLog = readLogSince(logPath, offset);
    const windows = visibleWindows();
    errorWindow = windows.find((window) => /could not start/iu.test(window.title)) ?? null;
    const noticed =
      /sidecar-exit /u.test(newLog) &&
      /error The card engine stopped before the window was closed/u.test(newLog) &&
      /error-page /u.test(newLog);
    if (noticed && errorWindow) break;
    await delay(200);
  }
  // Give the error page a brief moment to load if the log lines already arrived.
  if (!errorWindow) {
    const waitUntil = Date.now() + 3_000;
    while (Date.now() < waitUntil) {
      errorWindow = visibleWindows().find((window) => /could not start/iu.test(window.title)) ?? null;
      if (errorWindow) break;
      await delay(150);
    }
  }
  newLog = readLogSince(logPath, offset);
  const loggedExit = /sidecar-exit /u.test(newLog);
  const loggedError = /error The card engine stopped before the window was closed/u.test(newLog);
  const loggedErrorPage = /error-page /u.test(newLog);
  const mainAlive = pidAlive(mainPid) && !childEnded(state.secondChild);
  const replacementSidecars = sidecarProcess();
  const ok =
    loggedExit &&
    loggedError &&
    loggedErrorPage &&
    errorWindow !== null &&
    mainAlive &&
    replacementSidecars.length === 0;
  const problems = [];
  if (!loggedExit) problems.push("no sidecar-exit log line");
  if (!loggedError) problems.push("no engine-stopped error log line");
  if (!loggedErrorPage) problems.push("no error-page log line");
  if (!errorWindow) problems.push("no error window");
  if (!mainAlive) problems.push("app main process is not alive");
  if (replacementSidecars.length > 0) problems.push("a sidecar was restarted");
  const detail = `killed sidecar pid ${sidecar.pid}; app ${
    mainAlive ? "stayed" : "exited"
  }, error window: ${errorWindow?.title ?? "none"}; log: ${
    loggedExit && loggedError && loggedErrorPage
      ? "sidecar-exit, error, error-page"
      : oneLine(newLog.split(/\r?\n/u).slice(-3).join(" | "), 200)
  }${problems.length ? `; ${problems.join("; ")}` : ""} (apps/desktop/src/main.ts:378-382, 331-342)`;
  // Stop the error-page app gracefully before the independent case.
  if (!childEnded(state.secondChild)) {
    try {
      process.kill(state.secondChild.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    const stopped = await waitForExit(state.secondChild, 10_000);
    if (!stopped.exited) {
      try {
        process.kill(state.secondChild.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  await delay(300);
  state.secondChild = null;
  state.secondOrigin = null;
  return record("sidecar-killed", ok, detail, {
    sidecarPid: sidecar.pid,
    mainPid,
    mainAlive,
    errorWindowTitle: errorWindow?.title ?? null,
    logLines: newLog.split(/\r?\n/u).filter(Boolean).slice(-6),
    replacementSidecarPids: replacementSidecars.map((process) => process.pid),
  });
}

async function readOnlyFolderCase() {
  // A failed earlier case must not contaminate the independent read-only run.
  if (appProcesses().length > 0) {
    killAppProcesses();
    await waitGone(5_000);
  }
  let writable = false;
  try {
    accessSync(READONLY_ROOT, fsConstants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  const logFile = join(WORK, "readonly.log");
  const started = Date.now();
  const child = launchApp(READONLY_ROOT, logFile);
  const titles = new Set();
  let exited = false;
  let exitCode = null;
  let signal = null;
  while (Date.now() - started < LIMITS.readonlyMs) {
    for (const window of visibleWindows()) titles.add(window.title);
    if (childEnded(child)) {
      exited = true;
      exitCode = child.exitCode;
      signal = child.signalCode;
      break;
    }
    if ([...titles].some((title) => /could not start/iu.test(title))) break;
    await delay(100);
  }
  const elapsed = (Date.now() - started) / 1000;
  for (const window of visibleWindows()) titles.add(window.title);
  const desktopLog = desktopLogFile(READONLY_ROOT);
  const desktopLogExists = existsSync(desktopLog);
  const desktopLogText = desktopLogExists ? readText(desktopLog) : "";
  const stderrText = readText(logFile);
  const stderrLine =
    stderrText.split(/\r?\n/u).find((line) => /SingletonLock|Permission denied|Read-only|EROFS/u.test(line)) ?? "";
  const screenshotPath = join(OUTPUT_DIR, SCREENSHOT_NAME);
  const shot = spawnSync(IMPORT_BINARY, ["-window", "root", screenshotPath], {
    env: { ...process.env, HOME, DISPLAY },
    encoding: "utf8",
    timeout: 5_000,
  });
  const screenshotSaved = shot.status === 0 && existsSync(screenshotPath);
  const errorWindowSeen =
    [...titles].some((title) => /could not start/iu.test(title)) || [...titles].some((title) => /error/iu.test(title));
  const loggedErrorPage = /error-page /u.test(desktopLogText);
  const visibleError = errorWindowSeen || loggedErrorPage;
  const ended = exited || visibleError;
  if (!exited) {
    killAppProcesses();
    await waitGone(5_000);
  }
  const ok = visibleError && ended && !writable;
  const problems = [];
  if (!visibleError) problems.push("no visible error window or error-page log");
  if (!ended) problems.push(`still running after ${round(LIMITS.readonlyMs / 1000)}s`);
  if (writable) problems.push("data folder was writable");
  const windowText = [...titles].length > 0 ? [...titles].join(", ") : "none";
  const detail =
    problems.length === 0
      ? `visible error shown; ended in ${round(elapsed)}s${exited ? ` (exit ${exitCode ?? "none"})` : ""}; screenshot ${SCREENSHOT_NAME}`
      : `no visible error: ${exited ? `app exited code ${exitCode ?? "none"} in ${round(elapsed)}s` : "still running"}; windows: ${windowText}; desktop.log: ${
          desktopLogExists ? "present" : "missing (folder is read-only)"
        }; stderr: ${oneLine(stderrLine || stderrText.slice(-300), 240)}; ${problems.join("; ")}`;
  return record(
    "read-only-folder",
    ok,
    detail,
    {
      seconds: round(elapsed),
      exitCode,
      signal,
      exited,
      timedOut: !exited && !visibleError,
      windowTitles: [...titles],
      errorWindowSeen: visibleError,
      desktopLog: { path: desktopLog, exists: desktopLogExists, tail: desktopLogText.slice(-500) },
      stderrTail: stderrText.slice(-1000),
      stderrLine,
      screenshot: SCREENSHOT_NAME,
      screenshotSaved,
    },
    elapsed,
  );
}

async function cleanup() {
  try {
    killAppProcesses();
  } catch {
    // Best effort.
  }
  try {
    if (xvfb && !childEnded(xvfb)) xvfb.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  await delay(100);
}

async function main() {
  const globalTimer = setTimeout(() => {
    console.error("linux-installed-check hit its global time limit.");
    void cleanup().finally(() => process.exit(1));
  }, LIMITS.globalMs);
  globalTimer.unref();
  try {
    try {
      await setup();
    } catch (error) {
      setupError = error instanceof Error ? error : new Error(String(error));
    }
    await runCase(EXPECTED_CASES[0], firstStartCase);
    await runCase(EXPECTED_CASES[1], smokeCase);
    await runCase(EXPECTED_CASES[2], deckKeptCase);
    await runCase(EXPECTED_CASES[3], cardUpdateCase);
    await runCase(EXPECTED_CASES[4], cleanStopCase);
    await runCase(EXPECTED_CASES[5], secondStartCase);
    await runCase(EXPECTED_CASES[6], secondCopyCase);
    await runCase(EXPECTED_CASES[7], sidecarKilledCase);
    await runCase(EXPECTED_CASES[8], readOnlyFolderCase);
  } finally {
    clearTimeout(globalTimer);
    await cleanup();
    try {
      await mkdir(OUTPUT_DIR, { recursive: true });
      const result = {
        format: "mtg-tool-linux-installed-check-container-v1",
        appImage: basename(APPIMAGE_PATH),
        appVersion,
        cases: results,
      };
      const temporary = join(OUTPUT_DIR, `.linux-result.${process.pid}.tmp`);
      await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`);
      await rename(temporary, RESULT_PATH);
    } catch (error) {
      console.error(`Could not write the check result: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!results.every((entry) => entry.ok) || results.length !== EXPECTED_CASES.length) process.exitCode = 1;
}

await main();
