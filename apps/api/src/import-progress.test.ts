import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { ImportProgressTracker } from "./import-progress.js";

const HOST = { host: "127.0.0.1:4310" } as const;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("import progress reporting", () => {
  it("advances monotonically through matching, preparation, the announced save and completion", () => {
    let now = 1_000;
    const tracker = new ImportProgressTracker(() => now);
    const importId = randomUUID();
    const seen: number[] = [];
    const record = () => seen.push(tracker.get(importId)!.percent);

    tracker.start(importId);
    tracker.update(importId, "matching", 0, 4);
    record();
    tracker.update(importId, "matching", 2, 4);
    record();
    tracker.update(importId, "matching", 4, 4);
    record();
    tracker.update(importId, "preparing", 0, 4);
    record();
    now += 100;
    tracker.update(importId, "preparing", 2, 4);
    record();
    tracker.update(importId, "preparing", 4, 4);
    record();
    tracker.beginSave(importId);
    record();
    tracker.complete(importId);
    record();

    expect(seen).toEqual([5, 30, 55, 55, 73, 90, 95, 100]);
    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]).toBeGreaterThanOrEqual(seen[index - 1]!);
    }
    expect(seen.every((percent) => percent >= 0 && percent <= 100)).toBe(true);
    expect(tracker.get(importId)).toMatchObject({ phase: "saving", percent: 100, done: true });
  });

  it("never walks backwards on a late or out-of-order update", () => {
    const tracker = new ImportProgressTracker();
    const importId = randomUUID();
    tracker.update(importId, "preparing", 4, 4);
    const finished = tracker.get(importId)!.percent;
    tracker.update(importId, "preparing", 1, 4);
    expect(tracker.get(importId)!.percent).toBe(finished);
  });

  it("announces the save inside 90..99 and reports 100 only on success", () => {
    let now = 1_000;
    const tracker = new ImportProgressTracker(() => now);
    const importId = randomUUID();
    tracker.update(importId, "preparing", 4, 4);
    expect(tracker.get(importId)!.percent).toBe(90);

    now += 500;
    tracker.beginSave(importId);
    expect(tracker.get(importId)).toMatchObject({ phase: "saving", percent: 95, done: false });
    expect(tracker.get(importId)!.percent).toBeLessThan(100);

    // A failed commit stays terminal and below 100, never a false 100.
    tracker.fail(importId);
    expect(tracker.get(importId)).toMatchObject({ phase: "saving", percent: 95, done: true });
  });

  it("records a failed import that never reported a row as done below 100", () => {
    const tracker = new ImportProgressTracker();
    const importId = randomUUID();
    tracker.start(importId, "preparing");
    tracker.fail(importId);
    expect(tracker.get(importId)).toMatchObject({ phase: "preparing", percent: 55, done: true });
  });

  it("resets an id whose previous run is already done instead of inheriting done", () => {
    const tracker = new ImportProgressTracker();
    const importId = randomUUID();
    tracker.update(importId, "matching", 4, 4);
    tracker.complete(importId);
    expect(tracker.get(importId)).toMatchObject({ percent: 100, done: true });

    tracker.start(importId);
    expect(tracker.get(importId)).toMatchObject({ phase: "reading", percent: 0, done: false });
  });

  it("expires an idle run after two minutes but keeps a finished one for ten", () => {
    let now = 0;
    const tracker = new ImportProgressTracker(() => now);
    const idle = randomUUID();
    const finished = randomUUID();
    tracker.update(idle, "matching", 1, 4);
    tracker.update(finished, "matching", 1, 4);
    tracker.complete(finished);

    now = 121_000;
    expect(tracker.get(idle)).toBeUndefined();
    expect(tracker.get(finished)).toBeDefined();

    now = 601_000;
    expect(tracker.get(finished)).toBeUndefined();
  });

  it("refreshes the timestamp when the save is announced so a slow commit cannot expire", () => {
    let now = 0;
    const tracker = new ImportProgressTracker(() => now);
    const importId = randomUUID();
    tracker.update(importId, "preparing", 4, 4);
    now = 100_000;
    tracker.beginSave(importId);
    now = 200_000;
    expect(tracker.get(importId)).toMatchObject({ phase: "saving", percent: 95, done: false });
    tracker.complete(importId);
    expect(tracker.get(importId)).toMatchObject({ percent: 100, done: true });
  });

  it("caps the map at 1000 entries and evicts a finished entry before a live one", () => {
    const tracker = new ImportProgressTracker();
    const ids = Array.from({ length: 1_001 }, () => randomUUID());
    for (const importId of ids) tracker.update(importId, "matching", 1, 2);

    // The cap is soft: 1001 live runs are not dropped, including the oldest.
    expect(tracker.get(ids[0]!)).toMatchObject({ percent: 30, done: false });

    // Once one finishes it is evicted first, even though it is newer than a live id.
    tracker.complete(ids[500]!);
    expect(tracker.get(ids[500]!)).toBeUndefined();
    expect(tracker.get(ids[0]!)).toMatchObject({ percent: 30, done: false });
    expect(tracker.get(ids.at(-1)!)).toMatchObject({ percent: 30, done: false });
  });
});

