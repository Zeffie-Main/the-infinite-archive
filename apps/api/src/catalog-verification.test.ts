import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogMaintenanceStore,
  type CatalogReadLease,
  type CatalogReadStore,
  recordCatalogVerificationMessage,
} from "@mtg-tool/data";
import { catalogStatusResponseSchema, catalogVerificationStatusSchema } from "@mtg-tool/shared";
import { buildApp } from "./app.js";

function maintenanceStore(calls: string[]): CatalogMaintenanceStore {
  return {
    async status() {
      return { active: null, availability: "healthy" };
    },
    async refresh() {
      calls.push("refresh");
      return { snapshotId: "fixture", reusedActiveSnapshot: false };
    },
    async backup(destination) {
      calls.push("backup");
      return { backupPath: destination, databaseSha256: "a".repeat(64) };
    },
  };
}

function writeHeaders(token: string) {
  return {
    origin: "http://127.0.0.1:4310",
    "x-mtg-tool-write-token": token,
    "content-type": "application/json",
  };
}

it("guards verification, exposes status without a reader, and rejects concurrent starts", async () => {
  let finish!: () => void;
  let state: "verified" | "running" | "failed" = "verified";
  let calls = 0;
  const work = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const store: CatalogReadStore = {
    async acquire() {
      throw new Error("status must not acquire a reader");
    },
    verificationStatus: () => ({ state, completedAt: null }),
    async verifyNow() {
      calls++;
      state = "running";
      await work;
      state = "verified";
    },
  };
  const app = await buildApp({
    catalogReadStore: store,
    serveWeb: false,
    imageCacheDirectory: false,
    backupDirectory: "fixture",
    catalogMaintenanceStore: {
      async status() {
        return { active: null, availability: "healthy" };
      },
      async refresh() {
        throw new Error("unexpected");
      },
      async backup() {
        throw new Error("unexpected");
      },
    },
  });
  try {
    const health = await app.inject({ url: "/api/health" });
    const token = health.json().writeToken;
    const headers = {
      origin: "http://127.0.0.1:4310",
      "x-mtg-tool-write-token": token,
      "content-type": "application/json",
    };
    expect((await app.inject({ url: "/api/catalog/verification", headers: { host: "evil.example" } })).statusCode).toBe(
      403,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/catalog/verification",
          headers: { ...headers, origin: "https://evil.example" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/catalog/verification",
          headers: { ...headers, "x-mtg-tool-write-token": "bad" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/catalog/verification",
          headers: { ...headers, "content-type": "text/plain" },
          payload: "",
        })
      ).statusCode,
    ).toBe(415);
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification?x=1", headers, payload: {} })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification", headers, payload: {} })).statusCode,
    ).toBe(202);
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification", headers, payload: {} })).statusCode,
    ).toBe(409);
    const status = await app.inject({ url: "/api/catalog/verification" });
    expect(status.json().state).toBe("running");
    expect(status.headers["cache-control"]).toBe("no-store");
    expect(calls).toBe(1);
    finish();
    await work;
    state = "failed";
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification", headers, payload: {} })).statusCode,
    ).toBe(503);
  } finally {
    finish();
    await app.close();
  }
});

