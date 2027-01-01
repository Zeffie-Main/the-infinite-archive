import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  apiRequestFailureProblem,
  assertReadOnlyMethod,
  browserSkipProblem,
  classifyApiResult,
  classifyBrowserReport,
  classifyCatalogStatus,
  classifyLifecycle,
  classifyNamedOverview,
  classifyStorageStatus,
  EXPECTED_API_FAILURES,
  guardRequest,
  guardViolationProblem,
  isAllowedBlockedClientConsole,
  isAutomaticCheckRefresh,
  isFailureResponse,
  isLiveSmokeUrl,
  isViteHmrSocket,
  requestBudgetExceeded,
  resolveAppDataRoot,
  resolveSmokeTarget,
  responseMessage,
  summarize,
  websocketProblem,
} from "./live-smoke.mjs";

const origin = "http://127.0.0.1:54321";
const localAppData = resolve("fixture-profile");
const dataRoot = resolveAppDataRoot({ LOCALAPPDATA: localAppData });
const record = { format: "archive-app-origin-v1", origin, pid: 123, writtenAt: "2026-12-02T13:00:00.000Z" };
const smokeOptions = {
  argv: [],
  env: { LOCALAPPDATA: localAppData },
  readFile: () => JSON.stringify(record),
  isPidAlive: (pid) => pid === record.pid,
};

test("smoke defaults to the live desktop record and honors an explicit data root", () => {
  for (const root of [dataRoot, resolve("isolated-data")]) {
    assert.deepEqual(
      resolveSmokeTarget({
        ...smokeOptions,
        env: root === dataRoot ? smokeOptions.env : { ...smokeOptions.env, MTG_TOOL_DATA_ROOT: root },
        readFile: (path, encoding) => {
          assert.equal(path, join(root, "app-origin.json"));
          assert.equal(encoding, "utf8");
          return JSON.stringify(record);
        },
      }),
      { web: origin, api: origin },
    );
  }
});

test("--url overrides the record and existing environment targets", () => {
  const override = "http://127.0.0.1:4310";
  const env = { SMOKE_LIVE_WEB_URL: "http://127.0.0.1:4311", SMOKE_LIVE_API_URL: "http://127.0.0.1:4320" };
  const readFile = () => assert.fail("an explicit target needs no origin file");
  assert.deepEqual(resolveSmokeTarget({ ...smokeOptions, argv: ["--url", override], env, readFile }), {
    web: override,
    api: override,
  });
  assert.deepEqual(resolveSmokeTarget({ ...smokeOptions, env, readFile }), {
    web: env.SMOKE_LIVE_WEB_URL,
    api: env.SMOKE_LIVE_API_URL,
  });
  assert.throws(() => resolveSmokeTarget({ ...smokeOptions, argv: ["--url"] }), /Usage: pnpm smoke:live/u);
});

test("smoke distinguishes missing, unreadable, invalid and stale origin records", () => {
  for (const [code, expected] of [
    ["ENOENT", /The installed app is not running: no app-origin\.json.*Start The Infinite Archive or pass --url/u],
    ["EACCES", /Cannot read .*app-origin\.json.*fixture read failed/u],
  ]) {
    assert.throws(
      () =>
        resolveSmokeTarget({
          ...smokeOptions,
          readFile: () => {
            throw Object.assign(new Error("fixture read failed"), { code });
          },
        }),
      expected,
    );
  }
  for (const contents of [
    "{",
    JSON.stringify({ ...record, pid: 0 }),
    JSON.stringify({ ...record, origin: "http://example.test:54321" }),
    JSON.stringify({ ...record, writtenAt: "2026" }),
    JSON.stringify({ ...record, writtenAt: "tomorrow" }),
  ]) {
    assert.throws(() => resolveSmokeTarget({ ...smokeOptions, readFile: () => contents }), /Invalid app-origin\.json/u);
  }
  assert.throws(
    () => resolveSmokeTarget({ ...smokeOptions, isPidAlive: () => false }),
    /app-origin\.json is stale \(pid 123 is not running\).*pass --url/u,
  );
});

const live500 = {
  statusCode: 500,
  error: "Internal Server Error",
  message: `[
  {
    "code": "custom",
    "message": "Collection location totals or identities disagree",
    "path": []
  }
]`,
};

const aborted = (method, url) => ({ action: "abort", violation: { method, url } });

