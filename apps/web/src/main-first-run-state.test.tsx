// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const setup = vi.hoisted(() => ({
  refresh: { state: "succeeded", startedAt: "2026-12-29T00:00:00.000Z" } as Record<string, unknown>,
}));

vi.mock("./maintenance/useMaintenance.js", () => ({
  useMaintenance: () => ({
    catalogMaintenance: { active: null, availability: undefined, refresh: setup.refresh },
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

describe("the shell's first-run service state", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows Card list ready with the available dot and makes no Home status request", async () => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as never;
    let statusCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/health") {
          return Response.json({ service: "mtg-tool", status: "ok", writeToken: "token", catalog: null });
        }
        if (path === "/api/build-status") return Response.json({ state: "current" });
        if (path === "/api/catalog/status") statusCalls += 1;
        return Response.json({ error: "unexpected" }, { status: 404 });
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
    const state = document.querySelector(".service-state")!;
    expect(state.textContent).toContain("Card list ready");
    expect(state.className).toContain("service-state--available");
    expect(state.className).not.toContain("service-state--offline");
    expect(statusCalls).toBe(0);
    expect(document.querySelector(".home-getting-started")?.textContent).toContain("Deck builderReady");
  });
});
