// READ-ONLY smoke for the running live app (#263).
// Usage: pnpm smoke:live [--url <origin>]
// Every check is a GET; the browser pass also installs a route guard that aborts
// non-GET requests except automatic stored-check refreshes answered synthetically.
// The latest compact result replaces .local/smoke/live-latest.json.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REQUEST_BUDGET_MS = 10_000;
const API_TIMEOUT_MS = 20_000;
const resultDirectory = join(root, ".local", "smoke");
const resultPath = join(resultDirectory, "live-latest.json");
const browserResultPath = join(resultDirectory, "browser-latest.json");

const millis = (value) => Math.round(value);
const levelRank = { pass: 0, warn: 1, fail: 2 };

// Same rule as apps/desktop/src/config.ts (CommonJS TypeScript, so plain Node cannot import it); config.test.ts compares both.
export function resolveAppDataRoot(env, platform = process.platform, home = homedir()) {
  const paths = platform === "linux" || platform === "darwin" ? posix : win32;
  if (env.MTG_TOOL_DATA_ROOT) {
    if (!paths.isAbsolute(env.MTG_TOOL_DATA_ROOT)) throw new Error("MTG_TOOL_DATA_ROOT must be an absolute path.");
    return paths.resolve(env.MTG_TOOL_DATA_ROOT);
  }
  if (platform === "linux") {
    const share = env.XDG_DATA_HOME;
    if (share && paths.isAbsolute(share)) return paths.resolve(paths.join(share, "The Infinite Archive"));
    if (!home || !paths.isAbsolute(home)) {
      throw new Error("A home folder is required to choose the application data root.");
    }
    return paths.resolve(paths.join(home, ".local", "share", "The Infinite Archive"));
  }
  if (platform === "darwin") {
    if (!home || !paths.isAbsolute(home)) {
      throw new Error("A home folder is required to choose the application data root.");
    }
    return paths.resolve(paths.join(home, "Library", "Application Support", "The Infinite Archive"));
  }
  if (!env.LOCALAPPDATA || !paths.isAbsolute(env.LOCALAPPDATA)) {
    throw new Error("LOCALAPPDATA is required to choose the application data root.");
  }
  return paths.resolve(paths.join(env.LOCALAPPDATA, "The Infinite Archive"));
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "EPERM") return true;
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