test("the route guard lets GET through and aborts POST, PATCH, PUT and DELETE", () => {
  const seen = [];
  const violations = [];
  const guard = (method, url) => {
    const decision = guardRequest(method, url);
    if (decision.action === "abort") violations.push(decision.violation);
    else seen.push({ method, url });
    return decision;
  };

  assert.equal(guard("GET", "http://127.0.0.1:4311/api/health").action, "continue");
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    assert.deepEqual(
      guard(method, "http://127.0.0.1:4311/api/decks"),
      aborted(method, "http://127.0.0.1:4311/api/decks"),
    );
    assert.throws(() => assertReadOnlyMethod(method), /read-only/);
  }
  assert.deepEqual(seen, [{ method: "GET", url: "http://127.0.0.1:4311/api/health" }]);
  assert.equal(violations.length, 4);
});

test("only automatic stored-check refresh POSTs get a synthetic response", () => {
  const deckId = "20000000-0000-4000-8000-000000000001";
  const versionId = "20000000-0000-4000-8000-000000000002";
  const allowed = [
    `http://127.0.0.1:4311/api/decks/${deckId}/bracket/refresh`,
    `http://127.0.0.1:4311/api/decks/${deckId}/validation`,
    `http://127.0.0.1:4311/api/decks/${deckId}/validation?versionId=${versionId}`,
  ];
  for (const url of allowed) {
    assert.equal(isAutomaticCheckRefresh("POST", url), true);
    assert.deepEqual(guardRequest("POST", url), { action: "synthetic" });
    assert.equal(isAutomaticCheckRefresh("PATCH", url), false);
  }
  const blocked = [
    `http://127.0.0.1:4311/api/decks/${deckId}/versions`,
    `http://127.0.0.1:4311/api/decks/${deckId}/bracket/refresh/extra`,
    `http://127.0.0.1:4311/api/decks/not-a-uuid/bracket/refresh`,
    `http://127.0.0.1:4311/api/decks/${deckId}/bracket/refresh?refreshSpellbook=false`,
    `http://127.0.0.1:4311/api/decks/${deckId}/validation?versionId=not-a-uuid`,
    `http://127.0.0.1:4311/api/catalog/refresh`,
    "http://127.0.0.1:4311/api/decks",
  ];
  for (const url of blocked) {
    assert.equal(isAutomaticCheckRefresh("POST", url), false);
    assert.deepEqual(guardRequest("POST", url), aborted("POST", url));
  }
  assert.equal(isAllowedBlockedClientConsole("net::ERR_BLOCKED_BY_CLIENT", allowed[0]), true);
  assert.equal(
    isAllowedBlockedClientConsole("net::ERR_BLOCKED_BY_CLIENT", `http://127.0.0.1:4311/api/decks/${deckId}/versions`),
    false,
  );
});

test("a non-GET API request is refused before it can be sent", () => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    assert.throws(() => assertReadOnlyMethod(method), /read-only/);
  }
  assert.doesNotThrow(() => assertReadOnlyMethod("GET"));
});

test("the live 500 body reports the first location identity issue", () => {
  assert.equal(responseMessage(live500), "Collection location totals or identities disagree");
  assert.equal(responseMessage('{"error":"Catalog unavailable"}'), "Catalog unavailable");
  assert.equal(responseMessage("not json"), "not json");
  assert.equal(responseMessage(null), "");
});

test("API results classify 5xx, auth/missing routes and schema failures as failures", () => {
  assert.deepEqual(classifyApiResult({ status: 500, message: responseMessage(live500) }), {
    level: "fail",
    message: "HTTP 500: Collection location totals or identities disagree",
  });
  assert.deepEqual(classifyApiResult({ status: 200, parseError: "totals disagree" }), {
    level: "fail",
    message: "schema: totals disagree",
  });
  for (const status of [401, 403, 404]) {
    assert.deepEqual(classifyApiResult({ status, message: "refused" }), {
      level: "fail",
      message: `HTTP ${status}: refused`,
    });
  }
  assert.deepEqual(classifyApiResult({ status: 409, message: "Physical locations changed" }), {
    level: "warn",
    message: "HTTP 409: Physical locations changed",
  });
  assert.deepEqual(classifyApiResult({ status: 422, message: "review changed" }), {
    level: "warn",
    message: "HTTP 422: review changed",
  });
  assert.deepEqual(classifyApiResult({ status: 200, warnReason: "no active collection" }), {
    level: "warn",
    message: "no active collection",
  });
  assert.deepEqual(classifyApiResult({ status: 200 }), { level: "pass", message: "HTTP 200" });
});

