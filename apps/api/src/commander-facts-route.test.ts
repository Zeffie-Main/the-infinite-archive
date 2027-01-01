import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "./app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let root: string;
let finish: (() => void) | undefined;
afterEach(async () => {
  finish?.();
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
async function setup(runner: NonNullable<Parameters<typeof buildApp>[0]>["rulesDataRefreshRunner"]) {
  root = await mkdtemp(join(tmpdir(), "mtg-rules-route-"));
  app = await buildApp({
    serveWeb: false,
    imageCacheDirectory: false,
    catalogDatabasePath: join(root, "main.sqlite"),
    catalogWorkingDirectory: root,
    backupDirectory: join(root, "backups"),
    rulesDataRefreshRunner: runner,
  });
  const health = (await app.inject({ url: "/api/health" })).json();
  return {
    origin: "http://127.0.0.1:4310",
    "content-type": "application/json",
    "x-mtg-tool-write-token": health.writeToken,
  };
}
async function terminal() {
  for (let n = 0; n < 30; n++) {
    const state = (await app.inject({ url: "/api/rules-data/status" })).json().refresh;
    if (state.state !== "running") return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Rules job did not settle");
}
it("guards independent rules writes and excludes full refresh and backup while running", async () => {
  let calls = 0;
  const headers = await setup(async (options) => {
    calls++;
    options.onProgress?.({
      phase: "staging",
      phaseStartedAt: "2026-10-03T00:00:00Z",
      lastProgressAt: "2026-10-03T00:00:01Z",
      counter: { unit: "records", completed: 4 },
    });
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { snapshotId: "rules-fixture", factCount: 4, reusedActiveSnapshot: false, outcome: "cached-restage" };
  });
  for (const url of ["/api/rules-data/refresh", "/api/rules-data/refresh/cancel"]) {
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers: { ...headers, origin: "https://attacker.example" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers: { ...headers, "x-mtg-tool-write-token": "wrong" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "POST", url, headers: { ...headers, "content-type": "text/plain" }, payload: "{}" }))
        .statusCode,
    ).toBe(415);
  }
  expect(calls).toBe(0);
  const status = await app.inject({ url: "/api/rules-data/status" });
  expect(status.headers["cache-control"]).toBe("no-store");
  expect(status.json()).toMatchObject({ supported: true, active: null, refresh: { state: "idle" } });
  expect((await app.inject({ method: "POST", url: "/api/rules-data/refresh", headers, payload: {} })).statusCode).toBe(
    202,
  );
  for (const url of ["/api/rules-data/refresh", "/api/catalog/refresh", "/api/system/backup"]) {
    expect((await app.inject({ method: "POST", url, headers, payload: {} })).statusCode).toBe(409);
  }
  expect((await app.inject({ url: "/api/rules-data/status" })).json().refresh.progress.counter.completed).toBe(4);
  finish!();
  expect(await terminal()).toMatchObject({ state: "succeeded", snapshotId: "rules-fixture" });
});
it("reports failed and cancelled jobs without replacing an active snapshot", async () => {
  const headers = await setup(async (options) => {
    await new Promise<void>((resolve, reject) => {
      finish = () => reject(new Error("Offline fixture failure"));
      options.signal?.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
    });
    throw new Error("Unreachable");
  });
  await app.inject({ method: "POST", url: "/api/rules-data/refresh", headers, payload: {} });
  finish!();
  expect(await terminal()).toMatchObject({ state: "failed" });
  await app.inject({ method: "POST", url: "/api/rules-data/refresh", headers, payload: {} });
  expect(
    (await app.inject({ method: "POST", url: "/api/rules-data/refresh/cancel", headers, payload: {} })).statusCode,
  ).toBe(202);
  expect(await terminal()).toMatchObject({ state: "cancelled" });
  expect((await app.inject({ url: "/api/rules-data/status" })).json().active).toBeNull();
});
