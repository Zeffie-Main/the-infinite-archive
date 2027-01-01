// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CatalogMaintenance } from "../shared/types.js";
import {
  maintenanceStatusFailures,
  NO_MAINTENANCE_STATUS_FAILURES,
  readMaintenanceStatuses,
  useMaintenance,
  visibleMaintenanceNotice,
} from "./useMaintenance.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Route = { status: number; body: unknown };

const healthy: Record<string, Route> = {
  "/api/catalog/status": { status: 200, body: { active: null, refresh: { state: "idle" } } },
  "/api/system/backup/status": { status: 200, body: { backup: { state: "idle" } } },
  "/api/media/status": { status: 200, body: { cache: { configured: true }, hydrate: { state: "idle" } } },
  "/api/rules-data/status": { status: 200, body: { supported: false, active: null, refresh: { state: "idle" } } },
};

function serve(overrides: Record<string, Route> = {}): string[] {
  const routes = { ...healthy, ...overrides };
  const seen: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      seen.push(url);
      const route = routes[url];
      if (!route) return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
      return new Response(JSON.stringify(route.body), {
        status: route.status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("reloads validation only after a successful read of a changed Commander profile head", async () => {
  const route = {
    status: 200,
    body: {
      state: "available",
      active: {
        profileId: "commander-rules-2026-10",
        effectiveDate: "2026-10-01",
        artifactSha256: "a".repeat(64),
        sources: [
          {
            kind: "scryfall-oracle-cards",
            url: "https://example.test/commander/oracle",
            retrievedAt: "2026-10-02T03:00:00Z",
            declaredEffectiveDate: "2026-10-01",
            contentSha256: "b".repeat(64),
          },
        ],
        bannedCardCount: 42,
        conditionalRestrictionCount: 0,
        catalogSourceSnapshotId: "11111111-1111-4111-8111-111111111111",
        factsSourceSnapshotId: null,
        installedAt: "2026-10-03T12:00:00Z",
      },
      candidate: null,
      setup: { state: "ready" },
    },
  };
  const url = "/api/commander-profile/status";
  const seen = serve({ [url]: route });
  const onRulesRefreshSucceeded = vi.fn();
  let recheck!: () => Promise<void>;
  function Probe() {
    recheck = useMaintenance({
      serviceAvailable: true,
      writeToken: "token",
      onCatalogRefreshSucceeded: vi.fn(),
      onRulesRefreshSucceeded,
    }).recheckCommanderProfileHead;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    expect(seen.filter((request) => request === url)).toHaveLength(1);
    expect(onRulesRefreshSucceeded).not.toHaveBeenCalled();

    route.body.active.installedAt = "2026-10-04T12:00:00Z";
    await act(recheck);
    expect(onRulesRefreshSucceeded).toHaveBeenCalledTimes(1);

    await act(recheck);
    expect(onRulesRefreshSucceeded).toHaveBeenCalledTimes(1);

    route.status = 503;
    await act(recheck);
    expect(onRulesRefreshSucceeded).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

describe("maintenance status reads", () => {
  it("keeps loading the other statuses when one endpoint fails", async () => {
    serve({ "/api/media/status": { status: 500, body: { error: "image service unavailable" } } });
    const reads = await readMaintenanceStatuses();
    expect(reads.catalog.status).toBe("fulfilled");
    expect(reads.backup.status).toBe("fulfilled");
    expect(reads.rules.status).toBe("fulfilled");
    expect(reads.media.status).toBe("rejected");
    if (reads.media.status === "rejected")
      expect((reads.media.reason as Error).message).toBe("image service unavailable");
  });

  it("does not discard a loaded catalog when another read fails", async () => {
    serve({ "/api/catalog/status": { status: 503, body: { error: "catalog unavailable" } } });
    const reads = await readMaintenanceStatuses();
    expect(reads.catalog.status).toBe("rejected");
    expect(reads.backup.status).toBe("fulfilled");
    expect(reads.media.status).toBe("fulfilled");
    expect(reads.rules.status).toBe("fulfilled");
  });

  it("requests all four status endpoints independently", async () => {
    const seen = serve();
    await readMaintenanceStatuses();
    expect(seen.sort()).toEqual(Object.keys(healthy).sort());
  });

  it("distinguishes an unknown section from a retained stale value", () => {
    const rejected = { status: "rejected", reason: new Error("offline") } as PromiseRejectedResult;
    const reads = { catalog: rejected, backup: rejected, media: rejected, rules: rejected };
    expect(maintenanceStatusFailures(reads, { catalog: null, backup: null, media: null, rules: null })).toEqual({
      catalog: "unknown",
      backup: "unknown",
      media: "unknown",
      rules: "unknown",
    });

    const retainedCatalog: CatalogMaintenance = { active: null, refresh: { state: "idle" } };
    expect(
      maintenanceStatusFailures(reads, {
        catalog: retainedCatalog,
        backup: null,
        media: null,
        rules: null,
      }),
    ).toEqual({ catalog: "stale", backup: "unknown", media: "unknown", rules: "unknown" });
  });

  it("clears a failure once its section reads successfully again", () => {
    const fulfilled = { status: "fulfilled", value: null } as unknown as PromiseFulfilledResult<never>;
    expect(
      maintenanceStatusFailures(
        { catalog: fulfilled, backup: fulfilled, media: fulfilled, rules: fulfilled },
        { catalog: null, backup: null, media: null, rules: null },
      ),
    ).toEqual(NO_MAINTENANCE_STATUS_FAILURES);
  });

  it("keeps a running-job notice over a read failure and clears the failure afterwards", () => {
    const jobNotice = { kind: "info" as const, message: "Catalog refresh started." };
    const failures = { ...NO_MAINTENANCE_STATUS_FAILURES, catalog: "unknown" as const };
    expect(visibleMaintenanceNotice(jobNotice, failures, true)).toBe(jobNotice);
    expect(visibleMaintenanceNotice(jobNotice, failures, false)).toEqual({
      kind: "error",
      message: "Could not read card data status. It is unknown.",
      section: "card-data",
    });
    expect(visibleMaintenanceNotice(jobNotice, NO_MAINTENANCE_STATUS_FAILURES, true)).toBe(jobNotice);
    expect(visibleMaintenanceNotice(null, NO_MAINTENANCE_STATUS_FAILURES, false)).toBeNull();
  });

  it("chooses the settings page of the first failed status read", () => {
    const failures = {
      catalog: null,
      backup: "unknown" as const,
      media: "stale" as const,
      rules: "unknown" as const,
    };
    expect(visibleMaintenanceNotice(null, failures, false)).toMatchObject({ section: "backups" });
    expect(visibleMaintenanceNotice(null, { ...NO_MAINTENANCE_STATUS_FAILURES, media: "stale" }, false)).toMatchObject({
      section: "collection-images",
    });
    expect(
      visibleMaintenanceNotice(null, { ...NO_MAINTENANCE_STATUS_FAILURES, rules: "unknown" }, false),
    ).toMatchObject({ section: "rules" });
  });
});

const maintenanceRoutes: Record<string, unknown> = {
  "/api/catalog/status": { active: null, refresh: { state: "idle" } },
  "/api/system/backup/status": { backup: { state: "idle" } },
  "/api/media/status": { cache: { configured: true }, hydrate: { state: "idle" } },
  "/api/rules-data/status": { supported: false, active: null, refresh: { state: "idle" } },
  "/api/system/storage/status": { supported: true, observation: { state: "idle" } },
  "/api/system/backup/managed/status": { supported: true, enrolled: false },
};

const responseJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("maintenance writes without a write token", () => {
  async function mountProbe(fetchMock: ReturnType<typeof vi.fn>) {
    vi.stubGlobal("fetch", fetchMock);
    let latest!: ReturnType<typeof useMaintenance>;
    function Probe() {
      latest = useMaintenance({
        serviceAvailable: true,
        writeToken: "",
        onCatalogRefreshSucceeded: vi.fn(),
        onRulesRefreshSucceeded: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    return { latest: () => latest, root };
  }

  function serveEnrollment(health: () => Promise<Response>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "/api/health") return health();
      if (url === "/api/system/backup/managed/enroll")
        return responseJson({ supported: true, enrolled: true, destinationDirectory: "D:\\Archive Backups" });
      if (url in maintenanceRoutes) return responseJson(maintenanceRoutes[url]);
      return responseJson({ error: "unexpected" }, 404);
    });
    return { fetchMock, calls };
  }

  it("fetches a write token and enrolls once when the session has none", async () => {
    const { fetchMock, calls } = serveEnrollment(async () => responseJson({ writeToken: "fresh-token" }));
    const { latest, root } = await mountProbe(fetchMock);
    try {
      let result = false;
      await act(async () => {
        result = await latest().enrollManagedReplacement();
      });
      expect(result).toBe(true);
      expect(calls.filter((call) => call.url === "/api/health")).toHaveLength(1);
      const posts = calls.filter((call) => call.url === "/api/system/backup/managed/enroll");
      expect(posts).toHaveLength(1);
      expect(new Headers(posts[0]?.init?.headers).get("x-mtg-tool-write-token")).toBe("fresh-token");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("enrolls once when double-clicked while the token is fetched", async () => {
    let release!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchMock, calls } = serveEnrollment(async () => {
      await tokenGate;
      return responseJson({ writeToken: "fresh-token" });
    });
    const { latest, root } = await mountProbe(fetchMock);
    try {
      let first!: Promise<boolean>;
      let second!: Promise<boolean>;
      await act(async () => {
        first = latest().enrollManagedReplacement();
        second = latest().enrollManagedReplacement();
      });
      release();
      let results: boolean[] = [];
      await act(async () => {
        results = await Promise.all([first, second]);
      });
      expect(results).toEqual([true, false]);
      expect(calls.filter((call) => call.url === "/api/health")).toHaveLength(1);
      expect(calls.filter((call) => call.url === "/api/system/backup/managed/enroll")).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("maintenance request failures", () => {
  type MutableState = { catalog?: string; backup?: string; media?: string };

  function statusRoutes(state: MutableState) {
    return {
      "/api/catalog/status": () => ({
        status: 200,
        body: { active: null, refresh: { state: state.catalog ?? "idle" } },
      }),
      "/api/system/backup/status": () => ({
        status: 200,
        body: { backup: { state: state.backup ?? "idle" } },
      }),
      "/api/media/status": () => ({
        status: 200,
        body: { cache: { configured: true }, hydrate: { state: state.media ?? "idle" } },
      }),
      "/api/rules-data/status": () => ({
        status: 200,
        body: { supported: false, active: null, refresh: { state: "idle" } },
      }),
      "/api/system/storage/status": () => ({ status: 200, body: { supported: true, observation: { state: "idle" } } }),
      "/api/system/backup/managed/status": () => ({ status: 200, body: { supported: true, enrolled: false } }),
    };
  }

  async function mountMaintenance(routes: Record<string, Route | (() => Route)> = {}) {
    const state: MutableState = {};
    const resolvedRoutes: Record<string, Route | (() => Route)> = { ...statusRoutes(state), ...routes };
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const configured = resolvedRoutes[url];
      if (!configured) return responseJson({ error: "unexpected" }, 404);
      const route = typeof configured === "function" ? configured() : configured;
      return responseJson(route.body, route.status);
    });
    vi.stubGlobal("fetch", fetchMock);
    let latest!: ReturnType<typeof useMaintenance>;
    function Probe() {
      latest = useMaintenance({
        serviceAvailable: true,
        writeToken: "token",
        onCatalogRefreshSucceeded: vi.fn(),
        onRulesRefreshSucceeded: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    return { latest: () => latest, root, calls };
  }

  it("turns a 409 start refusal into information and clears it when the running job ends", async () => {
    const state: MutableState = { catalog: "idle" };
    const { latest, root, calls } = await mountMaintenance({
      "/api/catalog/status": () => ({
        status: 200,
        body: { active: null, refresh: { state: state.catalog ?? "idle" } },
      }),
      "/api/catalog/refresh": () => {
        state.catalog = "running";
        return { status: 409, body: { error: "A card data update is already running" } };
      },
    });
    try {
      const readsBefore = calls.filter((url) => url === "/api/catalog/status").length;
      await act(async () => {
        await latest().startRefresh();
      });
      expect(latest().operationNotice).toEqual({
        kind: "info",
        message: "A card data update is already running",
        section: "card-data",
      });
      expect(latest().catalogMaintenance?.refresh.state).toBe("running");
      expect(calls.filter((url) => url === "/api/catalog/status").length).toBeGreaterThan(readsBefore);

      state.catalog = "idle";
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
      });
      expect(latest().operationNotice).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a 500 start failure as an error notice for card data", async () => {
    const { latest, root } = await mountMaintenance({
      "/api/catalog/refresh": { status: 500, body: { error: "Card data could not be updated." } },
    });
    try {
      await act(async () => {
        await latest().startRefresh();
      });
      expect(latest().operationNotice).toEqual({
        kind: "error",
        message: "Card data could not be updated.",
        section: "card-data",
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a failed backup as an error notice for backups", async () => {
    const { latest, root } = await mountMaintenance({
      "/api/system/backup": { status: 500, body: { error: "Backup folder is unavailable." } },
    });
    try {
      let accepted = true;
      await act(async () => {
        accepted = await latest().startBackup();
      });
      expect(accepted).toBe(false);
      expect(latest().operationNotice).toEqual({
        kind: "error",
        message: "Backup folder is unavailable.",
        section: "backups",
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