test("binder lifecycle reports the current deletable state", () => {
  assert.deepEqual(classifyLifecycle({ canDelete: true, reason: null, deletion: { relocatedCopies: 0 } }), {
    level: "pass",
    message: "deletable",
  });
  assert.deepEqual(classifyLifecycle({ canDelete: false, reason: null, deletion: null }), {
    level: "fail",
    message: "binder lifecycle did not report a deletable binder",
  });
});

test("named-collection and storage blocked states keep their named reason", () => {
  assert.deepEqual(classifyNamedOverview({ state: "unavailable", reason: "named-collection-metadata-absent" }), {
    level: "warn",
    message: "named-collection-metadata-absent",
  });
  assert.deepEqual(classifyNamedOverview({ state: "available", collections: [{}, {}] }), {
    level: "pass",
    message: "2 binders",
  });
  assert.deepEqual(classifyStorageStatus({ supported: false, reason: "unsupported-platform" }), {
    level: "warn",
    message: "unsupported-platform",
  });
  assert.deepEqual(classifyStorageStatus({ supported: true, observation: { state: "failed", error: "scan failed" } }), {
    level: "fail",
    message: "scan failed",
  });
  assert.deepEqual(classifyStorageStatus({ supported: true, observation: { state: "idle" } }), {
    level: "pass",
    message: "observation idle",
  });
});

test("request budget and one-line summary stay deterministic", () => {
  assert.equal(requestBudgetExceeded(10_000, 10_000), false);
  assert.equal(requestBudgetExceeded(10_001, 10_000), true);
  const summary = summarize(
    [
      { name: "GET /api/health", level: "pass", message: "", durationMs: 1 },
      { name: "GET /api/physical/locations", level: "fail", message: "HTTP 500: disagree", durationMs: 2 },
      { name: "binder", level: "warn", message: "storage observation pending", durationMs: 3 },
    ],
    4_200,
  );
  assert.equal(
    summary,
    "FAIL live smoke — 1 pass, 1 warn, 1 fail in 4.2s; first failure: GET /api/physical/locations: HTTP 500: disagree",
  );
  assert.equal(
    summarize([{ name: "a", level: "pass", message: "", durationMs: 1 }], 1_000),
    "PASS live smoke — 1 pass, 0 warn, 0 fail in 1.0s",
  );
});

test("a late guard violation or websocket still fails the browser report", () => {
  const passed = { name: "browser Cards", level: "pass", message: "ok", durationMs: 1 };
  assert.equal(guardViolationProblem([]), null);
  assert.match(guardViolationProblem([{ method: "POST", url: "/api/decks" }]), /blocked 1 non-GET.*POST \/api\/decks/u);
  assert.equal(websocketProblem([]), null);
  assert.match(websocketProblem(["ws://127.0.0.1:4311/?token=x"]), /WebSocket opened/u);

  assert.deepEqual(classifyBrowserReport({ checks: [passed], guardViolations: [], websocketViolations: [] }, 0), {
    checks: [passed],
    problems: [],
  });
  assert.match(
    classifyBrowserReport(
      { checks: [passed], guardViolations: [{ method: "PATCH", url: "/api/x" }], websocketViolations: [] },
      0,
    ).problems[0],
    /blocked 1 non-GET/u,
  );
  assert.match(
    classifyBrowserReport({ checks: [passed], guardViolations: [], websocketViolations: ["ws://x"] }, 0).problems[0],
    /WebSocket opened/u,
  );
  assert.match(
    classifyBrowserReport({ checks: [], guardViolations: [], websocketViolations: [] }, 0).problems[0],
    /no checks/u,
  );
  assert.match(classifyBrowserReport(null, 1).problems[0], /without writing browser results/u);
  assert.match(
    classifyBrowserReport({ checks: [passed], guardViolations: [], websocketViolations: [] }, 1).problems[0],
    /exited 1/u,
  );
  assert.deepEqual(
    classifyBrowserReport({ checks: [{ ...passed, level: "fail" }], guardViolations: [], websocketViolations: [] }, 1)
      .problems,
    [],
  );
});

test("the Vite HMR socket is separated from application websockets", () => {
  assert.equal(isViteHmrSocket("ws://127.0.0.1:4311/?token=abc", "http://127.0.0.1:4311"), true);
  assert.equal(isViteHmrSocket("ws://127.0.0.1:4312/?token=abc", "http://127.0.0.1:4311"), false);
  assert.equal(isViteHmrSocket("ws://127.0.0.1:4311/api/events", "http://127.0.0.1:4311"), false);
  assert.equal(isViteHmrSocket("ws://example.test/?token=abc", "https://example.test"), false);
  assert.equal(isViteHmrSocket("wss://example.test/?token=abc", "https://example.test"), true);
  assert.equal(isViteHmrSocket("not a url", "http://127.0.0.1:4311"), false);
});

