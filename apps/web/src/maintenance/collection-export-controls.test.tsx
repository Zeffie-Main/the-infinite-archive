// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionExportControls } from "./collection-export-controls.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("CollectionExportControls", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = () =>
    act(async () =>
      root.render(
        <CollectionExportControls
          active
          available
          csvExportPath="/api/collection/named/collections/binder-1/export.csv"
          exportTargetKey="binder-1"
          fileName="Alpha Binder"
        />,
      ),
    );

  const button = (match: (button: HTMLButtonElement) => boolean) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(match);

  // Opens the chooser and chooses CSV, then lets the fetch and read settle.
  const exportCsv = async () => {
    await render();
    await act(async () => button((candidate) => candidate.getAttribute("aria-label") === "Export collection")?.click());
    await act(async () => button((candidate) => candidate.textContent?.startsWith("CSV") === true)?.click());
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };

  const toast = () => document.querySelector<HTMLElement>(".deck-message");

  it("refuses a non-CSV 200 and saves nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response("<html>not a csv</html>", { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await exportCsv();

    expect(toast()?.querySelector("span")?.textContent).toBe("The local service did not return a CSV file.");
    expect(click).not.toHaveBeenCalled();
  });

  // Protects walkthrough 4.2 for the header control: a refused export is one
  // bottom-right toast with Dismiss, matching the binder export.
  it("shows a failed header export as the shared bottom-right toast", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "Authored export refusal" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await exportCsv();

    const alerts = document.querySelectorAll(".deck-message");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.getAttribute("role")).toBe("alert");
    expect(alerts[0]?.textContent).toContain("Authored export refusal");
    expect(click, "a failed export must not create a file").not.toHaveBeenCalled();

    await act(async () => toast()?.querySelector<HTMLButtonElement>("button")?.click());
    expect(toast()).toBeNull();
  });

  it("keeps a successful header export unchanged", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response("Name,Quantity\nAlpha,1\n", { status: 200, headers: { "content-type": "text/csv" } }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await exportCsv();

    expect(click).toHaveBeenCalledTimes(1);
    expect(toast()).toBeNull();
  });
});
