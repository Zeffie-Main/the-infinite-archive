// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SheetDialog } from "../shared/sheet.js";
import type { ImportPreview, NamedImportPreview } from "../shared/types.js";
import {
  CollectionImportPanel,
  canStartCollectionImport,
  ImportProgressDialog,
  importSuccessNotice,
} from "./collection-import-panel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const readyReplace = {
  stage: "destination" as const,
  active: true,
  serviceAvailable: true,
  writeToken: "write-token",
  fileText: "quantity,name\n2,Sol Ring\n",
  sourceLabel: "binder.csv",
  destinationReady: true,
  busy: false,
};

function preview(overrides: Partial<ImportPreview> = {}): ImportPreview {
  return {
    format: "generic-collection-csv",
    adapterVersion: "1",
    sourceContentSha256: "a".repeat(64),
    contentSha256: "b".repeat(64),
    sourceBytes: 24,
    state: "ready",
    headers: ["quantity", "name"],
    summary: {
      sourceRows: 1,
      parsedQuantity: 2,
      matchedRows: 1,
      matchedQuantity: 2,
      ambiguousRows: 0,
      unresolvedRows: 0,
      invalidRows: 0,
      reviewQuantity: 0,
    },
    issues: [],
    issueCount: 0,
    hasErrors: false,
    hasWarnings: false,
    reviewRows: [],
    reviewRowCount: 0,
    expectedActiveSnapshotId: null,
    ...overrides,
  };
}

const json = (value: object) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/** Import opens on plain Text, like ManaBox; CSV test drafts opt in explicitly. */
async function selectCsv(root: HTMLElement) {
  const label = [...root.querySelectorAll("label")].find((element) => element.textContent?.trim() === "CSV file");
  const input = label?.querySelector<HTMLInputElement>("input");
  if (!input) throw new Error("missing CSV radio");
  await act(async () => input.click());
}

describe("collection import additive confirmation", () => {
  it("starts the imported apply immediately from a ready destination", () => {
    expect(canStartCollectionImport(readyReplace)).toBe(true);
    expect(canStartCollectionImport({ ...readyReplace, stage: "input" })).toBe(false);
    expect(canStartCollectionImport({ ...readyReplace, destinationReady: false })).toBe(false);
    expect(canStartCollectionImport({ ...readyReplace, busy: true })).toBe(false);
    expect(canStartCollectionImport({ ...readyReplace, writeToken: "" })).toBe(false);
  });

  it("carries the warning count and first warnings into the success result", () => {
    const notice = importSuccessNotice(
      "2 copies from 1 row are now active in Binder.",
      2,
      preview({
        issueCount: 2,
        hasWarnings: true,
        issues: [
          {
            severity: "warning",
            code: "unknown-column",
            message: "Unknown column is preserved as source metadata.",
            rowNumber: 1,
          },
          {
            severity: "warning",
            code: "incomplete-printing-reference",
            message: "Set code and collector number should be supplied together.",
            rowNumber: 2,
          },
        ],
      }),
    );
    expect(notice).toMatchObject({
      message: "2 copies from 1 row are now active in Binder.",
      quantity: 2,
      warningCount: 2,
    });
    expect(notice.warnings).toHaveLength(2);
    expect(notice.warnings[0]).toEqual({
      code: "unknown-column",
      message: "Unknown column is preserved as source metadata.",
      rowNumber: 1,
    });
  });
});

describe("collection import progress", () => {
  const render = (stage: "reviewing" | "importing") =>
    renderToString(<ImportProgressDialog stage={stage} onCancel={() => {}} />);

  it("shows the same centred progress surface while reviewing, with a safe cancel", () => {
    const html = render("reviewing");
    const text = html.replace(/<!-- -->/gu, "").replace(/<[^>]*>/gu, "");
    expect(text).toContain("Importing cards…");
    expect(text).toContain("Checking the file…");
    expect(text).toContain("Nothing is saved until this check finishes.");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain(">Cancel</button>");
    expect(html).not.toContain('disabled=""');
  });

  it("keeps the overlay but disables cancel once the save is dispatched", () => {
    const html = render("importing");
    const text = html.replace(/<!-- -->/gu, "").replace(/<[^>]*>/gu, "");
    expect(text).toContain("Saving…");
    expect(text).toContain("The save is already running and cannot be cancelled.");
    expect(html).toContain('disabled=""');
  });
});

