// Usage: pnpm perf:cold-start [--runs N] [--port N]
// Measures saved deck and precon opens from a cold checkout API start against the
// installed app's live store, without installing. Closes the running installed app
// and never starts it again.
import { execFile, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { maintenanceRefusal } from "./desktop-install-local.mjs";
import { guardRequest, isPidAlive, readAppOrigin } from "./live-smoke.mjs";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appName = "The Infinite Archive";
let activeChild;
let deckId;
let preconId;
let resultPath;
const runs = [];

export function parseArgs(argv) {
  const options = { runs: 3, port: 4320 };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag !== "--runs" && flag !== "--port") {
      throw new Error(`Unknown argument "${flag}". Usage: pnpm perf:cold-start [--runs N] [--port N]`);
    }
    if (value === undefined) throw new Error(`Missing value for ${flag}.`);
    if (!/^\d+$/u.test(value)) throw new Error(`${flag} must be a positive integer, got "${value}".`);
    const number = Number(value);
    if (flag === "--runs") {
      if (number < 1) throw new Error(`--runs must be at least 1, got "${value}".`);
      options.runs = number;
    } else {
      if (number < 1 || number > 65535) throw new Error(`--port must be an integer from 1 to 65535, got "${value}".`);
      options.port = number;
    }
  }
  return options;
}

export function summarize(runs) {
  return runs.map((run) => {
    const milestones = run.dom?.milestones ?? {};
    const round = (value) => (typeof value === "number" ? Math.round(value) : null);
    let slowestPath = null;
    let slowestMs = null;
    for (const request of run.requests ?? []) {
      if (typeof request?.start !== "number" || typeof request?.end !== "number") continue;
      const duration = (request.end - request.start) * 1000;
      if (slowestMs === null || duration > slowestMs) {
        slowestPath = request.path ?? "";
        slowestMs = duration;
      }
    }
    return {
      kind: run.kind,
      label: run.label,
      nameMs: round(milestones.name),
      cardMs: round(milestones.card),
      slowestPath,
      slowestMs: slowestMs === null ? null : Math.round(slowestMs),
    };
  });
}

export const BUDGETS = { apiReadyMs: 5000, cardMs: 1000 };

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function checkBudgets(runs) {
  const violations = [];
  for (const kind of ["deck", "precon"]) {
    const kindRuns = runs.filter((run) => run.kind === kind);
    if (kindRuns.length === 0) continue;
    const cards = kindRuns.map((run) => run.dom?.milestones?.card).filter((value) => typeof value === "number");
    if (cards.length === 0) {
      violations.push(`${kind}: no first-card measurement`);
    } else {
      const cardMedian = median(cards);
      if (cardMedian > BUDGETS.cardMs) {
        violations.push(`${kind}: median first card ${Math.round(cardMedian)} ms > ${BUDGETS.cardMs} ms`);
      }
    }
    const apiReady = kindRuns
      .filter((run) => typeof run.t0 === "number" && typeof run.launch === "number")
      .map((run) => run.t0 - run.launch);
    if (apiReady.length > 0) {
      const apiMedian = median(apiReady);
      if (apiMedian > BUDGETS.apiReadyMs) {
        violations.push(`${kind}: median API ready ${Math.round(apiMedian)} ms > ${BUDGETS.apiReadyMs} ms`);
      }
    }
  }
  return violations;
}