export function readAppOrigin(dataRoot, readFile) {
  const file = join(dataRoot, "app-origin.json");
  let contents;
  try {
    contents = readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot read ${file}: ${error.message}`, { cause: error });
  }
  const invalid = () => new Error(`Invalid app-origin.json in ${dataRoot}.`);
  let record;
  try {
    record = JSON.parse(contents);
  } catch {
    throw invalid();
  }
  if (
    record?.format !== "archive-app-origin-v1" ||
    typeof record.origin !== "string" ||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(record.origin) ||
    !URL.canParse(record.origin) ||
    !Number.isInteger(record.pid) ||
    record.pid < 1 ||
    record.pid > 0x7fffffff ||
    typeof record.writtenAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/u.test(record.writtenAt) ||
    !Number.isFinite(Date.parse(record.writtenAt))
  ) {
    throw invalid();
  }
  return record;
}

export function resolveSmokeTarget({ argv, env, readFile, isPidAlive: pidIsAlive }) {
  if (argv.length > 0) {
    const url = argv[0] === "--url" && argv.length === 2 ? URL.parse(argv[1]) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
      throw new Error("Usage: pnpm smoke:live [--url <http or https origin>]");
    }
    return { web: url.origin, api: url.origin };
  }
  const web = env.SMOKE_LIVE_WEB_URL?.trim();
  const api = env.SMOKE_LIVE_API_URL?.trim();
  if (web && api) return { web, api };

  const dataRoot = resolveAppDataRoot(env);
  const record = readAppOrigin(dataRoot, readFile);
  const next = "Start The Infinite Archive or pass --url.";
  if (!record) {
    throw new Error(`The installed app is not running: no app-origin.json in ${dataRoot}. ${next}`);
  }
  if (!pidIsAlive(record.pid)) {
    throw new Error(`app-origin.json is stale (pid ${record.pid} is not running) in ${dataRoot}. ${next}`);
  }
  return { web: web || record.origin, api: api || record.origin };
}

const DEFAULT_LIVE_PORTS = new Set(["4310", "4311"]);

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// Live means the installed app's origin or the default 4310/4311 app addresses.
export function isLiveSmokeUrl(url, installedOrigin = null) {
  const origin = originOf(url);
  if (!origin) return false;
  if (installedOrigin && origin === originOf(installedOrigin)) return true;
  const parsed = new URL(origin);
  return (
    parsed.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
    DEFAULT_LIVE_PORTS.has(parsed.port)
  );
}

export function browserSkipProblem(env, targets, installedOrigin = null) {
  if (env.SMOKE_LIVE_SKIP_BROWSER !== "1") return null;
  if (!isLiveSmokeUrl(targets?.web, installedOrigin) && !isLiveSmokeUrl(targets?.api, installedOrigin)) return null;
  return "SMOKE_LIVE_SKIP_BROWSER=1 is refused for a live target; run the browser pass";
}

function readInstalledOrigin(env) {
  try {
    return readAppOrigin(resolveAppDataRoot(env), readFileSync)?.origin ?? null;
  } catch {
    return null;
  }
}

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const AUTOMATIC_CHECK_REFRESH_PATH = new RegExp(`^/api/decks/(${UUID_PATTERN})/(bracket/refresh|validation)$`, "iu");
const VALIDATION_VERSION_QUERY = new RegExp(`^\\?versionId=${UUID_PATTERN}$`, "iu");

// Opening a deck refreshes stale stored checks automatically: bracket and validation POSTs.
// These named routes get a synthetic response so they never reach the server.
export function isAutomaticCheckRefresh(method, url = "") {
  if (method !== "POST") return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  const match = AUTOMATIC_CHECK_REFRESH_PATH.exec(parsed.pathname);
  if (!match) return false;
  if (match[2]?.toLowerCase() === "bracket/refresh") return parsed.search === "";
  return parsed.search === "" || VALIDATION_VERSION_QUERY.test(parsed.search);
}

export function isAllowedBlockedClientConsole(text, url = "") {
  return /net::ERR_BLOCKED_BY_CLIENT/u.test(text) && isAutomaticCheckRefresh("POST", url);
}

// The one decision the browser route guard uses. Unit-tested for POST/PATCH/PUT/DELETE.
export function guardRequest(method, url = "") {
  if (method === "GET") return { action: "continue" };
  if (isAutomaticCheckRefresh(method, url)) return { action: "synthetic" };
  return { action: "abort", violation: { method, url } };
}

export function assertReadOnlyMethod(method) {
  if (method !== "GET") throw new Error(`Live smoke is read-only; refused a ${method} request`);
}

export function requestBudgetExceeded(durationMs, budgetMs = REQUEST_BUDGET_MS) {
  return durationMs > budgetMs;
}

// The API wraps Zod issues in a JSON string inside `message`; report the first
// issue instead of the quoted wrapper.
export function responseMessage(body) {
  if (body === null || body === undefined) return "";
  let value = body;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return value.trim().slice(0, 300);
    }
  }
  if (typeof value !== "object" || value === null) return String(value).slice(0, 300);
  const raw = value.message ?? value.error;
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const nested = JSON.parse(trimmed);
      const issues = Array.isArray(nested) ? nested : [nested];
      const message = issues.find((issue) => typeof issue?.message === "string" && issue.message.trim())?.message;
      if (message) return message.slice(0, 300);
    } catch {
      // Keep the original text below.
    }
  }
  return trimmed.slice(0, 300);
}

function schemaMessage(error) {
  if (error && typeof error === "object" && Array.isArray(error.issues) && error.issues.length > 0) {
    const issue = error.issues[0];
    const path = Array.isArray(issue.path) && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
    return `${issue.message}${path}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function classifyApiResult({ status, message = "", parseError = "", warnReason = "" }) {
  if (parseError) return { level: "fail", message: `schema: ${parseError}` };
  if (status >= 500) return { level: "fail", message: `HTTP ${status}: ${message || "server error"}` };
  if ([401, 403, 404].includes(status))
    return { level: "fail", message: `HTTP ${status}: ${message || "request refused"}` };
  if (status >= 400) return { level: "warn", message: `HTTP ${status}: ${message || "request refused"}` };
  if (warnReason) return { level: "warn", message: warnReason };
  return { level: "pass", message: `HTTP ${status}` };
}

// Expected API failures: { method, pathPattern, status }, each with a one-line reason.
export const EXPECTED_API_FAILURES = [];

function pathOf(url) {
  try {
    return new URL(url, "http://smoke.invalid").pathname;
  } catch {
    return "";
  }
}

export function isFailureResponse(method, url, status, expected = EXPECTED_API_FAILURES) {
  if (status < 400) return false;
  const path = pathOf(url);
  if (status < 500 && !path.startsWith("/api/")) return false;
  return !expected.some((entry) => entry.method === method && entry.status === status && entry.pathPattern.test(path));
}

export function classifyCatalogStatus(status, live = true) {
  const availability = status.availability ?? (live ? undefined : status.active ? "healthy" : "unavailable");
  if (availability === undefined) return { level: "fail", message: "catalog availability missing" };
  if (availability !== "healthy") return { level: "fail", message: `catalog availability ${availability}` };
  if (!status.active) return { level: "fail", message: "no active catalog" };
  return { level: "pass", message: "active catalog healthy" };
}

export function classifyLifecycle(lifecycle) {
  return lifecycle.canDelete && lifecycle.reason === null
    ? { level: "pass", message: "deletable" }
    : { level: "fail", message: "binder lifecycle did not report a deletable binder" };
}

export function classifyNamedOverview(overview) {
  return overview.state === "unavailable"
    ? { level: "warn", message: overview.reason }
    : { level: "pass", message: `${overview.collections.length} binders` };
}

export function classifyStorageStatus(status) {
  if (!status.supported) return { level: "warn", message: status.reason };
  const observation = status.observation;
  if (observation.state === "failed") return { level: "fail", message: observation.error };
  return { level: "pass", message: `observation ${observation.state}` };
}

export function summarize(checks, durationMs) {
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) counts[check.level] += 1;
  const firstFailure = checks.find((check) => check.level === "fail");
  const status = counts.fail > 0 ? "FAIL" : "PASS";
  const detail =
    counts.fail > 0 && firstFailure ? `; first failure: ${firstFailure.name}: ${firstFailure.message}` : "";
  return `${status} live smoke — ${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail in ${(durationMs / 1000).toFixed(1)}s${detail}`;
}

export function guardViolationProblem(violations) {
  if (!Array.isArray(violations) || violations.length === 0) return null;
  const first = violations[0] ?? {};
  const request = [first.method, first.url].filter(Boolean).join(" ");
  return `Read-only guard blocked ${violations.length} non-GET request(s)${request ? `: ${request}` : ""}`;
}

export function websocketProblem(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return null;
  return `WebSocket opened: ${String(urls[0]).slice(0, 300)}`;
}

// The optional dev shell at 4311 is Vite dev mode; its HMR client always opens this
// socket. It is the dev transport, not an application data channel.
export function isViteHmrSocket(url, webUrl) {
  try {
    const base = new URL(webUrl);
    const socket = new URL(url);
    return (
      socket.protocol === (base.protocol === "https:" ? "wss:" : "ws:") &&
      socket.host === base.host &&
      socket.pathname === "/" &&
      socket.searchParams.has("token")
    );
  } catch {
    return false;
  }
}

export function apiRequestFailureProblem(method, url, errorText) {
  if (method !== "GET") return null;
  // Navigation cancels in-flight reads; a deliberate abort is not a failed read.
  if (errorText === "net::ERR_ABORTED") return null;
  return `${method} ${url} failed: ${errorText || "unknown"}`;
}

export function classifyBrowserReport(browser, exitCode) {
  const checks = Array.isArray(browser?.checks) ? browser.checks : [];
  if (!browser) {
    return { checks, problems: [`Playwright exited ${exitCode} without writing browser results`] };
  }
  const problems = [];
  const guardProblem = guardViolationProblem(browser.guardViolations);
  if (guardProblem) problems.push(guardProblem);
  const socketProblem = websocketProblem(browser.websocketViolations);
  if (socketProblem) problems.push(socketProblem);
  if (checks.length === 0) problems.push("browser reported no checks");
  if (exitCode !== 0 && problems.length === 0 && !checks.some((check) => check.level === "fail")) {
    problems.push(`Playwright exited ${exitCode}`);
  }
  return { checks, problems };
}

function readGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function loadSchemas() {
  try {
    const shared = await import(new URL("../packages/shared/dist/index.js", import.meta.url).href);
    return {
      apiHealthSchema: shared.apiHealthSchema,
      catalogStatusResponseSchema: shared.catalogStatusResponseSchema,
      collectionHeadStatusSchema: shared.collectionHeadStatusSchema,
      deckDocumentResponseSchema: shared.deckDocumentResponseSchema,
      deckListResponseSchema: shared.deckListResponseSchema,
      managedBackupStorageStatusSchema: shared.managedBackupStorageStatusSchema,
      namedCollectionLifecycleSchema: shared.namedCollectionLifecycleSchema,
      namedCollectionOverviewSchema: shared.namedCollectionOverviewSchema,
      collectionLocationOverviewSchema: shared.collectionLocationOverviewSchema,
    };
  } catch (error) {
    throw new Error(`Cannot load the built @mtg-tool/shared schemas. Run pnpm build first. ${schemaMessage(error)}`);
  }
}

async function runApiChecks(apiUrl, schemas, checks, live) {
  const base = new URL(apiUrl);
  const get = async (path, parse) => {
    const name = `GET ${path}`;
    const started = performance.now();
    try {
      assertReadOnlyMethod("GET");
      const response = await fetch(new URL(path, base), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const text = await response.text();
      let body;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      let classification;
      if (response.status >= 200 && response.status < 300) {
        try {
          classification = parse(body);
        } catch (error) {
          classification = { level: "fail", message: `schema: ${schemaMessage(error)}` };
        }
      } else {
        classification = classifyApiResult({ status: response.status, message: responseMessage(body) });
      }
      checks.push({
        name,
        level: classification.level,
        message: classification.message,
        durationMs: millis(performance.now() - started),
      });
      return body;
    } catch (error) {
      checks.push({
        name,
        level: "fail",
        message:
          error?.name === "TimeoutError"
            ? `request to ${base.origin} exceeded ${API_TIMEOUT_MS}ms`
            : `request to ${base.origin} failed: ${schemaMessage(error)}`,
        durationMs: millis(performance.now() - started),
      });
      return null;
    }
  };

  await get("/api/health", (body) => {
    const health = schemas.apiHealthSchema.parse(body);
    // The legacy in-process catalog used by the authored browser fixture does
    // not expose availability; say so instead of claiming it is healthy.
    if (health.catalogAvailability === undefined)
      return { level: "warn", message: "catalogAvailability not exposed by this server" };
    if (health.catalogAvailability !== "healthy")
      return { level: "fail", message: `catalogAvailability ${health.catalogAvailability}` };
    return {
      level: "pass",
      message: health.catalog ? `${health.catalog.distinctCardNames} card names` : "catalog present",
    };
  });

  await get("/api/catalog/status", (body) => {
    const status = schemas.catalogStatusResponseSchema.parse(body);
    return classifyCatalogStatus(status, live);
  });

  await get("/api/physical/locations", (body) => {
    const overview = schemas.collectionLocationOverviewSchema.parse(body);
    if (overview.state === "unavailable") return { level: "warn", message: overview.reason };
    return { level: "pass", message: `${overview.locations.length} locations` };
  });

  await get("/api/collection/status", (body) => {
    const head = schemas.collectionHeadStatusSchema.parse(body);
    return head.activeSnapshotId
      ? { level: "pass", message: "active collection" }
      : { level: "warn", message: "no active collection" };
  });

  const namedOverview = await get("/api/collection/named/collections", (body) =>
    classifyNamedOverview(schemas.namedCollectionOverviewSchema.parse(body)),
  );
  const binders = namedOverview?.state === "available" ? namedOverview.collections : [];
  for (const binder of binders) {
    const path = `/api/collection/named/collections/${binder.collectionId}/lifecycle`;
    await get(path, (body) => classifyLifecycle(schemas.namedCollectionLifecycleSchema.parse(body)));
  }

  const deckList = await get("/api/decks", (body) => {
    const parsed = schemas.deckListResponseSchema.parse(body);
    return { level: "pass", message: `${parsed.decks.length} decks` };
  });
  for (const deck of (deckList?.decks ?? []).slice(0, 3)) {
    await get(`/api/decks/${deck.deckId}`, (body) => {
      const parsed = schemas.deckDocumentResponseSchema.parse(body);
      return { level: "pass", message: `${parsed.document.version.entries.length} entries` };
    });
  }

  await get("/api/system/storage/status", (body) =>
    classifyStorageStatus(schemas.managedBackupStorageStatusSchema.parse(body)),
  );
}

function runPnpm(args, env) {
  const pnpmEntry = process.env.npm_execpath;
  if (!pnpmEntry) throw new Error("Run this command through pnpm: pnpm smoke:live");
  const executable = pnpmEntry.toLowerCase().endsWith(".exe") ? pnpmEntry : process.execPath;
  const argv = pnpmEntry.toLowerCase().endsWith(".exe") ? args : [pnpmEntry, ...args];
  return new Promise((resolveRun, reject) => {
    const child = spawn(executable, argv, { cwd: root, env, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("close", (code) => resolveRun(code ?? 1));
  });
}

async function runBrowserPass(webUrl, apiUrl, checks) {
  await rm(browserResultPath, { force: true });
  const args = [
    "exec",
    "playwright",
    "test",
    "tests/e2e/live-smoke.spec.ts",
    "--config",
    "playwright.config.ts",
    "--project",
    "chromium-desktop",
    "--reporter=line",
    "--retries=0",
  ];
  const env = {
    ...process.env,
    SMOKE_LIVE_ACTIVE: "1",
    SMOKE_LIVE_WEB_URL: webUrl,
    SMOKE_LIVE_API_URL: apiUrl,
    SMOKE_LIVE_DIR: resultDirectory,
    SMOKE_LIVE_BROWSER_RESULT: browserResultPath,
  };
  let exitCode = 1;
  try {
    exitCode = await runPnpm(args, env);
  } catch (error) {
    checks.push({
      name: "browser harness",
      level: "fail",
      message: `could not start Playwright: ${schemaMessage(error)}`,
      durationMs: 0,
    });
    return;
  }

  let browser;
  try {
    browser = JSON.parse(await readFile(browserResultPath, "utf8"));
  } catch {
    browser = null;
  }
  const report = classifyBrowserReport(browser, exitCode);
  checks.push(...report.checks);
  for (const problem of report.problems) {
    checks.push({ name: "browser harness", level: "fail", message: problem, durationMs: 0 });
  }
}

async function clearPreviousFailureScreenshots() {
  let names;
  try {
    names = await readdir(resultDirectory);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => /^failure-.*\.png$/u.test(name))
      .map((name) => rm(join(resultDirectory, name), { force: true })),
  );
}

async function main() {
  const started = performance.now();
  const gitHead = readGitHead();
  await mkdir(resultDirectory, { recursive: true });
  let targets = null;
  let targetError;
  let live = false;
  try {
    const installedOrigin = readInstalledOrigin(process.env);
    targets = resolveSmokeTarget({
      argv: process.argv.slice(2),
      env: process.env,
      readFile: readFileSync,
      isPidAlive,
    });
    const skipProblem = browserSkipProblem(process.env, targets, installedOrigin);
    if (skipProblem) throw new Error(skipProblem);
    live = isLiveSmokeUrl(targets.web, installedOrigin) || isLiveSmokeUrl(targets.api, installedOrigin);
  } catch (error) {
    targetError = error;
  }
  // Never leave a previous PASS behind while this run is still in flight.
  const baseOutput = {
    version: 1,
    timestamp: new Date().toISOString(),
    gitHead,
    targets,
  };
  await writeFile(
    resultPath,
    `${JSON.stringify({
      ...baseOutput,
      durationMs: 0,
      result: "fail",
      checks: [
        {
          name: "preflight",
          level: "fail",
          message: targetError ? schemaMessage(targetError) : "run did not complete",
          durationMs: 0,
        },
      ],
    })}\n`,
  );
  await clearPreviousFailureScreenshots();
  await rm(browserResultPath, { force: true });
  if (targetError) throw targetError;
  const { web: webUrl, api: apiUrl } = targets;
  new URL(webUrl);
  new URL(apiUrl);

  const checks = [];
  const schemas = await loadSchemas();
  await runApiChecks(apiUrl, schemas, checks, live);
  if (process.env.SMOKE_LIVE_SKIP_BROWSER === "1") {
    checks.push({
      name: "browser pass",
      level: "warn",
      message: "skipped by SMOKE_LIVE_SKIP_BROWSER=1",
      durationMs: 0,
    });
  } else {
    await runBrowserPass(webUrl, apiUrl, checks);
  }

  const durationMs = millis(performance.now() - started);
  const result = checks.some((check) => check.level === "fail") ? "fail" : "pass";
  const output = {
    ...baseOutput,
    timestamp: new Date().toISOString(),
    durationMs,
    result,
    checks,
  };
  await writeFile(resultPath, `${JSON.stringify(output, null, 2)}\n`);

  for (const check of [...checks].sort((left, right) => levelRank[right.level] - levelRank[left.level])) {
    console.error(
      `${check.level.toUpperCase().padEnd(4)} ${check.name} (${check.durationMs}ms)${check.message ? `: ${check.message}` : ""}`,
    );
  }
  console.log(summarize(checks, durationMs));
  console.log(`Result: ${resultPath}`);
  process.exitCode = result === "fail" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`live smoke failed to run: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