test("a failed same-origin API GET is reported, but a navigation abort is not", () => {
  assert.equal(apiRequestFailureProblem("GET", "http://127.0.0.1:4311/api/decks", "net::ERR_ABORTED"), null);
  assert.equal(
    apiRequestFailureProblem("GET", "http://127.0.0.1:4311/api/decks", "net::ERR_CONNECTION_REFUSED"),
    "GET http://127.0.0.1:4311/api/decks failed: net::ERR_CONNECTION_REFUSED",
  );
  assert.equal(apiRequestFailureProblem("POST", "http://127.0.0.1:4311/api/decks", "net::ERR_FAILED"), null);
});

test("browser responses fail on /api 4xx except named expected exceptions", () => {
  assert.equal(isFailureResponse("GET", "http://127.0.0.1:4311/api/decks", 404), true);
  assert.equal(isFailureResponse("GET", "http://127.0.0.1:4311/api/decks", 403), true);
  assert.equal(isFailureResponse("POST", "/api/decks", 400), true);
  assert.equal(isFailureResponse("GET", "/apifoo", 404), false);
  assert.equal(isFailureResponse("GET", "http://127.0.0.1:4311/api/decks", 399), false);
  assert.equal(isFailureResponse("GET", "http://127.0.0.1:4311/assets/app.js", 404), false);
  assert.equal(isFailureResponse("GET", "http://127.0.0.1:4311/assets/app.js", 500), true);
  assert.equal(isFailureResponse("GET", "/api/decks", 500), true);
  const expected = [{ method: "GET", pathPattern: /^\/api\/decks\/missing$/u, status: 404 }];
  assert.equal(isFailureResponse("GET", "/api/decks/missing", 404, expected), false);
  assert.equal(isFailureResponse("POST", "/api/decks/missing", 404, expected), true);
  assert.equal(isFailureResponse("GET", "/api/decks/other", 404, expected), true);
  assert.equal(isFailureResponse("GET", "/api/decks/missing", 403, expected), true);
  assert.deepEqual(EXPECTED_API_FAILURES, []);
});

test("catalog status requires availability for live targets but keeps authored fallback", () => {
  assert.deepEqual(classifyCatalogStatus({ active: true }, true), {
    level: "fail",
    message: "catalog availability missing",
  });
  assert.deepEqual(classifyCatalogStatus({ active: false }, true), {
    level: "fail",
    message: "catalog availability missing",
  });
  assert.deepEqual(classifyCatalogStatus({ active: true, availability: "healthy" }, true), {
    level: "pass",
    message: "active catalog healthy",
  });
  assert.deepEqual(classifyCatalogStatus({ active: true, availability: "unhealthy" }, true), {
    level: "fail",
    message: "catalog availability unhealthy",
  });
  assert.deepEqual(classifyCatalogStatus({ active: true }, false), {
    level: "pass",
    message: "active catalog healthy",
  });
  assert.deepEqual(classifyCatalogStatus({ active: false }, false), {
    level: "fail",
    message: "catalog availability unavailable",
  });
});

test("skipping the browser pass is refused for live targets", () => {
  const installedOrigin = "http://127.0.0.1:54321";
  const env = { SMOKE_LIVE_SKIP_BROWSER: "1" };
  assert.equal(isLiveSmokeUrl(installedOrigin, installedOrigin), true);
  assert.equal(isLiveSmokeUrl("http://127.0.0.1:4311", installedOrigin), true);
  assert.equal(isLiveSmokeUrl("http://127.0.0.1:4310", installedOrigin), true);
  assert.equal(isLiveSmokeUrl("http://127.0.0.1:4320", installedOrigin), false);
  for (const target of [
    { web: installedOrigin, api: installedOrigin },
    { web: "http://127.0.0.1:4311", api: "http://127.0.0.1:4311" },
    { web: "http://127.0.0.1:4310", api: "http://127.0.0.1:4310" },
  ]) {
    assert.match(browserSkipProblem(env, target, installedOrigin), /SMOKE_LIVE_SKIP_BROWSER=1.*live/iu);
    assert.equal(browserSkipProblem({}, target, installedOrigin), null);
  }
  const authored = { web: "http://127.0.0.1:4320", api: "http://127.0.0.1:4320" };
  assert.equal(isLiveSmokeUrl(authored.web, installedOrigin), false);
  assert.equal(browserSkipProblem(env, authored, installedOrigin), null);
  assert.equal(browserSkipProblem(env, authored, null), null);
});