function formatTable(rows) {
  const header = ["kind", "label", "name ms", "first card ms", "slowest request path and ms"];
  const lines = rows.map((row) => [
    row.kind,
    row.label,
    row.nameMs ?? "-",
    row.cardMs ?? "-",
    row.slowestPath === null ? "-" : `${row.slowestPath} (${row.slowestMs} ms)`,
  ]);
  const table = [header, ...lines].map((row) => row.map(String));
  const widths = header.map((_, column) => Math.max(...table.map((row) => row[column].length)));
  return table
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function fileStamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value ?? "";
  const offset = part("timeZoneName").replace("GMT", "") || "+00:00";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}-${part("minute")}-${part("second")}${offset.replace(":", "-")}`;
}

function portFree(port) {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once("error", () => resolvePort(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolvePort(true)));
  });
}

async function startCheckout(port) {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("LOCALAPPDATA is required to find the installed app's live store.");
  const dataRoot = resolve(localAppData, appName);
  if (!(await portFree(port))) {
    const error = new Error(`Port ${port} is taken. Pass --port <free port>.`);
    error.exitCode = 3;
    throw error;
  }
  const exe = join(localAppData, "Programs", appName, appName + ".exe");
  const previous = readAppOrigin(dataRoot, readFileSync);
  if (previous && isPidAlive(previous.pid)) {
    const read = async (path) => {
      const response = await fetch(previous.origin + path, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(path + " HTTP " + response.status);
      return response.json();
    };
    const refusal = maintenanceRefusal(await read("/api/catalog/status"), await read("/api/system/backup/status"));
    if (refusal) throw new Error(refusal);
    await exec("powershell.exe", [
      "-NoProfile",
      "-Command",
      `$p = Get-Process -Id ${previous.pid} -ErrorAction Stop; if ($p.Path -ne '${exe}') { exit 2 }; if (-not $p.CloseMainWindow()) { exit 3 }`,
    ]);
    console.log(`Closed the installed desktop app (pid ${previous.pid}); this tool never starts it again.`);
  }
  const deadline = Date.now() + 30000;
  for (;;) {
    const { stdout } = await exec("tasklist.exe", ["/FI", "IMAGENAME eq " + appName + ".exe", "/FO", "CSV", "/NH"]);
    if (!stdout.includes('"' + appName + '.exe"') && !readAppOrigin(dataRoot, readFileSync)) break;
    if (Date.now() > deadline) throw new Error("Desktop did not close or did not remove its origin file");
    await delay(250);
  }
  if (previous) {
    const status = await fetch(previous.origin + "/api/health", { signal: AbortSignal.timeout(1500) }).then(
      (res) => res.status,
      () => null,
    );
    if (status !== null) throw new Error("Previous origin still serves HTTP " + status);
  }
  const environment = {
    ...process.env,
    MTG_TOOL_DATA_ROOT: dataRoot,
    MTG_TOOL_PORT: String(port),
  };
  delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.execPath, [join(root, "scripts", "start-api.mjs")], {
    cwd: root,
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  activeChild = child;
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  await new Promise((resolveSpawn, reject) => {
    child.once("spawn", resolveSpawn);
    child.once("error", reject);
  });
  const launch = Date.now();
  const origin = `http://127.0.0.1:${port}`;
  while (Date.now() < launch + 270000) {
    if (child.exitCode !== null || child.signalCode !== null) {
      if (!(await portFree(port))) {
        const error = new Error(`Port ${port} is taken. Pass --port <free port>.`);
        error.exitCode = 3;
        throw error;
      }
      const detail = stderr.trim() ? `: ${stderr.trim()}` : "";
      throw new Error(
        `Checkout API exited with code ${child.exitCode ?? child.signalCode} before /api/health was ready (run pnpm build first)${detail}`,
      );
    }
    const response = await fetch(origin + "/api/health", {
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.status === 200) {
      await response.body?.cancel();
      return { origin, pid: child.pid, launch, writtenAt: new Date().toISOString() };
    }
    await response?.body?.cancel();
    await delay(50);
  }
  throw new Error("Checkout API did not answer GET /api/health within 270 seconds.");
}

async function stopCheckout(child, port) {
  if (!child) return;
  await exec("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }).catch(() => {});
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await portFree(port))) await delay(50);
}