describe("collection import polled progress", () => {
  const importId = "11111111-1111-4111-8111-111111111111";
  let container: HTMLDivElement;
  let root: Root | null = null;

  const json = (value: object) =>
    new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const notFound = () =>
    new Response(JSON.stringify({ error: "Import progress not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });

  async function mountProgress(fetch: ReturnType<typeof vi.fn>) {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetch);
    container = document.createElement("div");
    document.body.append(container);
    const mounted = createRoot(container);
    root = mounted;
    await act(async () =>
      mounted.render(<ImportProgressDialog stage="reviewing" importId={importId} onCancel={() => {}} />),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    const mounted = root;
    root = null;
    if (mounted) await act(async () => mounted.unmount());
    container?.remove();
  });

  it("drives the bar width and aria-valuenow from the polled percent", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ phase: "matching", completed: 50, total: 100, percent: 30, done: false }))
      .mockResolvedValueOnce(json({ phase: "saving", completed: 100, total: 100, percent: 95, done: false }));
    await mountProgress(fetch);

    const bar = container.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("30");
    expect(bar.getAttribute("aria-valuetext")).toContain("30%");
    expect(bar.querySelector<HTMLElement>(".collection-import-progress-bar")!.style.width).toBe("30%");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.querySelector<HTMLElement>(".collection-import-progress-bar")!.style.width).toBe("95%");
    // The commit has no measured percent: name the phase and show no number.
    expect(bar.getAttribute("aria-valuetext")).toBe("Saving…");
    expect(container.querySelector(".collection-import-progress-percent")).toBeNull();
    expect(container.querySelector('[role="status"]')!.textContent).toBe("Saving…");
  });

  it("stops polling after ten consecutive 404s and keeps the last measured value", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ phase: "matching", completed: 50, total: 100, percent: 30, done: false }))
      .mockImplementation(async () => notFound());
    await mountProgress(fetch);
    const bar = container.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("30");

    // Ten misses end the poll; the two extra turns must not schedule another.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
    }
    expect(fetch).toHaveBeenCalledTimes(11);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(fetch).toHaveBeenCalledTimes(11);
    expect(bar.getAttribute("aria-valuenow")).toBe("30");
  });

  it("keeps polling through 404s until the preview registers the id, then keeps the ten-miss stop", async () => {
    let registered = false;
    const fetch = vi.fn(async () =>
      registered ? json({ phase: "matching", completed: 1, total: 2, percent: 30, done: false }) : notFound(),
    );
    await mountProgress(fetch);

    // 12 misses (~3 s) exceed the old ten-miss stop; the registration grace keeps polling.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
    }
    expect(fetch).toHaveBeenCalledTimes(13);
    const bar = container.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("0");

    registered = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("30");

    // The grace ends at the first success: ten later 404s still stop the poll.
    registered = false;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
    }
    expect(fetch).toHaveBeenCalledTimes(24);
    expect(bar.getAttribute("aria-valuenow")).toBe("30");
  });

  it("stops a poll whose id never registers at the registration ceiling", async () => {
    const fetch = vi.fn(async () => notFound());
    await mountProgress(fetch);

    // 120 misses is the ~30 s grace; no more polls run after it.
    for (let attempt = 0; attempt < 121; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
    }
    expect(fetch).toHaveBeenCalledTimes(120);
  });

  it("stops polling when the dialog unmounts", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async () => json({ phase: "matching", completed: 1, total: 10, percent: 10, done: false }));
    await mountProgress(fetch);
    expect(fetch).toHaveBeenCalledTimes(1);

    const mounted = root!;
    root = null;
    await act(async () => mounted.unmount());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("collection import overlay", () => {
  const panel = (open: boolean) =>
    renderToString(
      <CollectionImportPanel
        active
        mode="named"
        writeToken="t"
        serviceAvailable
        destinations={[]}
        invalidationSignal={0}
        open={open}
        onClose={() => {}}
        onApplied={() => {}}
        onCollectionChanged={() => {}}
      />,
    );

  it("renders nothing while closed, so the draft never shows through", () => {
    expect(panel(false)).not.toContain("<dialog");
  });

  it("opens as a square sheet with grouped actions and no unsupported language picker", () => {
    const html = panel(true);
    const text = html.replace(/<!-- -->/gu, "").replace(/<[^>]*>/gu, " ");
    expect(html).toContain("collection-import-sheet");
    for (const label of ["Import", "Text", "CSV file", "From file", "Paste", "Help", "Cancel", "Review import"]) {
      expect(text).toContain(label);
    }
    expect(text).not.toContain("Card name language");
    expect(html).toContain('aria-label="Import text"');
  });

  it("renders no ManaBox product mention in the import sheet", () => {
    expect(panel(true)).not.toMatch(/manabox/i);
  });
});

