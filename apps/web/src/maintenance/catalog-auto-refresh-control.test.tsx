// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CatalogAutoRefreshControl } from "./catalog-auto-refresh-control.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mount(fetchMock: typeof fetch, writeToken = "authored-token") {
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<CatalogAutoRefreshControl active writeToken={writeToken} />));
  return { container, unmount: () => act(async () => root.unmount()) };
}

it("loads the saved choice and saves a change with the write token", async () => {
  let enabled = true;
  const fetchMock = vi.fn(async (path: string, options?: RequestInit) => {
    expect(path).toBe("/api/catalog/auto-refresh");
    if (options?.method === "POST") {
      expect(new Headers(options.headers).get("x-mtg-tool-write-token")).toBe("authored-token");
      enabled = JSON.parse(String(options.body)).enabled;
    }
    return Response.json({ supported: true, enabled });
  });
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    const input = container.querySelector("input")!;
    expect(input.checked).toBe(true);
    expect(container.textContent).toContain("Update by itself");
    expect(container.querySelector("h4")?.id).toBe(input.getAttribute("aria-labelledby"));
    expect(container.querySelector("h4")?.textContent).toBe("Update by itself");
    await act(async () => input.click());
    expect(enabled).toBe(false);
    expect(input.checked).toBe(false);
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it("keeps the confirmed choice and shows the reason when saving fails", async () => {
  const fetchMock = vi.fn(async (_path: string, options?: RequestInit) =>
    options?.method === "POST"
      ? Response.json({ error: "Authored failure" }, { status: 500 })
      : Response.json({ supported: true, enabled: true }),
  );
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    const input = container.querySelector("input")!;
    await act(async () => input.click());
    expect(input.checked).toBe(true);
    expect(container.textContent).toContain("Authored failure");
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it("renders nothing when automatic refresh is unsupported", async () => {
  const fetchMock = vi.fn(async () => Response.json({ supported: false, enabled: false }));
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    expect(container.querySelector("input")).toBeNull();
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});
