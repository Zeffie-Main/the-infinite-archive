// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionOverview } from "./CollectionOverview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("overview import overlay on navigation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path.includes("/api/collection/named/collections")
          ? new Response(JSON.stringify({ state: "available", collections: [] }))
          : new Response(JSON.stringify({ state: "unavailable", reason: "allocation-schema-unsupported" })),
      ),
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

  const render = (active: boolean, focusImport: boolean) =>
    act(async () =>
      root.render(
        <CollectionOverview
          active={active}
          serviceAvailable
          writeToken="t"
          reloadSignal={0}
          onSelectMain={() => {}}
          onSelectNamed={() => {}}
          onImportApplied={() => {}}
          onCollectionChanged={() => {}}
          retirementPending={false}
          onRequestRetire={() => {}}
          focusImport={focusImport}
          locationView="binders"
          onSelectLocationView={() => {}}
        />,
      ),
    );

  const sheet = () => container.querySelector("dialog.collection-import-sheet");
  const region = () => container.querySelector("#collection-import-region");

  async function dropOnOverview(file: File) {
    const section = container.querySelector("section.collection-overview")!;
    const dataTransfer = { types: ["Files"], files: [file], dropEffect: "" };
    await act(async () => {
      for (const type of ["dragover", "drop"]) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        section.dispatchEvent(event);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("closes the import overlay when the overview becomes inactive and keeps the draft", async () => {
    await render(true, true);
    expect(sheet()).not.toBeNull();
    // Import opens on Text; this retained-draft case stages CSV explicitly.
    const csv = [...container.querySelectorAll("label")].find((label) => label.textContent?.trim() === "CSV file");
    await act(async () => csv?.querySelector<HTMLInputElement>("input")?.click());
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import CSV"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "quantity,name\n2,Sol Ring\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await render(false, false);
    expect(sheet()).toBeNull();
    expect(region()?.hasAttribute("hidden")).toBe(true);
    expect(document.body.style.overflow).toBe("");

    await render(true, false);
    expect(sheet()).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Collection options"]')!;
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const importAction = document.querySelector<HTMLButtonElement>(
      '#collection-options-menu button[aria-label="Import"]',
    )!;
    await act(async () => importAction.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(sheet()).not.toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import CSV"]')?.value).toBe(
      "quantity,name\n2,Sol Ring\n",
    );
  });

  it("accepts a dropped .txt file", async () => {
    await render(true, false);
    await dropOnOverview(new File(["4 Sol Ring"], "collection.txt", { type: "text/plain" }));
    expect(sheet()).not.toBeNull();
    expect(container.querySelector(".collection-import-source-summary")?.textContent).toContain("collection.txt");
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import text"]')?.value).toBe(
      "4 Sol Ring",
    );
  });

  it("refuses a dropped .png file", async () => {
    await render(true, false);
    await dropOnOverview(new File(["not a collection"], "art.png", { type: "image/png" }));
    expect(sheet()).toBeNull();
    expect(container.querySelector(".collection-options__notice")?.textContent).toContain(
      "Drop a TXT or CSV file to import a collection.",
    );
  });
});