describe("GET /api/decks/import/progress/:importId", () => {
  it("serves a malformed id as 400 and an unknown id as 404 with no-store", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const unknown = await app.inject({
      method: "GET",
      url: `/api/decks/import/progress/${randomUUID()}`,
      headers: HOST,
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers["cache-control"]).toBe("no-store");
    const malformed = await app.inject({
      method: "GET",
      url: "/api/decks/import/progress/not-a-uuid",
      headers: HOST,
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers["cache-control"]).toBe("no-store");
  });

  it("ends a failed deck apply below 100 and never reports a false success", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: HOST })).json().writeToken;
    const importId = randomUUID();
    const failed = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers: {
        host,
        origin: `http://${host}`,
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
        "x-mtg-tool-import-id": importId,
      },
      payload: {},
    });
    expect(failed.statusCode).toBe(503);
    const progress = await app.inject({
      method: "GET",
      url: `/api/decks/import/progress/${importId}`,
      headers: HOST,
    });
    expect(progress.statusCode).toBe(200);
    expect(progress.json()).toMatchObject({ phase: "preparing", percent: 55, done: true });
    expect(progress.json().percent).toBeLessThan(100);
  });

  it("rejects a non-loopback host", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const rejected = await app.inject({
      method: "GET",
      url: `/api/decks/import/progress/${randomUUID()}`,
      headers: { host: "example.com" },
    });
    expect(rejected.statusCode).toBe(403);
  });
});

describe("GET /api/collection/import/progress/:importId", () => {
  it("returns 404 for an unknown id and 400 for a malformed id, with no-store", async () => {
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      importProgressTracker: new ImportProgressTracker(),
    });
    const unknown = await app.inject({
      method: "GET",
      url: `/api/collection/import/progress/${randomUUID()}`,
      headers: HOST,
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers["cache-control"]).toBe("no-store");
    expect(unknown.json()).toEqual({ error: "Import progress not found" });

    const malformed = await app.inject({
      method: "GET",
      url: "/api/collection/import/progress/not-a-uuid",
      headers: HOST,
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers["cache-control"]).toBe("no-store");
  });

  it("serves in-progress and finished snapshots from the read-only route", async () => {
    const tracker = new ImportProgressTracker();
    const importId = randomUUID();
    tracker.update(importId, "matching", 2, 4);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false, importProgressTracker: tracker });

    const inProgress = await app.inject({
      method: "GET",
      url: `/api/collection/import/progress/${importId}`,
      headers: HOST,
    });
    expect(inProgress.statusCode).toBe(200);
    expect(inProgress.headers["cache-control"]).toBe("no-store");
    expect(inProgress.json()).toEqual({ phase: "matching", completed: 2, total: 4, percent: 30, done: false });

    tracker.complete(importId);
    const finished = await app.inject({
      method: "GET",
      url: `/api/collection/import/progress/${importId}`,
      headers: HOST,
    });
    expect(finished.statusCode).toBe(200);
    expect(finished.json()).toEqual({ phase: "matching", completed: 4, total: 4, percent: 100, done: true });
  });

  it("keeps the loopback host guard on progress reads", async () => {
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      importProgressTracker: new ImportProgressTracker(),
    });
    const rejected = await app.inject({
      method: "GET",
      url: `/api/collection/import/progress/${randomUUID()}`,
      headers: { host: "example.com" },
    });
    expect(rejected.statusCode).toBe(403);
  });
});
