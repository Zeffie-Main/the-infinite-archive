// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readApiJson } from "./api/client.js";

vi.mock("./maintenance/useMaintenance.js", () => ({
  useMaintenance: () => ({
    catalogMaintenance: null,
    statusLoaded: true,
    notifyCollectionChanged: async () => {},
    startRefresh: async () => {},
  }),
}));

vi.mock("./maintenance/maintenance-gear.js", async () => {
  const { createElement } = await import("react");
  return {
    MaintenanceGear: ({ writeToken }: { writeToken: string }) =>
      createElement("span", { "data-write-token": writeToken }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalog = {
  snapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: null,
  retrievedAt: "2026-12-10T00:00:00.000Z",
  contentSha256: "a".repeat(64),
  distinctCardNames: 12,
};

const health = (writeToken: string) =>
  new Response(JSON.stringify({ service: "mtg-tool", status: "ok", writeToken, catalog }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const buildStatus = () =>
  new Response(JSON.stringify({ state: "current" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("the shell follows the local service state", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("turns the dot offline, then recovers it with the new write token", async () => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as never;
    let mode: "up" | "down" = "up";
    let token = "token-1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (mode === "down") throw new TypeError("Failed to fetch");
        const path = String(input);
        if (path === "/api/health") return health(token);
        if (path === "/api/build-status") return buildStatus();
        return new Response(JSON.stringify({ error: "unexpected" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const intervals: Array<{ id: number; handler: () => void; delay: number }> = [];
    const cleared = new Set<number>();
    let nextId = 1;
    vi.spyOn(window, "setInterval").mockImplementation(((handler: TimerHandler, delay?: number) => {
      const id = nextId++;
      if (typeof handler === "function") intervals.push({ id, handler: handler as () => void, delay: delay ?? 0 });
      return id;
    }) as typeof window.setInterval);
    vi.spyOn(window, "clearInterval").mockImplementation(((id?: number) => {
      if (typeof id === "number") cleared.add(id);
    }) as typeof window.clearInterval);

    window.location.hash = "#home";
    document.body.innerHTML = '<div id="root"></div>';
    await act(async () => {
      await import("./main.js");
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const dot = () => document.querySelector(".service-state")!;
    const tokenText = () => document.querySelector("[data-write-token]")?.getAttribute("data-write-token");
    expect(dot().textContent).toContain("Cards ready");
    expect(dot().className).toContain("service-state--available");
    expect(dot().className).toContain("visually-hidden");
    expect(tokenText()).toBe("token-1");

    mode = "down";
    await act(async () => {
      await readApiJson("/api/probe").catch(() => undefined);
    });
    expect(dot().textContent).toContain("The app isn't answering");
    expect(dot().className).toContain("service-state--offline");
    expect(dot().className).not.toContain("visually-hidden");
    const poll = intervals.find((entry) => entry.delay === 5_000 && !cleared.has(entry.id));
    expect(poll).toBeTruthy();

    mode = "up";
    token = "token-2";
    await act(async () => {
      poll!.handler();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(dot().textContent).toContain("Cards ready");
    expect(dot().className).toContain("service-state--available");
    expect(dot().className).toContain("visually-hidden");
    expect(tokenText()).toBe("token-2");
    expect(cleared.has(poll!.id)).toBe(true);
  });
});
