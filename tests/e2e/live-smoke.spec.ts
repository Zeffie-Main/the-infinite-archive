// Read-only browser pass for pnpm smoke:live (#263). The runner opens a real
// Chromium page and records pass/fail checks; it never writes to the target app.
// A route guard answers automatic stored-check refresh POSTs synthetically and
// aborts every other non-GET request, failing the run.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  apiRequestFailureProblem,
  guardRequest,
  guardViolationProblem,
  isAllowedBlockedClientConsole,
  isFailureResponse,
  isViteHmrSocket,
  REQUEST_BUDGET_MS,
  requestBudgetExceeded,
  websocketProblem,
} from "../../scripts/live-smoke.mjs";
import {
  closeMaintenance,
  type MaintenanceTool,
  maintenanceGear,
  maintenancePopover,
  openMaintenance,
  openMaintenanceTool,
} from "./maintenance-helpers.js";

type Level = "pass" | "warn" | "fail";
type BrowserCheck = { name: string; level: Level; message: string; durationMs: number };
type RequestEvents = {
  serverErrors: string[];
  consoleErrors: string[];
  pageErrors: string[];
  slowRequests: string[];
  apiRequestFailures: string[];
};

const maintenanceTools: MaintenanceTool[] = [
  "Appearance",
  "Cards and decks",
  "Card updates",
  "Backups",
  "Offline pictures",
  "Disk space",
  "Commander rules",
  "About",
];

test.use({ serviceWorkers: "block" });