it("starts verification after listening and discards a response if its acquired catalog fails", async () => {
  let state: "verified" | "failed" = "verified";
  const release = vi.fn(),
    startVerification = vi.fn();
  const store: CatalogReadStore = {
    acquire: async () => ({ release }) as CatalogReadLease,
    verificationStatus: () => ({ state, completedAt: null }),
    startVerification,
  };
  const app = await buildApp({ catalogReadStore: store, serveWeb: false, imageCacheDirectory: false });
  app.get("/api/test-verification-failure", { config: { splitStore: "read" } }, async () => {
    state = "failed";
    return { data: "must not be sent" };
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    expect(startVerification).toHaveBeenCalledOnce();
    const response = await app.inject({ url: "/api/test-verification-failure" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Catalog verification failed; restore or rebuild the catalog" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await app.close();
  }
});

it("serves ordinary reads while the background check is running", async () => {
  const release = vi.fn();
  const store: CatalogReadStore = {
    acquire: async () => ({ release }) as CatalogReadLease,
    verificationStatus: () => ({ state: "running", completedAt: null }),
  };
  const app = await buildApp({ catalogReadStore: store, serveWeb: false, imageCacheDirectory: false });
  app.get("/api/test-read-while-running", { config: { splitStore: "read" } }, async () => ({ data: "ok" }));
  try {
    const response = await app.inject({ url: "/api/test-read-while-running" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ data: "ok" });
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await app.close();
  }
});

it("does not report a shutdown-cancelled verification as a catalog failure", async () => {
  let started!: () => void;
  const didStart = new Promise<void>((resolve) => {
    started = resolve;
  });
  let cancelled!: () => void;
  const stopped = new Promise<void>((_resolve, reject) => {
    cancelled = () => reject(new Error("shutdown"));
  });
  void stopped.catch(() => {});
  const store: CatalogReadStore = {
    acquire: async () => {
      throw new Error("status must not acquire a reader");
    },
    verificationStatus: () => ({ state: "verified", completedAt: null }),
    async verifyNow() {
      started();
      await stopped;
    },
    stopVerification: cancelled,
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const app = await buildApp({
    catalogReadStore: store,
    serveWeb: false,
    imageCacheDirectory: false,
    backupDirectory: "fixture",
    catalogMaintenanceStore: {
      async status() {
        return { active: null, availability: "healthy" };
      },
      async refresh() {
        throw new Error("unexpected");
      },
      async backup() {
        throw new Error("unexpected");
      },
    },
  });
  try {
    const token = (await app.inject({ url: "/api/health" })).json().writeToken as string;
    const response = await app.inject({
      method: "POST",
      url: "/api/catalog/verification",
      headers: {
        origin: "http://127.0.0.1:4310",
        "x-mtg-tool-write-token": token,
        "content-type": "application/json",
      },
      payload: {},
    });
    expect(response.statusCode).toBe(202);
    await didStart;
    await app.close();
    expect(error.mock.calls.some((call) => String(call[0]).includes("Catalog verification failed"))).toBe(false);
  } finally {
    error.mockRestore();
    await app.close().catch(() => {});
  }
});

it("rejects collection image hydration while verification is running", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ia-verification-media-"));
  const store: CatalogReadStore = {
    acquire: async () => {
      throw new Error("the media job must not borrow a request reader");
    },
    verificationStatus: () => ({ state: "running", completedAt: null }),
  };
  const app = await buildApp({
    catalogReadStore: store,
    serveWeb: false,
    imageCacheDirectory: directory,
    backupDirectory: "fixture",
    catalogMaintenanceStore: {
      async status() {
        return { active: null, availability: "healthy" };
      },
      async refresh() {
        throw new Error("unexpected");
      },
      async backup() {
        throw new Error("unexpected");
      },
    },
  });
  try {
    const token = (await app.inject({ url: "/api/health" })).json().writeToken as string;
    const response = await app.inject({
      method: "POST",
      url: "/api/media/hydrate/collection",
      headers: {
        origin: "http://127.0.0.1:4310",
        "x-mtg-tool-write-token": token,
        "content-type": "application/json",
      },
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "The app is still checking your card data. Try again in a few minutes." });
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("names a lone verification when it refuses backup or refresh, and both start after it finishes", async () => {
  let state: "verified" | "running" = "verified";
  let finishVerification!: () => void;
  const verificationDone = new Promise<void>((resolve) => {
    finishVerification = resolve;
  });
  const store: CatalogReadStore = {
    async acquire() {
      throw new Error("maintenance guards must not acquire a request reader");
    },
    verificationStatus: () => ({ state, completedAt: null }),
    async verifyNow() {
      state = "running";
      await verificationDone;
      state = "verified";
    },
  };
  const calls: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "ia-verification-jobs-"));
  const app = await buildApp({
    catalogReadStore: store,
    catalogMaintenanceStore: maintenanceStore(calls),
    backupDirectory: directory,
    serveWeb: false,
    imageCacheDirectory: false,
  });
  try {
    const headers = writeHeaders((await app.inject({ url: "/api/health" })).json().writeToken as string);
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification", headers, payload: {} })).statusCode,
    ).toBe(202);
    for (const url of ["/api/system/backup", "/api/catalog/refresh"]) {
      const refused = await app.inject({ method: "POST", url, headers, payload: {} });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({
        error: "The app is still checking your card data. Try again in a few minutes.",
        code: "catalog-verification-running",
      });
    }
    finishVerification();
    await vi.waitFor(async () => {
      expect((await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} })).statusCode).toBe(
        202,
      );
    });
    await vi.waitFor(async () => {
      expect((await app.inject({ url: "/api/system/backup/status" })).json().backup.state).toBe("succeeded");
    });
    expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
      202,
    );
    expect(calls).toEqual(["backup", "refresh"]);
  } finally {
    finishVerification();
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps a failed verification failed and does not report it as running", async () => {
  let state: "verified" | "running" | "failed" = "verified";
  let failVerification!: (error: Error) => void;
  const verificationDone = new Promise<void>((_resolve, reject) => {
    failVerification = reject;
  });
  void verificationDone.catch(() => {});
  const store: CatalogReadStore = {
    async acquire() {
      throw new Error("maintenance guards must not acquire a request reader");
    },
    verificationStatus: () => ({ state, completedAt: null }),
    async verifyNow() {
      state = "running";
      try {
        await verificationDone;
        state = "verified";
      } catch (error) {
        state = "failed";
        throw error;
      }
    },
  };
  const calls: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "ia-verification-failed-"));
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const app = await buildApp({
    catalogReadStore: store,
    catalogMaintenanceStore: maintenanceStore(calls),
    backupDirectory: directory,
    serveWeb: false,
    imageCacheDirectory: false,
  });
  try {
    const headers = writeHeaders((await app.inject({ url: "/api/health" })).json().writeToken as string);
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification", headers, payload: {} })).statusCode,
    ).toBe(202);
    failVerification(new Error("fixture verification failed"));
    await vi.waitFor(() => expect(store.verificationStatus!().state).toBe("failed"));
    const status = await app.inject({ url: "/api/catalog/verification" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ state: "failed" });
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/verification", headers, payload: {} })).statusCode,
    ).toBe(503);
    await vi.waitFor(async () => {
      const started = await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} });
      expect(started.statusCode).toBe(202);
    });
    await vi.waitFor(async () => {
      expect((await app.inject({ url: "/api/system/backup/status" })).json().backup.state).toBe("succeeded");
    });
    expect(calls).toEqual(["backup"]);
  } finally {
    logged.mockRestore();
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not start verification again from status polls or served reads after startup", async () => {
  let running = false;
  const startVerification = vi.fn(() => {
    running = true;
    queueMicrotask(() => {
      running = false;
    });
  });
  const verifyNow = vi.fn(async () => {});
  let acquisitions = 0;
  const store: CatalogReadStore = {
    async acquire() {
      acquisitions++;
      return { release: () => {} } as CatalogReadLease;
    },
    verificationStatus: () => ({ state: running ? "running" : "verified", completedAt: null }),
    startVerification,
    verifyNow,
  };
  const app = await buildApp({ catalogReadStore: store, serveWeb: false, imageCacheDirectory: false });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    await vi.waitFor(() => expect(store.verificationStatus!().state).toBe("verified"));
    expect(startVerification).toHaveBeenCalledOnce();
    for (let poll = 0; poll < 3; poll++) {
      expect((await app.inject({ url: "/api/catalog/verification" })).json().state).toBe("verified");
      expect((await app.inject({ url: "/api/health" })).statusCode).toBe(200);
    }
    expect(acquisitions).toBe(3);
    expect(startVerification).toHaveBeenCalledOnce();
    expect(verifyNow).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("reports measured verification progress only while running, and the failure reason after", async () => {
  let state: "verified" | "running" | "failed" = "running";
  const store: CatalogReadStore = {
    async acquire() {
      throw new Error("status must not acquire a reader");
    },
    verificationStatus: () => ({ state, completedAt: null }),
  };
  const app = await buildApp({ catalogReadStore: store, serveWeb: false, imageCacheDirectory: false });
  try {
    recordCatalogVerificationMessage({
      progress: { phase: "hashing", counter: { completed: 40, total: 100, unit: "bytes" } },
    });
    const running = catalogVerificationStatusSchema.parse(
      (await app.inject({ url: "/api/catalog/verification" })).json(),
    );
    expect(running).toMatchObject({
      state: "running",
      progress: { phase: "hashing", counter: { completed: 40, total: 100, unit: "bytes" } },
    });
    // The counter belongs to the running check, not to the terminal state.
    state = "verified";
    expect(
      (await app.inject({ url: "/api/catalog/verification" })).json().progress,
      "a finished check keeps no stale counter",
    ).toBeUndefined();
    state = "failed";
    recordCatalogVerificationMessage({ error: "Catalog hash mismatch" });
    const failed = catalogVerificationStatusSchema.parse(
      (await app.inject({ url: "/api/catalog/verification" })).json(),
    );
    expect(failed).toMatchObject({ state: "failed", error: "Catalog hash mismatch" });
    // An oversized worker reason is bounded to the wire limit instead of breaking the status.
    recordCatalogVerificationMessage({ error: `  ${"x".repeat(900)}  ` });
    expect(
      catalogVerificationStatusSchema.parse((await app.inject({ url: "/api/catalog/verification" })).json()).error,
    ).toHaveLength(500);
    // A stale progress record cannot leak into a failed status even if one arrives.
    recordCatalogVerificationMessage({ progress: { phase: "checking" } });
    expect((await app.inject({ url: "/api/catalog/verification" })).json().progress).toBeUndefined();
  } finally {
    state = "verified";
    recordCatalogVerificationMessage({});
    await app.close();
  }
});

it("cancel or failure leaves the active catalog in use", async () => {
  const active = {
    snapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
    provider: "scryfall",
    feed: "all_cards",
    providerUpdatedAt: "2026-09-12T12:00:00.000Z",
    retrievedAt: "2026-09-12T12:00:00.000Z",
    contentSha256: "ab".repeat(32),
  };
  let failRefresh: ((error: Error) => void) | undefined;
  const maintenance: CatalogMaintenanceStore = {
    async status() {
      return { active, availability: "healthy" };
    },
    async refresh() {
      return new Promise((_resolve, reject) => {
        failRefresh = reject;
      });
    },
    async backup() {
      throw new Error("unexpected backup");
    },
  };
  const store: CatalogReadStore = {
    async acquire() {
      throw new Error("maintenance guards must not acquire a request reader");
    },
    verificationStatus: () => ({ state: "verified", completedAt: null }),
  };
  const directory = mkdtempSync(join(tmpdir(), "ia230-refresh-keeps-catalog-"));
  const app = await buildApp({
    catalogReadStore: store,
    catalogMaintenanceStore: maintenance,
    backupDirectory: directory,
    serveWeb: false,
    imageCacheDirectory: false,
  });
  const headers = writeHeaders((await app.inject({ url: "/api/health" })).json().writeToken as string);
  async function settledRefresh() {
    for (let attempt = 0; attempt < 50; attempt++) {
      const status = catalogStatusResponseSchema.parse((await app.inject({ url: "/api/catalog/status" })).json());
      if (status.refresh.state !== "running") return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("refresh did not settle");
  }
  try {
    expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
      202,
    );
    await vi.waitFor(() => expect(failRefresh).toBeTypeOf("function"));
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/refresh/cancel", headers, payload: {} })).statusCode,
    ).toBe(202);
    failRefresh!(new Error("cancelled fixture"));
    const cancelled = await settledRefresh();
    expect(cancelled.refresh.state).toBe("cancelled");
    expect(cancelled.active).toEqual(active);

    failRefresh = undefined;
    expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
      202,
    );
    await vi.waitFor(() => expect(failRefresh).toBeTypeOf("function"));
    failRefresh!(new Error("smoke failed"));
    const failed = await settledRefresh();
    expect(failed.refresh).toMatchObject({ state: "failed", error: "smoke failed" });
    expect(failed.active).toEqual(active);
  } finally {
    failRefresh?.(new Error("test cleanup"));
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
