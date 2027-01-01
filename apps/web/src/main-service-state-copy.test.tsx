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

const health = () =>
  new Response(JSON.stringify({ service: "mtg-tool", status: "ok", writeToken: "token", catalog }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const buildStatus = () =>
  new Response(JSON.stringify({ state: "current" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("the shell's service state copy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("hides the healthy state from sight in the page and shows the failure text", async () => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as never;
    let online = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (!online) throw new TypeError("Failed to fetch");
        const path = String(input);
        if (path === "/api/health") return health();
        if (path === "/api/build-status") return buildStatus();
        return new Response(JSON.stringify({ error: "unexpected" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    vi.spyOn(window, "setInterval").mockImplementation(() => 1 as never);
    vi.spyOn(window, "clearInterval").mockImplementation(() => {});

    window.location.hash = "#home";
    document.body.innerHTML = '<div id="root"></div>';
    await act(async () => {
      await import("./main.js");
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const state = () => document.querySelector(".service-state")!;
    expect(state().getAttribute("role")).toBe("status");
    expect(state().textContent).toContain("Cards ready");
    expect(state().classList.contains("visually-hidden")).toBe(true);
    expect(state().isConnected).toBe(true);

    online = false;
    await act(async () => {
      await readApiJson("/api/probe").catch(() => undefined);
    });
    expect(state().textContent).toContain("The app isn't answering");
    expect(state().classList.contains("visually-hidden")).toBe(false);
  });
});
