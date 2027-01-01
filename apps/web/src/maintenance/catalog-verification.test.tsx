// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { CatalogVerification } from "./catalog-verification.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

it("announces pending verification and keeps Verify now disabled until status is known", () => {
  const html = renderToString(<CatalogVerification active writeToken="token" />);
  expect(html).toContain('role="status"');
  expect(html).toContain("Checking…");
  expect(html).toContain("Check the database again");
  expect(html).toMatch(/<button[^>]*disabled/u);
});

it("starts a guarded verification and presents its running state", async () => {
  const fetchMock = vi.fn(
    async (_url: unknown, options?: RequestInit) =>
      new Response(
        JSON.stringify(options?.method === "POST" ? { state: "running" } : { state: "verified", completedAt: null }),
        { status: options?.method === "POST" ? 202 : 200, headers: { "content-type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<CatalogVerification active writeToken="token" />);
    });
    const button = container.querySelector("button")!;
    expect(button.disabled).toBe(false);
    await act(async () => {
      button.click();
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Checking the card database in the background.",
    );
    expect(button.disabled).toBe(true);
    const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST")!;
    expect(new Headers(post[1]?.headers).get("x-mtg-tool-write-token")).toBe("token");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("reports failed verification and disables the action", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ state: "failed", completedAt: null }), { status: 200 })),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<CatalogVerification active writeToken="token" />);
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "The app stopped using this card database.",
    );
    expect(container.querySelector("button")?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

async function renderVerification(status: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(status), { status: 200, headers: { "content-type": "application/json" } }),
    ),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<CatalogVerification active writeToken="token" />);
  });
  return {
    container,
    async dispose() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it("shows Working… with an indeterminate bar when no measured verification progress exists", async () => {
  const view = await renderVerification({ state: "running", completedAt: null });
  try {
    const phase = view.container.querySelector(".refresh-progress-phase");
    expect(phase?.textContent).toBe("Working…");
    expect(phase?.getAttribute("role")).toBe("status");
    const bar = view.container.querySelector("progress")!;
    expect(bar.hasAttribute("value")).toBe(false);
    expect(bar.hasAttribute("max")).toBe(false);
    expect(bar.getAttribute("aria-label")).toBe("Card database check: Working…");
    expect(view.container.querySelector(".refresh-progress-detail")).toBeNull();
  } finally {
    await view.dispose();
  }
});

it("shows measured hash bytes as a determinate verification bar", async () => {
  const view = await renderVerification({
    state: "running",
    completedAt: null,
    progress: { phase: "hashing", counter: { completed: 40 * 1024 * 1024, total: 100 * 1024 * 1024, unit: "bytes" } },
  });
  try {
    const bar = view.container.querySelector("progress")!;
    expect(bar.getAttribute("value")).toBe(String(40 * 1024 * 1024));
    expect(bar.getAttribute("max")).toBe(String(100 * 1024 * 1024));
    expect(view.container.querySelector(".refresh-progress-phase")?.textContent).toBe("Checking the new catalog");
    expect(view.container.querySelector(".refresh-progress-detail")?.textContent).toBe("Checked 40.0 MiB of 100.0 MiB");
    expect(view.container.textContent).not.toContain("%");
  } finally {
    await view.dispose();
  }
});

it("shows checked records without inventing a total", async () => {
  const view = await renderVerification({
    state: "running",
    completedAt: null,
    progress: { phase: "checking", counter: { completed: 1_200, unit: "records" } },
  });
  try {
    const bar = view.container.querySelector("progress")!;
    expect(bar.hasAttribute("value")).toBe(false);
    expect(view.container.querySelector(".refresh-progress-phase")?.textContent).toBe("Checking the new catalog");
    expect(view.container.querySelector(".refresh-progress-detail")?.textContent).toBe("1,200 records checked");
  } finally {
    await view.dispose();
  }
});

it("shows the failed verification reason and keeps the action disabled", async () => {
  const view = await renderVerification({ state: "failed", completedAt: null, error: "Catalog hash mismatch." });
  try {
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe(
      "The check failed: Catalog hash mismatch. The app stopped using this card database. Restore a backup or rebuild it.",
    );
    expect(view.container.querySelector("progress")).toBeNull();
    expect(view.container.querySelector("button")?.disabled).toBe(true);
  } finally {
    await view.dispose();
  }
});

it("shows the completed verification result and drops the progress bar", async () => {
  const view = await renderVerification({
    state: "verified",
    completedAt: "2026-12-01T12:00:00.000Z",
    progress: { phase: "checking", counter: { completed: 1_200, unit: "records" } },
  });
  try {
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe("The card database is not damaged.");
    expect(view.container.querySelector("progress")).toBeNull();
    expect(view.container.textContent).toContain("Last checked:");
  } finally {
    await view.dispose();
  }
});