test("live smoke browser pass is read-only", async ({ page, context }) => {
  test.skip(process.env.SMOKE_LIVE_ACTIVE !== "1", "Run through pnpm smoke:live");
  test.setTimeout(120_000);

  const webUrl = process.env.SMOKE_LIVE_WEB_URL ?? "http://127.0.0.1:4310";
  const resultDirectory = resolve(process.env.SMOKE_LIVE_DIR ?? ".local/smoke");
  const browserResultPath = resolve(
    process.env.SMOKE_LIVE_BROWSER_RESULT ?? join(resultDirectory, "browser-latest.json"),
  );
  const base = new URL(webUrl);
  const checks: BrowserCheck[] = [];
  const guardViolations: Array<{ method: string; url: string }> = [];
  const websocketViolations: string[] = [];
  const buckets = new Map<string, RequestEvents>();
  const requestStarts = new WeakMap<object, number>();
  const requestChecks = new WeakMap<object, string>();
  const settled = new WeakSet<object>();
  const inFlightApi = new Map<string, number>();
  let current = "startup";

  await mkdir(resultDirectory, { recursive: true });

  const bucketFor = (check: string) => {
    let events = buckets.get(check);
    if (!events) {
      events = {
        serverErrors: [],
        consoleErrors: [],
        pageErrors: [],
        slowRequests: [],
        apiRequestFailures: [],
      };
      buckets.set(check, events);
    }
    return events;
  };
  const isApiRequest = (url: string) => {
    try {
      const parsed = new URL(url);
      return parsed.origin === base.origin && parsed.pathname.startsWith("/api/");
    } catch {
      return false;
    }
  };
  const writeResult = async () => {
    await writeFile(
      browserResultPath,
      `${JSON.stringify({ checks, guardViolations, websocketViolations }, null, 2)}\n`,
    );
  };

  // Opening a deck would otherwise POST a Spellbook cache refresh, which this read-only pass must not send.
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.spellbook-refresh.v1", "off"));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const decision = guardRequest(request.method(), request.url());
    if (decision.action === "synthetic") {
      const bracketRefresh = new URL(request.url()).pathname.endsWith("/bracket/refresh");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(bracketRefresh ? { status: "missing-card-cache" } : {}),
      });
      return;
    }
    if (decision.action === "abort") {
      guardViolations.push(decision.violation as { method: string; url: string });
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });

  page.on("request", (request) => {
    requestStarts.set(request, Date.now());
    requestChecks.set(request, current);
    if (isApiRequest(request.url())) inFlightApi.set(current, (inFlightApi.get(current) ?? 0) + 1);
  });
  page.on("response", (response) => {
    const request = response.request();
    if (!isFailureResponse(request.method(), response.url(), response.status())) return;
    const check = requestChecks.get(request) ?? current;
    bucketFor(check).serverErrors.push(`HTTP ${response.status()} ${response.url()}`);
  });
  page.on("requestfinished", (request) => {
    if (settled.has(request)) return;
    settled.add(request);
    const check = requestChecks.get(request) ?? current;
    if (isApiRequest(request.url())) inFlightApi.set(check, Math.max(0, (inFlightApi.get(check) ?? 1) - 1));
    const started = requestStarts.get(request);
    if (started === undefined) return;
    const duration = Date.now() - started;
    if (requestBudgetExceeded(duration, REQUEST_BUDGET_MS))
      bucketFor(check).slowRequests.push(
        `${request.method()} ${request.url()} took ${duration}ms (budget ${REQUEST_BUDGET_MS}ms)`,
      );
  });
  page.on("requestfailed", (request) => {
    if (settled.has(request)) return;
    settled.add(request);
    const check = requestChecks.get(request) ?? current;
    if (!isApiRequest(request.url())) return;
    inFlightApi.set(check, Math.max(0, (inFlightApi.get(check) ?? 1) - 1));
    const problem = apiRequestFailureProblem(request.method(), request.url(), request.failure()?.errorText);
    if (problem) bucketFor(check).apiRequestFailures.push(problem);
  });
  page.on("websocket", (socket) => {
    if (!isViteHmrSocket(socket.url(), webUrl)) websocketViolations.push(socket.url());
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text().replace(/\s+/gu, " ").slice(0, 240);
    if (isAllowedBlockedClientConsole(text, message.location().url)) return;
    bucketFor(current).consoleErrors.push(text);
  });
  page.on("pageerror", (error) =>
    bucketFor(current).pageErrors.push(error.message.replace(/\s+/gu, " ").slice(0, 240)),
  );

  const open = async (hash: string) => {
    const response = await page.goto(new URL(hash, base).href, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (response && response.status() >= 500) throw new Error(`document HTTP ${response.status()}`);
  };

  const errorRegionMessages = () =>
    page.locator('[role="alert"], [role="alertdialog"]').evaluateAll((nodes) =>
      nodes
        .filter((node) => (node as HTMLElement).getClientRects().length > 0)
        .map((node) => (node as HTMLElement).innerText.trim())
        .filter(Boolean),
    );

  const runCheck = async (name: string, action: () => Promise<void>) => {
    current = name;
    bucketFor(name);
    const started = Date.now();
    let failure = "";
    try {
      await action();
      const deadline = Date.now() + REQUEST_BUDGET_MS + 1_000;
      while ((inFlightApi.get(name) ?? 0) > 0 && Date.now() < deadline) await page.waitForTimeout(100);
      if ((inFlightApi.get(name) ?? 0) > 0) throw new Error(`API request still pending after ${REQUEST_BUDGET_MS}ms`);
      await page.waitForTimeout(150);
      const visible = await errorRegionMessages();
      const offending = visible.filter((message) =>
        /Internal Server Error|unavailable|failed|could not/iu.test(message),
      );
      if (offending.length > 0)
        throw new Error(`error region: ${(offending[0] ?? "").replace(/\s+/gu, " ").slice(0, 240)}`);
    } catch (error) {
      failure = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").slice(0, 300);
    }
    const events = buckets.get(name) ?? {
      serverErrors: [],
      consoleErrors: [],
      pageErrors: [],
      slowRequests: [],
      apiRequestFailures: [],
    };
    const problems = [
      ...(failure ? [failure] : []),
      ...events.serverErrors,
      ...events.consoleErrors.map((text) => `console: ${text}`),
      ...events.pageErrors.map((text) => `pageerror: ${text}`),
      ...events.slowRequests,
      ...events.apiRequestFailures,
    ];
    if (problems.length > 0) {
      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-|-$/gu, "");
      await page.screenshot({ path: join(resultDirectory, `failure-${slug}.png`) }).catch(() => undefined);
    }
    checks.push({
      name,
      level: problems.length > 0 ? "fail" : "pass",
      message: problems.length > 0 ? problems.slice(0, 4).join(" | ") : "ok",
      durationMs: Date.now() - started,
    });
    await writeResult();
    const guardProblem = guardViolationProblem(guardViolations);
    if (guardProblem) throw new Error(guardProblem);
  };

  await writeResult();

  await runCheck("browser Cards", async () => {
    await open("/#cards");
    await expect(page.locator("main.main--cards")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#catalog-search")).toBeVisible({ timeout: 15_000 });
  });

  await runCheck("browser Collection overview", async () => {
    await open("/#collection");
    await expect(page.locator(".collection-overview")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#collection-overview-title")).toContainText("Your collections");
  });

  const binderLinks = await page
    .locator('.collection-overview-list[aria-label="Collections"] a.collection-overview-entry--link')
    .evaluateAll((nodes) =>
      nodes
        .map((node) => (node as HTMLAnchorElement).getAttribute("href"))
        .filter((href): href is string => href !== null),
    );
  const binders = [...new Set(binderLinks)].slice(0, 3);
  if (binders.length === 0) {
    checks.push({ name: "browser Collection binders", level: "pass", message: "no binders to open", durationMs: 0 });
    await writeResult();
  }
  for (const [index, href] of binders.entries()) {
    await runCheck(`browser Collection binder ${index + 1}`, async () => {
      await open(href);
      await expect(page.locator("main.main--collection")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".collection-page:visible")).toBeVisible({ timeout: 15_000 });
    });
  }

  await runCheck("browser Decks list", async () => {
    await open("/#decks");
    await expect(page.locator("#decks-title")).toBeVisible({ timeout: 15_000 });
  });

  let openedDeck = false;
  if ((await page.locator(".deck-tile").count()) === 0) {
    checks.push({ name: "browser Deck detail", level: "pass", message: "no decks to open", durationMs: 0 });
    await writeResult();
  } else {
    await runCheck("browser Deck detail", async () => {
      await page.locator(".deck-tile").first().click();
      await expect(page.locator(".deck-detail-layout")).toBeVisible({ timeout: 15_000 });
    });
    openedDeck = true;
  }
  if (openedDeck) {
    await runCheck("browser Deck stats popover", async () => {
      const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
      const popover = page.locator(".deck-stats-popover");
      const pinned = page.locator(".deck-stats-pinned");
      await expect(trigger).toBeVisible({ timeout: 15_000 });
      // Focus previews the popover; Escape closes it. A click pins the stats
      // inline instead, and Escape unpins.
      await trigger.focus();
      await expect(popover).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await trigger.click();
      await expect(pinned).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press("Escape");
      await expect(pinned).toHaveCount(0);
    });
  }

  await runCheck("browser Wishlist", async () => {
    await open("/#wishlist");
    await expect(page.locator(".wishlist-screen")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#wishlist-title")).toHaveText("Wishlist");
  });

  await runCheck("browser Settings navigation", async () => {
    await open("/#cards");
    await openMaintenance(page);
    await expect(maintenancePopover(page)).toBeVisible();
    await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "true");
  });
  for (const tool of maintenanceTools) {
    await runCheck(`browser Settings ${tool}`, async () => {
      await openMaintenanceTool(page, tool);
    });
  }
  await runCheck("browser Settings close", async () => {
    await closeMaintenance(page);
  });

  await page.waitForTimeout(250);
  await page.close();
  await context.close();
  const finalGuard = guardViolationProblem(guardViolations);
  const finalWebsocket = websocketProblem(websocketViolations);
  await writeResult();
  if (finalGuard) throw new Error(finalGuard);
  if (finalWebsocket) throw new Error(finalWebsocket);
  const failures = checks.filter((check) => check.level === "fail");
  if (failures.length > 0)
    throw new Error(`${failures.length} browser failure(s): ${failures.map((check) => check.name).join(", ")}`);
});