describe("import overlay scroll lock", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.style.overflow = "";
  });

  it("restores body scrolling when the sheet and progress dialog unmount together", async () => {
    document.body.style.overflow = "";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <>
          <SheetDialog title="Import" onClose={() => {}}>
            <p>Draft</p>
          </SheetDialog>
          <ImportProgressDialog stage="importing" onCancel={() => {}} />
        </>,
      ),
    );
    expect(document.documentElement.style.overflow).toBe("hidden");
    await act(async () => root.unmount());
    expect(document.documentElement.style.overflow).toBe("");
  });
});

describe("collection import binder tile", () => {
  const binderId = "22222222-2222-4222-8222-222222222222";
  let container: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function renderTile(totalQuantity?: number) {
    const fetch = vi.fn(async () => json(preview()));
    vi.stubGlobal("fetch", fetch);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <CollectionImportPanel
          active
          mode="named"
          writeToken="t"
          serviceAvailable
          destinations={[{ collectionId: binderId, displayName: "Binder A", kind: "import", totalQuantity }]}
          invalidationSignal={0}
          open
          onClose={() => {}}
          onApplied={() => {}}
          onCollectionChanged={() => {}}
        />,
      ),
    );
    await selectCsv(container);
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import CSV"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "quantity,name\n2,Sol Ring\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector("form.collection-import-form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(container.querySelector(`[data-collection-id="${binderId}"]`)).not.toBeNull());
    return container.querySelector<HTMLButtonElement>(`[data-collection-id="${binderId}"]`)!;
  }

  it("names the binder's card count in the tile's accessible label", async () => {
    const tile = await renderTile(2);
    expect(tile.getAttribute("aria-label")).toBe("Binder A, 2 cards");
  });

  it("shows the shared binder card with its count and no replace warning", async () => {
    const tile = await renderTile(2);
    expect(tile.textContent).toContain("Binder A");
    expect(tile.textContent).toContain("2 cards");
    expect(tile.textContent).not.toContain("Replace");
  });

  it.each([
    { totalQuantity: 0, label: "Binder A, 0 cards" },
    { totalQuantity: 1, label: "Binder A, 1 card" },
    { totalQuantity: undefined, label: "Binder A" },
  ])("labels a tile with totalQuantity $totalQuantity and never invents a count", async ({ totalQuantity, label }) => {
    const tile = await renderTile(totalQuantity);
    expect(tile.getAttribute("aria-label")).toBe(label);
    expect(tile.textContent).not.toContain("Replace");
  });
});

