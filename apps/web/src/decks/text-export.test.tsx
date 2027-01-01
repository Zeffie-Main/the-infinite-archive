// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckTextExportDialog } from "./text-export.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";

describe("DeckTextExportDialog CSV download", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = (unsavedChanges = false) =>
    act(async () =>
      root.render(
        <DeckTextExportDialog
          deckId={deckId}
          versionId={versionId}
          title="Fixture Deck"
          unsavedChanges={unsavedChanges}
          onClose={() => {}}
        />,
      ),
    );
  const button = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label);
  const settle = async () => {
    for (let tick = 0; tick < 3; tick++) {
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  };

  it("shows an unsupported board error once without offering names-only export", async () => {
    const boardError = "This text format cannot preserve the maybeboard board; export is unavailable for this deck.";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: boardError }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    await render();
    await settle();

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.querySelector("p")?.textContent).toBe(boardError);
    expect(alert?.textContent?.split(boardError)).toHaveLength(2);
    expect(button("Export without printings")).toBeUndefined();
    expect(button("Retry")).toBeDefined();
  });

  it("offers names-only export for a printing error and requests includePrintings=false", async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        requested.push(path);
        if (path.includes("includePrintings=false"))
          return new Response("1 Fixture Card", { status: 200, headers: { "content-type": "text/plain" } });
        return new Response(
          JSON.stringify({ error: "An exact deck printing is no longer available in the active paper catalog." }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }),
    );

    await render();
    await settle();

    const namesOnly = button("Export without printings");
    expect(namesOnly).toBeDefined();
    await act(async () => namesOnly?.click());
    await settle();

    expect(requested.some((path) => path.includes("includePrintings=false"))).toBe(true);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("says the export excludes unsaved changes only when asked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("1 Fixture Card", { status: 200, headers: { "content-type": "text/plain" } })),
    );

    await render(true);
    await settle();
    expect(document.querySelector("dialog")?.textContent).toContain(
      "Exports the saved version. Unsaved changes are not included.",
    );

    await render(false);
    await settle();
    expect(document.querySelector("dialog")?.textContent).not.toContain("Exports the saved version.");
  });

  it("shows no alert for a successful export", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("1 Fixture Card", { status: 200, headers: { "content-type": "text/plain" } })),
    );

    await render();
    await settle();

    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(button("Download .txt")?.disabled).toBe(false);
  });

  it("refuses a non-CSV 200 and saves nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path.includes("/export/deck.csv")
          ? new Response("<html>not a csv</html>", { status: 200, headers: { "content-type": "text/html" } })
          : new Response("1 Fixture Card", { status: 200, headers: { "content-type": "text/plain" } }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await render();
    await settle();
    await act(async () => button("Download .csv")?.click());
    await settle();

    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The local service did not return a CSV file.");
    expect(click).not.toHaveBeenCalled();
  });
});
