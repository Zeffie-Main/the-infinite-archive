// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { CatalogMaintenance } from "../shared/types.js";
import { emptyCatalogServiceText, FirstRunNotice, isFirstRunNoticeVisible } from "./first-run-notice.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());
const renderHtml = (node: ReactNode) => renderToString(node).replaceAll("&#x27;", "'");

const catalog = (availability?: "healthy"): CatalogMaintenance => ({
  active: null,
  ...(availability ? { availability } : {}),
  refresh: { state: "idle" },
});

it("shows the notice only in the first-run state", () => {
  expect(isFirstRunNoticeVisible("empty", { statusLoaded: true, catalogMaintenance: catalog() })).toBe(true);
  expect(isFirstRunNoticeVisible("empty", { statusLoaded: true, catalogMaintenance: catalog("healthy") })).toBe(false);
  expect(isFirstRunNoticeVisible("empty", { statusLoaded: false, catalogMaintenance: catalog() })).toBe(false);
  expect(isFirstRunNoticeVisible("empty", { statusLoaded: true, catalogMaintenance: null })).toBe(false);
  expect(isFirstRunNoticeVisible("available", { statusLoaded: true, catalogMaintenance: catalog("healthy") })).toBe(
    false,
  );
  expect(isFirstRunNoticeVisible("offline", { statusLoaded: true, catalogMaintenance: catalog() })).toBe(false);
});

it("names the top-bar state while health has no cards", () => {
  expect(emptyCatalogServiceText({ state: "running", origin: "included" })).toBe("Setting up the card list");
  expect(emptyCatalogServiceText({ state: "succeeded" })).toBe("Card list ready");
  expect(emptyCatalogServiceText({ state: "running" })).toBe("No cards downloaded yet");
  expect(emptyCatalogServiceText({ state: "failed", origin: "included" })).toBe("No cards downloaded yet");
  expect(emptyCatalogServiceText({ state: "idle" })).toBe("No cards downloaded yet");
  expect(emptyCatalogServiceText(null)).toBe("No cards downloaded yet");
});

const controller = (refresh: {
  state: "idle" | "running" | "succeeded" | "failed";
  error?: string;
  origin?: "included";
}) => ({
  catalogMaintenance: { active: null, refresh },
  startRefresh: vi.fn(async () => undefined),
});

it("asks for the first download and starts the existing refresh", async () => {
  const value = controller({ state: "idle" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<FirstRunNotice {...value} browserOnline />);
    });
    expect(container.textContent).toContain("Download the card list first");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("save binders, decks and wishlists");
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Download the card list");
    await act(async () => {
      button.click();
    });
    expect(value.startRefresh).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("reports download progress and disables a second start", () => {
  const html = renderHtml(<FirstRunNotice {...controller({ state: "running" })} browserOnline />);
  expect(html).toContain("Downloading the card list");
  expect(html).toContain("This can take a few minutes. You can leave the app open.");
  expect(html).not.toContain("Downloading and setting up now.");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Preparing…<\/button>/u);
});

it("shows the included setup with no button and no second sentence, even offline", () => {
  for (const browserOnline of [true, false]) {
    const html = renderHtml(
      <FirstRunNotice {...controller({ state: "running", origin: "included" })} browserOnline={browserOnline} />,
    );
    expect(html).toContain("Setting up The Infinite Archive");
    expect(html).toContain(
      "Unpacking the card list that came with the app. This takes about a minute and needs no internet.",
    );
    expect(html).not.toContain("<button");
    expect(html).not.toContain("You're offline");
    expect(html.match(/<p\b/gu)).toHaveLength(1);
  }
});

it.each(["failed", "idle"] as const)("offers the download when the included data could not be used (%s)", (state) => {
  const html = renderHtml(<FirstRunNotice {...controller({ state, origin: "included" })} browserOnline />);
  expect(html).toContain("Download the card list");
  expect(html).toContain("The card list that came with the app could not be used. Download it to get started.");
  expect(html).toMatch(/<button[^>]*>Download the card list<\/button>/u);
  expect(html).not.toContain("could not be downloaded or set up");
});

it("keeps the offline sentence only when a download is needed", () => {
  const includedFailure = renderHtml(
    <FirstRunNotice {...controller({ state: "failed", origin: "included" })} browserOnline={false} />,
  );
  expect(includedFailure).toContain("You're offline. Connect to the internet to download the card list.");
  expect(includedFailure).toMatch(/<button[^>]*disabled/u);
  const ready = renderHtml(<FirstRunNotice {...controller({ state: "succeeded" })} browserOnline={false} />);
  expect(ready).not.toContain("You're offline");
  const includedRunning = renderHtml(
    <FirstRunNotice {...controller({ state: "running", origin: "included" })} browserOnline={false} />,
  );
  expect(includedRunning).not.toContain("You're offline");
  const downloadRunning = renderHtml(<FirstRunNotice {...controller({ state: "running" })} browserOnline />);
  expect(downloadRunning).not.toContain("You're offline");
});

it("tells the user to restart after the store is selected", () => {
  const html = renderHtml(<FirstRunNotice {...controller({ state: "succeeded" })} browserOnline />);
  expect(html).toContain("Restart The Infinite Archive");
  expect(html).not.toContain("<button");
});

it("shows Restarting in the shell instead of asking for a manual restart", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { headers: { "x-mtg-tool-shell": "1" } })),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<FirstRunNotice {...controller({ state: "succeeded" })} browserOnline />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Restarting…");
    expect(container.textContent).not.toContain("Restart The Infinite Archive");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("names the download or store failure and offers a retry", () => {
  const html = renderHtml(
    <FirstRunNotice {...controller({ state: "failed", error: "Not enough disk space" })} browserOnline />,
  );
  expect(html).toContain("Not enough disk space");
  expect(html).toContain("Try again");
});

it.each(["Not enough disk space.", "Not enough disk space!", "Not enough disk space?"])(
  "strips one trailing punctuation from the failure before its full stop: %s",
  (error) => {
    const html = renderHtml(<FirstRunNotice {...controller({ state: "failed", error })} browserOnline />);
    expect(html).toContain("set up: Not enough disk space. Try again.");
    expect(html).not.toContain("space..");
  },
);