describe("collection import validation and chooser wording", () => {
  const binderId = "22222222-2222-4222-8222-222222222222";
  let container: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function mountPanel(
    fetch: ReturnType<typeof vi.fn>,
    onClose: () => void = () => {},
    destinations: Array<{
      collectionId: string;
      displayName: string;
      kind: "import" | "manual";
      totalQuantity: number;
    }> = [{ collectionId: binderId, displayName: "Binder A", kind: "import", totalQuantity: 2 }],
  ) {
    vi.stubGlobal("fetch", fetch);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = (options = destinations) =>
      act(async () =>
        root.render(
          <CollectionImportPanel
            active
            mode="named"
            writeToken="t"
            serviceAvailable
            destinations={options}
            invalidationSignal={0}
            open
            onClose={onClose}
            onApplied={() => {}}
            onCollectionChanged={() => {}}
          />,
        ),
      );
    await render();
    return render;
  }

  async function stageCsv(value: string) {
    await selectCsv(container);
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import CSV"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, value);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function pressOk() {
    await act(async () => {
      container
        .querySelector("form.collection-import-form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  }

  async function pickFile(file: File) {
    const input = container.querySelector<HTMLInputElement>('dialog.collection-import-sheet input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const radios = () => [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];

  it("offers TXT and CSV files together in the picker", async () => {
    await mountPanel(vi.fn(async () => json(preview())));
    const input = container.querySelector<HTMLInputElement>('dialog.collection-import-sheet input[type="file"]')!;
    expect(input.getAttribute("accept")).toBe(".txt,.csv,text/plain,text/csv");
  });

  it("reads a picked .txt as text and selects Text while CSV is selected", async () => {
    await mountPanel(vi.fn(async () => json(preview())));
    await selectCsv(container);
    await pickFile(new File(["4 Sol Ring"], "list.txt", { type: "text/plain" }));
    const [text, csv] = radios();
    expect(text!.checked).toBe(true);
    expect(csv!.checked).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import text"]')?.value).toBe(
      "4 Sol Ring",
    );
  });

  it("reads a picked .csv as CSV while Text is selected", async () => {
    await mountPanel(vi.fn(async () => json(preview())));
    await pickFile(new File(["quantity,name\n2,Sol Ring\n"], "list.csv", { type: "text/plain" }));
    const [text, csv] = radios();
    expect(csv!.checked).toBe(true);
    expect(text!.checked).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import CSV"]')?.value).toBe(
      "quantity,name\n2,Sol Ring\n",
    );
  });

  it("reads a .txt whose first line is a CSV header as CSV", async () => {
    await mountPanel(vi.fn(async () => json(preview())));
    const contents = '\uFEFF "Quantity", "Card Name" \r\n2, Sol Ring\r\n';
    await pickFile(new File([contents], "list.txt", { type: "text/plain" }));
    const [text, csv] = radios();
    expect(csv!.checked).toBe(true);
    expect(text!.checked).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import CSV"]')?.value).toBe(contents);
  });

  it("keeps a card list with commas as text", async () => {
    await mountPanel(vi.fn(async () => json(preview())));
    await selectCsv(container);
    await pickFile(new File(["1 Borrowing 100,000 Arrows"], "cards.txt", { type: "text/plain" }));
    const [text, csv] = radios();
    expect(text!.checked).toBe(true);
    expect(csv!.checked).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Import text"]')?.value).toBe(
      "1 Borrowing 100,000 Arrows",
    );
  });

  it("refuses an oversized file with the file size message", async () => {
    await mountPanel(vi.fn(async () => json(preview())));
    const file = new File(["x"], "huge.txt", { type: "text/plain" });
    Object.defineProperty(file, "size", { value: 25 * 1024 * 1024 + 1 });
    await pickFile(file);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Choose a file no larger than 25 MiB.");
  });

  it("opens the shared chooser only after OK validates, and stacks the full New binder dialog", async () => {
    const fetch = vi.fn(async () => json(preview()));
    await mountPanel(fetch);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector(`[data-collection-id="${binderId}"]`)?.textContent).not.toContain("Replace");

    const newTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!;
    await act(async () => newTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const stacked = container.querySelector<HTMLDialogElement>("dialog.binder-dialog");
    expect(stacked).not.toBeNull();
    expect(stacked!.open).toBe(true);
    expect(stacked!.querySelector(".binder-dialog-name input")).not.toBeNull();
    expect(stacked!.querySelector(".binder-dialog-color")).not.toBeNull();
    expect(stacked!.querySelector(".binder-dialog-image")).not.toBeNull();

    // Cancel returns to the chooser instead of ending the import flow.
    const cancel = [...stacked!.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => cancel.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector("dialog.binder-dialog")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Choose a binder");
  });

  it("discards the staged flow and opens on Text after Escape", async () => {
    const fetch = vi.fn(async () => json(preview()));
    const onClose = vi.fn();
    await mountPanel(fetch, onClose);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));

    const sheet = container.querySelector<HTMLDialogElement>("dialog.collection-import-sheet")!;
    await act(async () => sheet.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector("h2")?.textContent).toBe("Import");
    const [text, csv] = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(text!.checked).toBe(true);
    expect(csv!.checked).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
  });

  it("keeps the staged draft when the file picker is cancelled", async () => {
    const fetch = vi.fn(async () => json(preview()));
    const onClose = vi.fn();
    await mountPanel(fetch, onClose);
    await stageCsv("quantity,name\n2,Sol Ring\n");

    // Chrome fires a bubbling cancel on the file input when the OS chooser is
    // dismissed; it must not reach the sheet's Escape handler.
    const input = container.querySelector<HTMLInputElement>('dialog.collection-import-sheet input[type="file"]')!;
    await act(async () => input.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true })));

    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLDialogElement>("dialog.collection-import-sheet")!.open).toBe(true);
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("quantity,name\n2,Sol Ring\n");
  });

  it("keeps a new-binder import error visible after its dialog closes", async () => {
    const fetch = vi.fn(async (input: string) =>
      String(input).includes("/import/preview")
        ? new Response(JSON.stringify({ error: "Another collection already uses that name." }), {
            status: 409,
            headers: { "content-type": "application/json" },
          })
        : json(preview()),
    );
    await mountPanel(fetch);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));
    const newTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!;
    await act(async () => newTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    const stacked = container.querySelector<HTMLDialogElement>("dialog.binder-dialog")!;
    const name = stacked.querySelector<HTMLInputElement>(".binder-dialog-name input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(name, "Binder A");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const create = [...stacked.querySelectorAll("button")].find((button) => button.textContent === "Create")!;
    await act(async () => create.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Another collection already uses that name.",
      ),
    );
    expect(container.querySelector("dialog.binder-dialog")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Choose a binder");
    expect(container.querySelector<HTMLTextAreaElement>("textarea")).toBeNull();
  });

  it("keeps the typed new-binder name after a failed import", async () => {
    const fetch = vi.fn(async (input: string) =>
      String(input).includes("/import/preview") ? Promise.reject(new TypeError("Failed to fetch")) : json(preview()),
    );
    await mountPanel(fetch);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));
    const newTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!;
    await act(async () => newTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    const stacked = container.querySelector<HTMLDialogElement>("dialog.binder-dialog")!;
    const name = stacked.querySelector<HTMLInputElement>(".binder-dialog-name input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(name, "Binder A");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const create = [...stacked.querySelectorAll("button")].find((button) => button.textContent === "Create")!;
    await act(async () => create.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "The app's local service is not running. Restart The Infinite Archive, then try again.",
      ),
    );
    expect(container.querySelector("dialog.binder-dialog")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Choose a binder");

    const reopen = container.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!;
    await act(async () => reopen.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector<HTMLInputElement>("dialog.binder-dialog .binder-dialog-name input")?.value).toBe(
      "Binder A",
    );
  });

  it("keeps an import error visible in the open chooser", async () => {
    const fetch = vi.fn(async (input: string) =>
      String(input).includes("/import/validate")
        ? json(preview())
        : new Response(JSON.stringify({ error: "The local service refused the import." }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
    );
    await mountPanel(fetch);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));
    const tile = container.querySelector<HTMLButtonElement>(`[data-collection-id="${binderId}"]`)!;
    await act(async () => tile.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("The local service refused the import."),
    );
    expect(container.querySelector("h2")?.textContent).toBe("Choose a binder");
  });

  it("applies the reviewed binder after the overview reorders its destinations", async () => {
    const binder = { collectionId: binderId, displayName: "Binder A", kind: "import", totalQuantity: 2 } as const;
    const other = { ...binder, collectionId: "33333333-3333-4333-8333-333333333333", displayName: "Binder B" };
    const heldReview = Promise.withResolvers<Response>();
    const review: NamedImportPreview = {
      state: "ready",
      destination: { kind: "existing", collectionId: binderId },
      destinationReviewFingerprint: "c".repeat(64),
      expectedActiveSnapshotId: null,
      mode: "import-replace",
      preview: preview(),
      expectedCatalogReview: {
        version: 1,
        storeId: "store",
        generationId: "generation",
        dependencySetId: "dependencies",
        activationSequence: "1",
        referenceEpoch: "1",
        gateRevision: "1",
        sourceSnapshotId: "source",
      },
    };
    const fetch = vi.fn(async (input: string, options?: RequestInit) => {
      if (input.endsWith("/import/preview")) return heldReview.promise;
      if (input.endsWith("/import/apply")) return json({ error: "Stop after recording the guarded apply." });
      if (options?.method === "POST") return json(preview());
      return new Response(null, { status: 404 });
    });
    const render = await mountPanel(fetch, undefined, [binder, other]);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    const tile = container.querySelector<HTMLButtonElement>(`[data-collection-id="${binderId}"]`)!;
    await act(async () => tile.click());
    expect(fetch).toHaveBeenCalledWith("/api/collection/named/import/preview", expect.anything());

    await render([{ ...other, displayName: "Aardvark" }, binder]);
    await act(async () => heldReview.resolve(json(review)));

    const apply = fetch.mock.calls.filter(([path]) => path.endsWith("/import/apply"));
    expect(apply).toHaveLength(1);
    expect(JSON.parse(String(apply[0]?.[1]?.body))).toMatchObject({
      destination: review.destination,
      destinationReviewFingerprint: review.destinationReviewFingerprint,
    });
  });

  it("lists hand-made and imported binders together without the old manual note", async () => {
    const fetch = vi.fn(async () => json(preview()));
    const manualId = "33333333-3333-4333-8333-333333333333";
    await mountPanel(fetch, () => {}, [
      { collectionId: binderId, displayName: "Imported binder", kind: "import", totalQuantity: 2 },
      { collectionId: manualId, displayName: "Hand-made binder", kind: "manual", totalQuantity: 0 },
    ]);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));
    expect(container.querySelector(`[data-collection-id="${binderId}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-collection-id="${manualId}"]`)).not.toBeNull();
    expect(container.textContent).not.toContain("Manual binders cannot receive a CSV import.");
    expect(container.textContent).not.toContain("No imported binders are available yet.");
  });

  it("keeps the New binder control when there are no binders at all", async () => {
    const fetch = vi.fn(async () => json(preview()));
    await mountPanel(fetch, () => {}, []);
    await stageCsv("quantity,name\n2,Sol Ring\n");
    await pressOk();
    await vi.waitFor(() => expect(container.querySelector("h2")?.textContent).toBe("Choose a binder"));
    expect(container.querySelector('button[aria-label="New binder"]')).not.toBeNull();
    expect(container.textContent).toContain("No binders yet.");
    expect(container.querySelector(".binder-picker-card")).toBeNull();
  });

  it("refuses an invalid CSV at OK with the parser's reason and opens no chooser", async () => {
    const fetch = vi.fn(async (_input: string) =>
      json(
        preview({
          state: "invalid",
          hasErrors: true,
          issues: [{ severity: "error", code: "no-data-rows", message: "CSV contains no collection rows." }],
          summary: {
            sourceRows: 0,
            parsedQuantity: 0,
            matchedRows: 0,
            matchedQuantity: 0,
            ambiguousRows: 0,
            unresolvedRows: 0,
            invalidRows: 0,
            reviewQuantity: 0,
          },
        }),
      ),
    );
    await mountPanel(fetch);
    await stageCsv("quantity,name\n");
    await pressOk();
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("CSV contains no collection rows."),
    );
    expect(container.querySelector("h2")?.textContent).toBe("Import");
    expect(container.querySelector(".binder-picker-card")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/collection/import/validate");
  });

  it("refuses an empty paste at OK with a reason and imports nothing", async () => {
    const fetch = vi.fn(async () => json(preview()));
    await mountPanel(fetch);
    await stageCsv("   \n  ");
    await pressOk();
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Add text or CSV first."),
    );
    expect(container.querySelector("h2")?.textContent).toBe("Import");
    expect(fetch).not.toHaveBeenCalled();
  });
});
