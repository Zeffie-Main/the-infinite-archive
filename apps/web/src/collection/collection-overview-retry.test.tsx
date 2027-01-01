// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionOverview } from "./CollectionOverview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("overview load-error Retry", () => {
  let container: HTMLDivElement;
  let root: Root;
  let calls: Record<string, number>;
  let failures: Record<string, number>;
  let release: (() => void) | null;

  beforeEach(() => {
    calls = {};
    failures = {};
    release = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        calls[path] = (calls[path] ?? 0) + 1;
        if (path.includes("/api/physical/locations") && release === null && calls[path]! > 1 && !failures[path]) {
          await new Promise<void>((resolve) => (release = resolve));
        }
        if ((failures[path] ?? 0) > 0) {
          failures[path]!--;
          return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
        }
        return path.includes("/api/collection/named/collections")
          ? new Response(JSON.stringify({ state: "available", collections: [] }))
          : new Response(
              JSON.stringify({
                state: "available",
                sourceHeads: [],
                ownedQuantity: 0,
                binderQuantity: 0,
                registeredQuantity: 0,
                locations: [],
              }),
            );
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = () =>
    act(async () =>
      root.render(
        <CollectionOverview
          active
          serviceAvailable
          writeToken="t"
          reloadSignal={0}
          onSelectMain={() => {}}
          onSelectNamed={() => {}}
          onImportApplied={() => {}}
          onCollectionChanged={() => {}}
          retirementPending={false}
          onRequestRetire={() => {}}
          focusImport={false}
          locationView="binders"
          onSelectLocationView={() => {}}
        />,
      ),
    );
  const retry = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label) as
      | HTMLButtonElement
      | undefined;

  it("re-requests copy locations, is busy while loading, and clears the error on success", async () => {
    failures["/api/physical/locations"] = 1;
    await render();
    expect(container.textContent).toContain("Copy counts unavailable. Internal Server Error");
    const first = calls["/api/physical/locations"];
    const trigger = retry("Retry copy locations")!;
    trigger.focus();
    await act(async () => trigger.click());
    expect(calls["/api/physical/locations"]).toBe(first! + 1);
    expect(document.activeElement).toBe(retry("Retrying copy locations"));
    const busy = retry("Retrying copy locations")!;
    busy.focus();
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    await act(async () => busy.click());
    expect(calls["/api/physical/locations"]).toBe(first! + 1);
    expect(document.activeElement).toBe(busy);
    await act(async () => release?.());
    expect(container.textContent).not.toContain("Copy counts unavailable");
  });

  it("re-requests the collection list and clears its error on success", async () => {
    failures["/api/collection/named/collections"] = 1;
    await render();
    expect(container.textContent).toContain("Could not load collections");
    await act(async () => retry("Retry")!.click());
    expect(container.textContent).not.toContain("Could not load collections");
    expect(calls["/api/collection/named/collections"]).toBe(2);
  });
});