async function discoverTargets(origin) {
  if (deckId === undefined) {
    const response = await fetch(origin + "/api/decks", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`GET /api/decks HTTP ${response.status}`);
    const body = await response.json();
    const decks = body?.decks;
    if (!Array.isArray(decks) || decks.length === 0) {
      const error = new Error("No saved deck: GET /api/decks returned no decks.");
      error.exitCode = 2;
      throw error;
    }
    deckId = decks[0].deckId;
  }
  if (preconId === undefined) {
    const response = await fetch(origin + "/api/precons", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`GET /api/precons HTTP ${response.status}`);
    const body = await response.json();
    const precons = body?.precons;
    if (!Array.isArray(precons) || precons.length === 0) {
      const error = new Error("No precon: GET /api/precons returned no precons.");
      error.exitCode = 2;
      throw error;
    }
    preconId = precons[0].id;
  }
}

function saveResults() {
  writeFileSync(resultPath, JSON.stringify({ timestamp: new Date().toISOString(), runs }, null, 2));
}

function milestone(value) {
  return typeof value === "number" ? `${Math.round(value)}ms` : "-";
}

async function measure(browser, app, kind, label, flow = "direct") {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
  try {
    await context.addInitScript((kind) => {
      localStorage.setItem("mtg-tool.spellbook-refresh.v1", "off");
      const start = { milestones: {}, origin: performance.timeOrigin };
      window.perfColdStart = start;
      const visible = (element) => !!element?.getClientRects().length && !element.closest("[hidden], [inert]");
      const capture = (key, truth) => {
        if (truth && start.milestones[key] === undefined) start.milestones[key] = performance.now();
      };
      function sample() {
        const loadingLabel = kind === "deck" ? "Loading deck…" : "Loading precon…";
        capture(
          "loading",
          [...document.querySelectorAll('[role="status"]')].some(
            (element) => visible(element) && element.textContent.trim() === loadingLabel,
          ),
        );
        const title = document.querySelector(kind === "deck" ? "#decks-title" : "#precon-detail-title");
        capture("name", visible(title) && !["", "Deck", "Decks"].includes(title.textContent.trim()));
        const card = [...document.querySelectorAll(".deck-entry-name")].find(visible);
        capture("card", card?.textContent.trim());
        capture(
          "commanderAndCount",
          visible(document.querySelector(".deck-board--commander .deck-entry-name")) &&
            visible(document.querySelector(".deck-board--mainboard h3")),
        );
        capture("layout", visible(document.querySelector(".deck-detail-layout")));
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    }, kind);
    const blocked = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const decision = guardRequest(request.method(), request.url());
      if (new URL(request.url()).origin !== app.origin || decision.action === "abort") {
        blocked.push([request.method(), new URL(request.url()).pathname]);
        return route.abort("blockedbyclient");
      }
      if (decision.action === "synthetic") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: request.url().endsWith("/bracket/refresh") ? '{"status":"missing-card-cache"}' : "{}",
        });
      }
      return route.continue();
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    const requests = new Map();
    let changed = Date.now();
    cdp.on("Network.requestWillBeSent", (e) => {
      const url = new URL(e.request.url);
      if (url.origin !== app.origin) return;
      changed = Date.now();
      requests.set(e.requestId, {
        start: e.timestamp,
        wall: e.wallTime * 1000,
        path: url.pathname + url.search,
        method: e.request.method,
        type: e.type,
        initialPriority: e.request.initialPriority,
      });
    });
    cdp.on("Network.responseReceived", (e) => {
      const entry = requests.get(e.requestId);
      if (!entry) return;
      Object.assign(entry, {
        status: e.response.status,
        timing: e.response.timing,
        headers: e.timestamp,
        connection: e.response.connectionId,
        protocol: e.response.protocol,
      });
    });
    for (const event of ["loadingFinished", "loadingFailed"]) {
      cdp.on("Network." + event, (e) => {
        const entry = requests.get(e.requestId);
        if (!entry) return;
        changed = Date.now();
        Object.assign(entry, { end: e.timestamp, failed: e.errorText });
      });
    }
    const hash = kind === "deck" ? "#decks/" + deckId : "#decks/explore/" + preconId;
    let t0 = Date.now();
    let initialNavigationError;
    try {
      if (flow === "list") {
        await page.goto(app.origin + "/#decks", { waitUntil: "domcontentloaded" });
        const tile = page.locator(".deck-tile").first();
        await tile.waitFor({ state: "visible" });
        t0 = await page.evaluate(() => {
          window.perfColdStart.milestones = {};
          return performance.timeOrigin + performance.now();
        });
        await tile.click();
      } else {
        await page.goto(app.origin + "/" + hash, { waitUntil: "commit", timeout: 30000 });
      }
    } catch (error) {
      initialNavigationError = String(error);
    }
    await page
      .waitForFunction(() => window.perfColdStart?.milestones.card !== undefined, null, { timeout: 25000 })
      .catch(() => undefined);
    const deadline = Date.now() + 16000;
    while (
      Date.now() < deadline &&
      (Date.now() - changed < 1500 ||
        [...requests.values()].some((r) => r.end === undefined && r.type !== "EventSource"))
    ) {
      await delay(100);
    }
    const dom = await page.evaluate(() => window.perfColdStart).catch(() => undefined);
    const run = {
      label,
      kind,
      flow,
      pid: app.pid,
      launch: app.launch,
      published: Date.parse(app.writtenAt),
      t0,
      initialNavigationError,
      blocked,
      dom,
      requests: [...requests.values()],
    };
    runs.push(run);
    saveResults();
    console.log(
      `${label} originAfterLaunch=${Math.round(t0 - app.launch)}ms loading=${milestone(dom?.milestones?.loading)} name=${milestone(dom?.milestones?.name)} card=${milestone(dom?.milestones?.card)} commanderAndCount=${milestone(dom?.milestones?.commanderAndCount)} layout=${milestone(dom?.milestones?.layout)}`,
    );
    if (dom?.milestones.card === undefined) throw new Error("No visible card in " + label);
  } finally {
    await context.close();
  }
}

