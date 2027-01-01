// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { binderColor } from "../shared/binder-color.js";
import { BinderDialog } from "./binder-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const collectionId = "22222222-2222-4222-8222-222222222222";
const presentationKey = `mtg-tool.binder-presentation.${collectionId}`;
const PALETTE = [
  ["Red", "#F44336"],
  ["Pink", "#E91E63"],
  ["Purple", "#9C27B0"],
  ["Deep purple", "#673AB7"],
  ["Indigo", "#3F51B5"],
  ["Blue", "#2196F3"],
  ["Light blue", "#03A9F4"],
  ["Cyan", "#00BCD4"],
  ["Teal", "#009688"],
  ["Green", "#4CAF50"],
  ["Light green", "#8BC34A"],
  ["Lime", "#CDDC39"],
  ["Yellow", "#FFEB3B"],
  ["Amber", "#FFC107"],
  ["Orange", "#FF9800"],
  ["Deep orange", "#FF5722"],
  ["Brown", "#795548"],
  ["Grey", "#9E9E9E"],
  ["Blue-grey", "#607D8B"],
  ["Black", "#121212"],
  ["White", "#FFFFFF"],
];

let container: HTMLDivElement;
let root: Root;
let intersectionObservers: FakeIntersectionObserver[] = [];

class FakeIntersectionObserver {
  active = true;
  root = null;
  rootMargin = "";
  thresholds = [];
  constructor(
    private readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    intersectionObservers.push(this);
  }
  observe() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
  disconnect() {
    this.active = false;
  }
  trigger(isIntersecting = true) {
    if (!this.active) return;
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

const activeIntersection = () => intersectionObservers.filter((observer) => observer.active).at(-1);

beforeEach(() => {
  intersectionObservers = [];
  vi.stubGlobal("IntersectionObserver", class extends FakeIntersectionObserver {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function waitFor(check: () => boolean) {
  for (let tick = 0; tick < 50 && !check(); tick++) {
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  }
  expect(check()).toBe(true);
}

async function render(element: ReactElement) {
  await act(async () => root.render(element));
  await flush();
}

function click(element: Element | null) {
  if (!element) throw new Error("missing element");
  return act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

function key(element: Element, name: string) {
  return act(async () =>
    element.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })),
  );
}

function changeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("missing input value setter");
  return act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const allSwatches = () => [...container.querySelectorAll<HTMLButtonElement>(".binder-dialog-swatch")];

const mainDialog = () => container.querySelector<HTMLDialogElement>("dialog.binder-dialog")!;

const pickerDialog = () =>
  [...container.querySelectorAll<HTMLDialogElement>("dialog.binder-image-picker")].find((dialog) =>
    dialog.textContent?.includes("Choose binder cover art"),
  );

async function openPicker() {
  await click(container.querySelector(".binder-dialog-image"));
  await flush();
  return pickerDialog()!;
}

function directoryPageResponse(
  offset: number,
  cards: Array<{ name: string; printingId: string; face?: number }>,
  totalCards: number,
) {
  return new Response(
    JSON.stringify({
      offset,
      limit: 24,
      totalCards,
      cards: cards.map((card) => ({
        oracleId: collectionId,
        canonicalName: card.name,
        matchedName: card.name,
        matchKind: "primary",
        printingId: card.printingId,
        imageFace: card.face ?? -1,
        smallImage: false,
      })),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function openColorPanel() {
  await click(container.querySelector(".binder-dialog-color"));
  await flush();
  return container.querySelector<HTMLElement>(".binder-dialog-color-panel");
}

async function setFetch(response: Response) {
  const mock = vi.fn(async () => response);
  vi.stubGlobal("fetch", mock);
  return mock;
}

function renameResponse(displayName: string, accentColor: string | null = null, coverImage: string | null = null) {
  return new Response(JSON.stringify({ collectionId, displayName, accentColor, coverImage }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function upgradeRequired() {
  return new Response(
    JSON.stringify({
      error: "Binder accent and cover need the binder-presentation storage upgrade on this store",
      code: "binder-presentation-upgrade-required",
    }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}

function createdResponse(displayName: string) {
  return new Response(
    JSON.stringify({
      collectionId,
      displayName,
      accentColor: null,
      coverImage: null,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, index = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function renameConflict() {
  return new Response(JSON.stringify({ error: "Another collection already uses that name." }), {
    status: 409,
    headers: { "content-type": "application/json" },
  });
}

describe("binder dialog", () => {
  it("shows the exact 21-colour ManaBox palette, selected state and data values", async () => {
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    const panel = await openColorPanel();
    expect(panel).not.toBeNull();
    // Its own centred overlay, so opening it never grows or scrolls the dialog.
    expect(panel?.parentElement?.className).toBe("binder-dialog-color-overlay");
    const swatches = allSwatches();
    expect(swatches.map((swatch) => swatch.getAttribute("aria-label"))).toEqual(PALETTE.map(([name]) => name));
    expect(swatches.map((swatch) => swatch.getAttribute("data-color"))).toEqual(PALETTE.map(([, hex]) => hex));
    expect(swatches[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(swatches.filter((swatch) => swatch.getAttribute("aria-pressed") === "true")).toHaveLength(1);
    expect(document.activeElement).toBe(swatches[0]);

    await key(swatches[0]!, "ArrowRight");
    expect(document.activeElement).toBe(swatches[1]);
    await click(swatches[6]!);
    expect(container.querySelector(".binder-dialog-color-panel")).toBeNull();
    expect(container.querySelector(".binder-dialog-color-dot")?.getAttribute("data-color")).toBe("#03A9F4");
  });

  it("shows the inline empty-name error and never calls the service", async () => {
    const fetchMock = await setFetch(new Response("{}", { status: 200 }));
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    const input = container.querySelector<HTMLInputElement>(".binder-dialog-name input")!;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(container.querySelector(".binder-dialog-field-error")?.id);
    expect(container.textContent).toContain("Can't be empty");
    expect(document.activeElement).toBe(input);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the image picker open and Save disabled when nothing is selected", async () => {
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    const picker = await openPicker();
    expect(picker.querySelector("h2")?.textContent).toBe("Choose binder cover art");
    const save = picker.querySelector<HTMLButtonElement>(".binder-image-picker-actions .primary-button")!;
    expect(save.disabled).toBe(true);
    expect(picker.querySelector(".binder-image-picker-actions .secondary-button")?.textContent).toBe("Cancel");
    await click(save);
    await flush();
    expect(pickerDialog()).toBeDefined();
  });

  it("titles the picker for a wishlist cover", async () => {
    await render(
      <BinderDialog
        writeToken="token"
        wishlist={{ defaultColor: "#F44336", onSubmit: async () => {} }}
        onCancel={() => {}}
        onSaved={() => {}}
      />,
    );
    await click(container.querySelector(".binder-dialog-image"));
    await flush();
    const picker = [...container.querySelectorAll<HTMLDialogElement>("dialog.binder-image-picker")].find((dialog) =>
      dialog.textContent?.includes("Choose wishlist cover art"),
    );
    expect(picker).toBeDefined();
    expect(picker!.querySelector("h2")?.textContent).toBe("Choose wishlist cover art");
  });

  it("enables Save after a card is chosen and after an existing cover is cleared", async () => {
    const printingId = "11111111-1111-4111-8111-111111111111";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).startsWith("/api/cards/search")) {
          return new Response(
            JSON.stringify({
              query: "Sol",
              matches: [
                {
                  oracleId: collectionId,
                  canonicalName: "Sol Ring",
                  matchedName: "Sol Ring",
                  matchKind: "primary",
                  sourceSnapshotId: collectionId,
                  preview: { printingId, faceIndex: -1, setCode: "TST", smallImage: false },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    const picker = await openPicker();
    const save = picker.querySelector<HTMLButtonElement>(".binder-image-picker-actions .primary-button")!;
    expect(save.disabled).toBe(true);
    await changeInput(picker.querySelector<HTMLInputElement>(".binder-image-search input")!, "Sol");
    await waitFor(() => Boolean(picker.querySelector(".binder-image-card")));
    await click(picker.querySelector(".binder-image-card"));
    expect(save.disabled).toBe(false);
    await click(save);
    await flush();
    expect(pickerDialog()).toBeUndefined();

    await click(container.querySelector(".binder-dialog-image-thumb"));
    await flush();
    const editPicker = pickerDialog()!;
    const editSave = editPicker.querySelector<HTMLButtonElement>(".binder-image-picker-actions .primary-button")!;
    expect(editSave.disabled).toBe(false);
    await click(editPicker.querySelector(".binder-image-preview-clear"));
    expect(editSave.disabled).toBe(false);
    await click(editSave);
    await flush();
    expect(pickerDialog()).toBeUndefined();
  });

  it("loads versions in batches on scroll, appends unique cards and stops at the end", async () => {
    const card = (name: string, number: string, face = -1) => ({
      name,
      printingId: `10000000-0000-4000-8000-00000000000${number}`,
      face,
    });
    const alpha = card("Alpha", "1");
    const beta = card("Beta", "2");
    const gamma = card("Gamma", "3");
    const delta = card("Delta", "4");
    const offsets: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input), "http://127.0.0.1");
        if (url.pathname !== "/api/cards/directory") return new Response("{}", { status: 200 });
        const offset = Number(url.searchParams.get("offset") ?? "0");
        offsets.push(offset);
        const cards = offset === 0 ? [alpha, beta] : offset === 2 ? [beta, gamma] : offset === 4 ? [delta] : [];
        return directoryPageResponse(offset, cards, 5);
      }),
    );
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    const picker = await openPicker();
    await act(async () => picker.querySelector<HTMLInputElement>('input[role="switch"]')!.click());
    await changeInput(picker.querySelector<HTMLInputElement>(".binder-image-search input")!, "Sol");
    await waitFor(() => picker.querySelectorAll(".binder-image-card").length === 2);
    expect(offsets).toEqual([0]);
    expect(activeIntersection()?.options.root).toBe(picker.querySelector(".binder-image-picker-body"));
    await act(async () => activeIntersection()!.trigger());
    await waitFor(() => picker.querySelectorAll(".binder-image-card").length === 3);
    expect(offsets).toEqual([0, 2]);
    await act(async () => activeIntersection()!.trigger());
    await waitFor(() => picker.querySelectorAll(".binder-image-card").length === 4);
    expect(offsets).toEqual([0, 2, 4]);
    expect([...picker.querySelectorAll(".binder-image-card-name")].map((node) => node.textContent)).toEqual([
      "Alpha",
      "Beta",
      "Gamma",
      "Delta",
    ]);
    expect(picker.querySelector(".binder-image-sentinel")).toBeNull();
    await waitFor(() => activeIntersection() === undefined);
    await flush();
    expect(offsets).toEqual([0, 2, 4]);
  });

  it("keeps shown versions when a later batch fails and retries with Try again", async () => {
    const alpha = { name: "Alpha", printingId: "10000000-0000-4000-8000-000000000001", face: -1 };
    const beta = { name: "Beta", printingId: "10000000-0000-4000-8000-000000000002", face: -1 };
    const offsets: number[] = [];
    let resolveFailure!: (response: Response) => void;
    let failNext = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input), "http://127.0.0.1");
        if (url.pathname !== "/api/cards/directory") return new Response("{}", { status: 200 });
        const offset = Number(url.searchParams.get("offset") ?? "0");
        offsets.push(offset);
        if (offset === 0) return directoryPageResponse(0, [alpha], 2);
        if (failNext) {
          failNext = false;
          return new Promise<Response>((resolve) => {
            resolveFailure = resolve;
          });
        }
        return directoryPageResponse(1, [beta], 2);
      }),
    );
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    const picker = await openPicker();
    await act(async () => picker.querySelector<HTMLInputElement>('input[role="switch"]')!.click());
    await changeInput(picker.querySelector<HTMLInputElement>(".binder-image-search input")!, "Sol");
    await waitFor(() => picker.querySelectorAll(".binder-image-card").length === 1);
    await act(async () => activeIntersection()!.trigger());
    await waitFor(() => Boolean(picker.querySelector('[role="status"]')?.textContent?.includes("Loading more…")));
    await act(async () => {
      resolveFailure(
        new Response(JSON.stringify({ error: "The catalog could not be read." }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => Boolean(picker.querySelector('[role="alert"]')));
    expect(picker.querySelectorAll(".binder-image-card")).toHaveLength(1);
    expect(picker.querySelector('[role="alert"]')?.textContent).toContain("Could not load more cards.");
    expect(offsets).toEqual([0, 1]);
    await click(picker.querySelector('[role="alert"] button'));
    await waitFor(() => picker.querySelectorAll(".binder-image-card").length === 2);
    expect(offsets).toEqual([0, 1, 1]);
    expect(picker.querySelector('[role="alert"]')).toBeNull();
  });

  it("renders the Versions toggle with the app's shared switch styling", async () => {
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    await click(container.querySelector(".binder-dialog-image"));
    await flush();
    const versions = pickerDialog()!.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(versions.getAttribute("aria-label")).toBe("Versions");
    expect(versions.parentElement?.className).toBe("deck-text-export-switch");
    expect(versions.nextElementSibling?.className).toBe("deck-text-export-switch-track");
  });

  it("requests the normal scan for a search preview without a small image", async () => {
    const printingId = "11111111-1111-4111-8111-111111111111";
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).startsWith("/api/cards/search")) {
        return new Response(
          JSON.stringify({
            query: "Sol",
            matches: [
              {
                oracleId: collectionId,
                canonicalName: "Sol Ring",
                matchedName: "Sol Ring",
                matchKind: "primary",
                sourceSnapshotId: collectionId,
                preview: { printingId, faceIndex: -1, setCode: "TST", smallImage: false },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={() => {}} />);
    await click(container.querySelector(".binder-dialog-image"));
    await flush();
    const picker = pickerDialog()!;
    const search = picker.querySelector<HTMLInputElement>(".binder-image-search input")!;
    await changeInput(search, "Sol");
    for (let tick = 0; tick < 20 && !picker.querySelector(".binder-image-card"); tick++)
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    expect(picker.querySelector(".binder-image-card")).not.toBeNull();
    expect(picker.querySelector(".binder-image-card img")?.getAttribute("src")).toBe(
      `/api/images/${printingId}/-1/normal`,
    );
  });

  it("closes the Colour panel on Escape before the dialog, and only then cancels", async () => {
    const onCancel = vi.fn();
    await render(<BinderDialog writeToken="token" onCancel={onCancel} onSaved={() => {}} />);
    const panel = await openColorPanel();
    await key(allSwatches()[0]!, "Escape");
    expect(panel!.isConnected).toBe(false);
    expect(mainDialog().open).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => {
      mainDialog().dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("starts an old binder at its tile colour and does not invent a presentation on rename", async () => {
    const expected = binderColor(collectionId);
    expect(expected).not.toBe("#F44336");
    const fetchMock = await setFetch(renameResponse("Renamed binder"));
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: null, coverImage: null }}
        onCancel={() => {}}
        onSaved={() => {}}
      />,
    );
    const dot = container.querySelector(".binder-dialog-color-dot");
    expect(dot?.getAttribute("data-color")).toBe(expected);
    const panel = await openColorPanel();
    expect(panel).not.toBeNull();
    expect(allSwatches().some((swatch) => swatch.getAttribute("aria-pressed") === "true")).toBe(false);

    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Renamed binder");
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestBody(fetchMock)).not.toHaveProperty("accentColor");
    expect(requestBody(fetchMock)).not.toHaveProperty("coverImage");
  });

  it("verifies an unchanged name with the server before saving any presentation", async () => {
    const fetchMock = await setFetch(renameResponse("Old binder"));
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: null, coverImage: null }}
        onCancel={() => {}}
        onSaved={() => {}}
      />,
    );
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toContain(`/api/collection/named/collections/${collectionId}`);
    expect(init.method).toBe("PATCH");
    expect(requestBody(fetchMock)).not.toHaveProperty("accentColor");
  });

  it("seeds a stored accent and cover, and saves a changed choice to the binder", async () => {
    const storedCover = "/api/images/20000000-0000-4000-8000-000000000001/-1/normal";
    const fetchMock = await setFetch(renameResponse("Old binder", "#4CAF50", storedCover));
    const onSaved = vi.fn();
    await render(
      <BinderDialog
        writeToken="token"
        editing={{
          collectionId,
          displayName: "Old binder",
          accentColor: "#03A9F4",
          coverImage: storedCover,
        }}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );
    expect(container.querySelector(".binder-dialog-color-dot")?.getAttribute("data-color")).toBe("#03A9F4");
    expect(container.querySelector(".binder-dialog-image-thumb img")?.getAttribute("src")).toBe(storedCover);
    await click(container.querySelector(".binder-dialog-color"));
    await flush();
    await click(allSwatches()[9]!);
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(requestBody(fetchMock)).toMatchObject({ accentColor: "#4CAF50", coverImage: storedCover });
    expect(onSaved).toHaveBeenCalledWith(collectionId, "Old binder", {
      accentColor: "#4CAF50",
      coverImage: storedCover,
    });
  });

  it("shows a rename collision inline under Name and returns focus there", async () => {
    const onSaved = vi.fn();
    await setFetch(renameConflict());
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: null, coverImage: null }}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Taken binder");
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    const input = container.querySelector<HTMLInputElement>(".binder-dialog-name input")!;
    expect(container.querySelector(".binder-dialog-name")?.textContent).toContain(
      "Another collection already uses that name.",
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain(
      container.querySelector(".binder-dialog-field-error")?.id ?? "missing",
    );
    expect(document.activeElement).toBe(input);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("creates the binder on a pre-facet store and keeps its colour locally", async () => {
    const onSaved = vi.fn();
    let calls = 0;
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return upgradeRequired();
      expect(JSON.parse(String(init?.body))).toEqual({ displayName: "Old store binder" });
      return createdResponse("Old store binder");
    });
    vi.stubGlobal("fetch", fetchMock);
    await render(<BinderDialog writeToken="token" onCancel={() => {}} onSaved={onSaved} />);
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Old store binder");
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledWith(collectionId, "Old store binder", {
      accentColor: null,
      coverImage: null,
    });
    const stored = JSON.parse(window.localStorage.getItem(presentationKey) ?? "null") as Record<string, unknown>;
    expect(stored).toEqual({ color: "#F44336", image: null });
  });

  it("does not send an unchanged legacy data-URL cover on a colour edit", async () => {
    const fetchMock = await setFetch(renameResponse("Old binder", "#4CAF50", null));
    window.localStorage.setItem(
      presentationKey,
      JSON.stringify({ color: "#03A9F4", image: "data:image/png;base64,AAAA" }),
    );
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: null, coverImage: null }}
        onCancel={() => {}}
        onSaved={() => {}}
      />,
    );
    await click(container.querySelector(".binder-dialog-color"));
    await flush();
    await click(allSwatches()[9]!);
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(requestBody(fetchMock)).toEqual({
      displayName: "Old binder",
      expectedDisplayName: "Old binder",
      accentColor: "#4CAF50",
    });
    expect(JSON.parse(window.localStorage.getItem(presentationKey) ?? "null")).toEqual({
      color: "#4CAF50",
      image: "data:image/png;base64,AAAA",
    });
  });

  it("renames a binder with a legacy HSL accent without sending it", async () => {
    const fetchMock = await setFetch(renameResponse("Renamed binder"));
    window.localStorage.setItem(presentationKey, JSON.stringify({ color: "hsl(210 60% 52%)", image: null }));
    const onSaved = vi.fn();
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: null, coverImage: null }}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Renamed binder");
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = requestBody(fetchMock);
    expect(body).not.toHaveProperty("accentColor");
    expect(body.displayName).toBe("Renamed binder");
    expect(onSaved).toHaveBeenCalledWith(collectionId, "Renamed binder", {
      accentColor: null,
      coverImage: null,
    });
    expect(JSON.parse(window.localStorage.getItem(presentationKey) ?? "null")).toEqual({
      color: "hsl(210 60% 52%)",
      image: null,
    });
  });

  it("keeps a differing local accent when only the name is edited", async () => {
    const fetchMock = await setFetch(renameResponse("Renamed binder", "#03A9F4", null));
    window.localStorage.setItem(presentationKey, JSON.stringify({ color: "#F44336", image: null }));
    const onSaved = vi.fn();
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: "#03A9F4", coverImage: null }}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Renamed binder");
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestBody(fetchMock).accentColor).toBe("#03A9F4");
    expect(onSaved).toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(presentationKey) ?? "null")).toEqual({
      color: "#F44336",
      image: null,
    });
  });

  it("keeps an edited colour locally when the store predates the facet", async () => {
    const onSaved = vi.fn();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? upgradeRequired() : renameResponse("Old binder");
    });
    vi.stubGlobal("fetch", fetchMock);
    await render(
      <BinderDialog
        writeToken="token"
        editing={{ collectionId, displayName: "Old binder", accentColor: "#03A9F4", coverImage: null }}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );
    await click(container.querySelector(".binder-dialog-color"));
    await flush();
    await click(allSwatches()[9]!);
    await click(container.querySelector(".binder-dialog-primary"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(fetchMock, 1)).toEqual({
      displayName: "Old binder",
      expectedDisplayName: "Old binder",
    });
    expect(onSaved).toHaveBeenCalledWith(collectionId, "Old binder", {
      accentColor: null,
      coverImage: null,
    });
    const stored = JSON.parse(window.localStorage.getItem(presentationKey) ?? "null") as Record<string, unknown>;
    expect(stored).toEqual({ color: "#4CAF50", image: null });
  });

  it("crops the binder picture preview from the stored cover type line", async () => {
    const storedCover = "/api/images/20000000-0000-4000-8000-000000000001/0/normal";
    await render(
      <BinderDialog
        writeToken="token"
        editing={{
          collectionId,
          displayName: "Walker binder",
          accentColor: null,
          coverImage: storedCover,
          coverTypeLine: "Legendary Planeswalker — Fixture",
        }}
        onCancel={() => {}}
        onSaved={() => {}}
      />,
    );
    await click(container.querySelector(".binder-dialog-image-thumb"));
    await flush();
    const art = pickerDialog()?.querySelector(".binder-image-preview-art");
    expect(art?.classList.contains("card-crop--planeswalker")).toBe(true);
  });
});