async function main() {
  const { runs: runCount, port } = parseArgs(process.argv.slice(2));
  const resultDirectory = join(root, ".local", "perf");
  await mkdir(resultDirectory, { recursive: true });
  resultPath = join(resultDirectory, `perf-cold-start-${fileStamp()}.json`);
  console.log(
    "Starting the checkout API against the installed app's live store; the installed desktop app is not started again by this tool.",
  );
  // Discover the target ids on a throwaway start so the first measured start stays cold.
  const scout = await startCheckout(port);
  try {
    await discoverTargets(scout.origin);
  } finally {
    await stopCheckout(activeChild, port);
    activeChild = undefined;
  }
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    for (const kind of ["deck", "precon"]) {
      for (let trial = 1; trial <= runCount; trial++) {
        const label = `${kind}-cold-${trial}`;
        const app = await startCheckout(port);
        try {
          await measure(browser, app, kind, label);
        } finally {
          await stopCheckout(activeChild, port);
          activeChild = undefined;
        }
      }
    }
  } finally {
    await browser.close();
    await stopCheckout(activeChild, port);
  }
  console.log("");
  console.log(formatTable(summarize(runs)));
  const violations = checkBudgets(runs);
  if (violations.length === 0) {
    console.log("Budget: PASS (API ready <= 5000 ms, first card <= 1000 ms, median per kind)");
  } else {
    console.log("Budget: FAIL");
    for (const violation of violations) console.log(violation);
    console.log("Rerun once alone with no other heavy process running before treating this as a regression.");
    process.exitCode = 1;
  }
  console.log(`Result: ${resultPath}`);
  console.log(
    "Not covered: Electron shell/window startup, cold OS file cache. Run pnpm desktop:install-local + pnpm smoke:live once per delivery.",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error?.exitCode ?? 1;
  });
}
