// @vitest-environment happy-dom
import type { DeckFilePreviewResponse, DeckSummary } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeckImport, type DeckImportHandle, unknownDeckPreferences } from "./deck-import.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDS = {
  snapshot: "30000000-0000-4000-8000-000000000001",
  deck: "40000000-0000-4000-8000-000000000001",
  version: "40000000-0000-4000-8000-000000000002",
  entry: "40000000-0000-4000-8000-000000000003",
  oracle: "10000000-0000-4000-8000-000000000001",
  printing: "20000000-0000-4000-8000-000000000001",
  candidate: "10000000-0000-4000-8000-000000000002",
} as const;

type PreviewOverrides = {
  rows?: Array<{
    lineNumber: number;
    raw: string;
    state: "matched" | "ambiguous" | "unresolved" | "invalid";
    value?: Record<string, unknown>;
    resolution?: Record<string, unknown>;
  }>;
  summary?: Partial<DeckFilePreviewResponse["summary"]>;
  state?: DeckFilePreviewResponse["state"];
};

function preview(overrides: PreviewOverrides = {}): DeckFilePreviewResponse {
  const rows = overrides.rows ?? [
    {
      lineNumber: 1,
      raw: "1 Fixture Card (TST) 001",
      state: "matched" as const,
      value: {
        board: "mainboard" as const,
        quantity: 1,
        name: "Fixture Card",
        setCode: "tst",
        collectorNumber: "001",
      },
      resolution: {
        state: "matched" as const,
        oracleId: { state: "known" as const, value: IDS.oracle },
        canonicalName: "Fixture Card",
        printingId: IDS.printing,
      },
    },
  ];
  const summary = {
    sourceRows: rows.length,
    parsedQuantity: rows.length,
    matchedRows: rows.filter((row) => row.state === "matched").length,
    matchedQuantity: 1,
    ambiguousRows: rows.filter((row) => row.state === "ambiguous").length,
    unresolvedRows: rows.filter((row) => row.state === "unresolved").length,
    invalidRows: rows.filter((row) => row.state === "invalid").length,
    reviewQuantity: 0,
    ...overrides.summary,
  };
  return {
    format: "manabox-deck-text-v1",
    sourceContentSha256: "a".repeat(64),
    sourceBytes: 32,
    state:
      summary.invalidRows > 0
        ? "invalid"
        : summary.ambiguousRows + summary.unresolvedRows > 0
          ? "needs-review"
          : "ready",
    expectedCatalogSnapshotId: IDS.snapshot,
    ...overrides,
    rows,
    summary,
  } as unknown as DeckFilePreviewResponse;
}

function documentResponse(title = "Imported deck") {
  return {
    document: {
      schemaVersion: 1,
      deckId: IDS.deck,
      createdAt: "2026-09-16T12:00:00.000Z",
      version: {
        versionId: IDS.version,
        revision: 1,
        previousVersionId: null,
        createdAt: "2026-09-16T12:00:00.000Z",
        title,
        format: "commander-paper-multiplayer",
        notes: "",
        preferences: unknownDeckPreferences(),
        entries: [
          {
            entryId: IDS.entry,
            board: "mainboard",
            quantity: 1,
            name: "Fixture Card",
            identity: { state: "known", oracleId: IDS.oracle },
            printing: { state: "unlocked" },
          },
        ],
      },
    },
  };
}

const json = (value: object) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("deck import sheet", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let fetchMock: ReturnType<typeof vi.fn>;

  function mockFetch(
    overrides: {
      preview?: DeckFilePreviewResponse;
      apply?: object;
      previewGate?: Promise<void>;
      previewGates?: Promise<void>[];
      applyFailure?: { status: number; body: object };
      tokenGate?: Promise<void>;
      token?: string;
    } = {},
  ) {
    let applyAttempts = 0;
    let previewAttempts = 0;
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/health") {
        if (overrides.tokenGate) await overrides.tokenGate;
        return json({ writeToken: overrides.token ?? "fresh-token" });
      }
      if (path.startsWith("/api/decks/import/progress/")) {
        return json({ phase: "matching", completed: 1, total: 1, percent: 55, done: false });
      }
      if (path === "/api/decks/import/file/preview") {
        if (overrides.previewGates) await overrides.previewGates[previewAttempts++];
        else if (overrides.previewGate) await overrides.previewGate;
        return json(overrides.preview ?? preview());
      }
      if (path === "/api/decks/import/file/apply") {
        applyAttempts++;
        if (overrides.applyFailure && applyAttempts === 1)
          return new Response(JSON.stringify(overrides.applyFailure.body), {
            status: overrides.applyFailure.status,
            headers: { "content-type": "application/json" },
          });
        return json(overrides.apply ?? documentResponse());
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
  }

  async function mount(
    onImportedOverride?: () => Promise<void>,
    options: {
      decks?: DeckSummary[];
      open?: { targetDeckId?: string };
      onOpenDeck?: (deckId: string) => void;
      writeToken?: string;
    } = {},
  ) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const handle: { current: DeckImportHandle | null } = { current: null };
    const onImported = onImportedOverride ?? vi.fn(async () => {});
    await act(async () =>
      root!.render(
        <DeckImport
          ref={handle}
          decks={options.decks ?? []}
          deckId=""
          writeToken={options.writeToken ?? "write-token"}
          canOpen={() => true}
          onImported={onImported}
          onOpenDeck={options.onOpenDeck}
        />,
      ),
    );
    await act(async () => handle.current!.open(options.open));
    return { onImported, handle };
  }

  const dialog = () => container!.querySelector<HTMLDialogElement>("dialog")!;
  const resultDialog = () =>
    [...container!.querySelectorAll<HTMLDialogElement>("dialog")].find(
      (element) => element.querySelector("h2")?.textContent === "Import result",
    )!;
  const button = (name: string) =>
    [...container!.querySelectorAll<HTMLButtonElement>("button")].find(
      (element) => element.textContent?.trim() === name,
    )!;
  const setText = async (element: HTMLTextAreaElement | HTMLInputElement, value: string) => {
    const prototype =
      element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    await act(async () => {
      setter?.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const click = async (element: HTMLElement) => {
    await act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  };
  const submit = async () => {
    await act(async () => {
      container!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  };

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (root) await act(async () => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  it("opens the square sheet with Text/File/Paste and adjacent Cancel/OK", async () => {
    mockFetch();
    await mount();
    const sheet = dialog();
    expect(sheet.getAttribute("aria-label")).toBe("Import a deck");
    expect(sheet.querySelector("textarea#deck-import-text")).not.toBeNull();
    expect(sheet.textContent).toContain("From file");
    expect(sheet.textContent).toContain("Paste");
    expect(button("Cancel")).toBe(sheet.querySelector(".collection-import-stage-actions > button"));
    expect(button("Review import")).not.toBeNull();
    expect(sheet.textContent).not.toContain("Card name language");
    expect(sheet.textContent).not.toContain("Lines starting with # are comments and are skipped entirely.");
    const fileInput = sheet.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput?.closest("label")?.textContent).toContain("From file");
  });

  it("uses singular counts for one row and one copy in the preview status", async () => {
    mockFetch();
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(dialog().textContent).toContain("1 row · 1 copy · 1 matched");
  });

  it("uses plural counts for two rows and two copies in the preview status", async () => {
    const first = preview().rows[0]!;
    const second = { ...first, lineNumber: 2, raw: "1 Fixture Card (TST) 001" };
    mockFetch({ preview: preview({ rows: [first, second] }) });
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(dialog().textContent).toContain("2 rows · 2 copies · 2 matched");
  });

  it.each([
    ["deck.CSV", "deck-csv-v1"],
    ["deck.txt", "manabox-deck-text-v1"],
    ["paste", "manabox-deck-text-v1"],
  ])("uses the correct preview and apply format for %s", async (source, format) => {
    mockFetch();
    await mount();
    if (source === "paste") {
      await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    } else {
      const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["1 Fixture Card"], source, { type: "text/plain" });
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await click(button("Create deck"));
    for (const endpoint of ["preview", "apply"]) {
      const call = fetchMock.mock.calls.find(([url]) => String(url) === `/api/decks/import/file/${endpoint}`)!;
      expect(JSON.parse((call[1] as RequestInit).body as string)).toMatchObject({
        format,
        deckFormat: "commander-paper-multiplayer",
      });
    }
  });

  it("shows Commander inference notes during review", async () => {
    mockFetch({ preview: { ...preview(), notes: ["First line set as commander."] } });
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    expect(dialog().textContent).toContain("First line set as commander.");
  });

  it("shows digital printing replacements only in the result after the deck opens", async () => {
    const sample = preview();
    sample.rows[0] = { ...sample.rows[0]!, raw: "1 Fixture Card (XYZ) 7", digitalPrintingReplaced: true };
    mockFetch({ preview: sample });
    await mount();
    await setText(
      container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!,
      "1 Fixture Card (XYZ) 7",
    );
    await submit();
    expect(dialog().querySelector('[aria-label="Digital printings replaced"]')).toBeNull();
    await click(button("Create deck"));
    expect(resultDialog().querySelector('[aria-label="Digital printings replaced"]')?.textContent).toContain(
      "Line: 1 1 Fixture Card (XYZ) 7",
    );
    expect(resultDialog().textContent).toContain("Correct lines: 1 / 1");
  });

  it("keeps focus inside the sheet and closes on Escape", async () => {
    mockFetch();
    await mount();
    const sheet = dialog();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(sheet.contains(document.activeElement)).toBe(true);

    const ok = button("Review import");
    await act(async () => ok.focus());
    await act(async () => {
      sheet.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(sheet.contains(document.activeElement)).toBe(true);

    await act(async () => {
      sheet.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    expect(container!.querySelector("dialog")).toBeNull();
  });

  it("does not flash the preview progress box for an immediately resolved preview", async () => {
    mockFetch();
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    // Submit without awaiting the preview: the reviewing render happens before
    // the immediately resolved response lands.
    act(() => {
      container!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container!.textContent).not.toContain("Importing deck…");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(container!.textContent).not.toContain("Importing deck…");
    expect(container!.querySelector<HTMLInputElement>(".collection-import-name input")?.value).toBe("Imported deck");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/decks/import/progress/"))).toBe(false);
  });

  it("shows the preview progress box only after a slow preview passes the delay", async () => {
    let releasePreview!: () => void;
    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    mockFetch({ previewGate });
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    expect(container!.textContent).not.toContain("Importing deck…");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(container!.textContent).toContain("Importing deck…");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/decks/import/progress/"))).toBe(true);

    await act(async () => {
      releasePreview();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.textContent).not.toContain("Importing deck…");
  });

  it("keeps a newer preview's progress after the cancelled preview settles", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    mockFetch({ previewGates: [first, second] });
    await mount();
    const textarea = container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!;
    await setText(textarea, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(container!.textContent).toContain("Importing deck…");

    // Cancel the first preview, start a second one, then let the cancelled one
    // settle after the second owns the progress timer.
    await click(container!.querySelector<HTMLButtonElement>(".collection-import-progress-dialog button")!);
    expect(container!.textContent).not.toContain("Importing deck…");
    await submit();
    await act(async () => {
      releaseFirst();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(container!.textContent).toContain("Importing deck…");

    await act(async () => {
      releaseSecond();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.querySelector<HTMLInputElement>(".collection-import-name input")?.value).toBe("Imported deck");
  });

  it("imports typed text through the guarded preview and apply, then opens the deck", async () => {
    mockFetch();
    const { onImported } = await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/decks/import/progress/"))).toBe(false);
    expect(dialog().getAttribute("aria-label")).toBe("Import a deck");
    expect(dialog().querySelector("h2")?.textContent).toBe("Import a deck");
    const name = container!.querySelector<HTMLInputElement>(".collection-import-name input")!;
    expect(name.value).toBe("Imported deck");
    expect(container!.querySelector<HTMLSelectElement>(".collection-import-name select")!.value).toBe(
      "commander-paper-multiplayer",
    );
    expect(container!.querySelector<HTMLSelectElement>(".collection-import-name select")!.textContent).toBe(
      "Commander",
    );
    const previewCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/decks/import/file/preview")!;
    expect(JSON.parse(String((previewCall[1] as RequestInit).body))).toMatchObject({
      deckFormat: "commander-paper-multiplayer",
    });

    await submit();
    expect(onImported).toHaveBeenCalledWith(
      expect.objectContaining({ document: expect.objectContaining({ deckId: IDS.deck }) }),
      undefined,
    );
    const applyCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/decks/import/file/apply")!;
    expect(JSON.parse(String((applyCall[1] as RequestInit).body))).toMatchObject({
      content: "1 Fixture Card",
      choices: [],
      title: "Imported deck",
      deckFormat: "commander-paper-multiplayer",
    });
    expect((applyCall[1] as RequestInit).headers).toMatchObject({
      "x-mtg-tool-import-id": expect.any(String),
    });
  });

  it("shows spelling adaptations before apply and in the committed result", async () => {
    const adapted = preview();
    const row = adapted.rows[0]!;
    row.raw = "1 Fixture Crd";
    if (row.resolution?.state !== "matched") throw new Error("Expected matched fixture");
    row.resolution.adaptedFrom = "Fixture Crd";
    mockFetch({ preview: adapted });
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Crd");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.querySelector('[aria-label="Spelling adaptations"]')?.className).toBe("deck-import-review-list");
    expect(container!.querySelector('[aria-label="Spelling adaptations"]')?.textContent).toContain(
      "Fixture Crd → Fixture Card",
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/decks/import/file/apply")).toBe(false);
    await submit();
    expect(container!.querySelector('[aria-label="Spelling adaptations"]')?.className).toBe("deck-import-result-lines");
    expect(container!.querySelector('[aria-label="Spelling adaptations"]')?.textContent).toContain(
      "Fixture Crd → Fixture Card",
    );
    expect(container!.textContent).toContain("Spelling adaptations applied.");
  });

  it("adds into the open deck under Import into this deck with no Format, name field or Import as choice", async () => {
    mockFetch();
    const target: DeckSummary = {
      deckId: IDS.deck as DeckSummary["deckId"],
      createdAt: "2026-09-16T12:00:00.000Z",
      updatedAt: "2026-12-01T12:00:00.000Z",
      versionId: IDS.version as DeckSummary["versionId"],
      revision: 1,
      title: "Existing deck",
      format: "modern-paper",
      entryCount: 1,
      commanderColors: [],
      commanderColorState: "none",
      artwork: null,
      registered: false,
    };
    const { onImported } = await mount(undefined, { decks: [target], open: { targetDeckId: target.deckId } });
    expect(dialog().getAttribute("aria-label")).toBe("Import into this deck");
    expect(dialog().querySelector("h2")?.textContent).toBe("Import into this deck");
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(dialog().getAttribute("aria-label")).toBe("Import into this deck");
    expect(dialog().querySelector("h2")?.textContent).toBe("Import into this deck");
    expect(container!.textContent).not.toContain("Import as");
    expect(container!.textContent).not.toContain("Add new version");
    expect(container!.querySelector(".collection-import-name input")).toBeNull();
    expect(container!.querySelector(".collection-import-name select")).toBeNull();
    expect(container!.querySelector(".collection-import-stage")!.contains(document.activeElement)).toBe(true);
    expect(dialog().textContent).not.toContain("Format");
    const previewCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/decks/import/file/preview")!;
    expect(JSON.parse(String((previewCall[1] as RequestInit).body))).toMatchObject({
      deckFormat: "modern-paper",
    });

    await submit();
    expect(onImported).toHaveBeenCalledWith(expect.anything(), target);
    const applyCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/decks/import/file/apply")!;
    expect(JSON.parse(String((applyCall[1] as RequestInit).body))).toMatchObject({
      title: "Existing deck",
      deckFormat: "modern-paper",
      targetDeckId: target.deckId,
      expectedActiveVersionId: target.versionId,
    });
  });

  it("creates the deck from matched lines and reports unmatched lines with Correct lines n / m", async () => {
    const previewWithMissing = preview({
      rows: [
        ...preview().rows,
        {
          lineNumber: 2,
          raw: "1 Missing Card",
          state: "unresolved",
          value: { board: "mainboard", quantity: 1, name: "Missing Card" },
          resolution: { state: "unresolved", reason: "name-not-found" },
        },
      ],
    });
    mockFetch({ preview: previewWithMissing });
    const { onImported } = await mount();
    await setText(
      container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!,
      "1 Fixture Card\n1 Missing Card",
    );
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.textContent).toContain("1 line could not be matched");

    await submit();
    expect(onImported).toHaveBeenCalledTimes(1);
    const result = dialog();
    expect(result.querySelector("h2")?.textContent).toBe("Import result");
    expect(result.textContent).toContain("Line 2: 1 Missing Card (No catalog match (name-not-found))");
    expect(result.textContent).toContain("Correct lines: 1 / 2");
    await click(button("OK"));
    expect(container!.querySelector("dialog")).toBeNull();
  });

  it("requires an explicit card only for an ambiguous line between real cards", async () => {
    const ambiguous = preview({
      rows: [
        {
          lineNumber: 1,
          raw: "1 Shared Alias",
          state: "ambiguous",
          value: { board: "mainboard", quantity: 1, name: "Shared Alias" },
          resolution: {
            state: "ambiguous",
            reason: "name-matches-multiple-oracles",
            candidates: [
              {
                oracleId: IDS.candidate,
                canonicalName: "Real Card One",
                matchedName: "Shared Alias",
                matchKind: "primary",
                sourceSnapshotId: IDS.snapshot,
              },
            ],
          },
        },
      ],
    });
    mockFetch({ preview: ambiguous });
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Shared Alias");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(button("Create deck").disabled).toBe(true);
    const select = container!.querySelector<HTMLSelectElement>('[data-review-line="1"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, `oracle:${IDS.candidate}`);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button("Create deck").disabled).toBe(false);
  });

  it("creates the deck and lists every per-line failure with its reason", async () => {
    const perLineFailures = preview({
      state: "needs-review",
      rows: [
        {
          lineNumber: 1,
          raw: "1 Fixture Spell (tst) 2 *F*",
          state: "invalid",
          value: { board: "mainboard", quantity: 1, name: "Fixture Spell", setCode: "tst", collectorNumber: "2" },
          resolution: {
            state: "invalid",
            reason: "finish-not-available",
            detail: "The selected finish is not listed for this exact printing.",
          },
        },
        {
          lineNumber: 2,
          raw: "not a card line",
          state: "invalid",
          resolution: {
            state: "invalid",
            reason: "invalid-line",
            detail: "Expected a quantity followed by a card name.",
          },
        },
        ...preview().rows,
      ],
    });
    mockFetch({ preview: perLineFailures });
    const { onImported } = await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "three bad lines");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.textContent).toContain("2 lines could not be matched or parsed");
    expect(button("Create deck").disabled).toBe(false);

    await submit();
    expect(onImported).toHaveBeenCalledTimes(1);
    const result = resultDialog();
    expect(result.textContent).toContain(
      "Line 1: 1 Fixture Spell (tst) 2 *F* (The selected finish is not listed for this exact printing.)",
    );
    expect(result.textContent).toContain("Line 2: not a card line (Expected a quantity followed by a card name.)");
    expect(result.textContent).toContain("Correct lines: 1 / 3 card lines");
    expect(result.textContent).not.toContain("Counts matched card lines / parsed card lines.");
  });

  const invalidRow = (lineNumber: number, raw: string, detail: string, quantity?: number) => ({
    lineNumber,
    raw,
    state: "invalid" as const,
    ...(quantity === undefined ? {} : { value: { board: "mainboard", quantity, name: "Island" } }),
    resolution: { state: "invalid", reason: "invalid-quantity", detail },
  });

  it("previews the saved count, each omitted line with its reason and the board before creating", async () => {
    mockFetch({
      preview: preview({
        state: "needs-review",
        rows: [
          invalidRow(1, "0 Island", "Quantity must be a positive whole number."),
          invalidRow(2, "-4 Island", "Quantity must be a positive whole number."),
          {
            ...preview().rows[0]!,
            lineNumber: 3,
            raw: "2 Island (IS1) I01",
            value: { board: "mainboard", quantity: 2, name: "Island", setCode: "is1", collectorNumber: "I01" },
          },
          {
            lineNumber: 4,
            raw: "1 Card Not Known",
            state: "unresolved",
            value: { board: "commander", quantity: 1, name: "Card Not Known" },
            resolution: { state: "unresolved", reason: "name-not-found" },
          },
          invalidRow(5, "99999999999999999999 Island", "Quantity is too large."),
        ],
        summary: { parsedQuantity: 3, matchedQuantity: 2 },
      }),
    });
    const { onImported } = await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "five lines");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const text = container!.textContent ?? "";
    expect(text).toContain("Will be saved: 1 line · 2 copies (Mainboard 2)");
    expect(text).toContain("4 lines could not be matched or parsed and will be left out");
    const list = container!.querySelector('ul[aria-label="Lines that will be left out"]')!;
    const items = [...list.querySelectorAll("li")].map((li) => li.textContent);
    expect(items).toEqual([
      "Line 1: 0 Island (Quantity must be a positive whole number.)",
      "Line 2: -4 Island (Quantity must be a positive whole number.)",
      "Line 4: 1 Card Not Known (No catalog match (name-not-found))",
      "Line 5: 99999999999999999999 Island (Quantity is too large.)",
    ]);
    expect(button("Create deck").disabled).toBe(false);
    expect(onImported).not.toHaveBeenCalled();

    await submit();
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("uses singular grammar and no omission list for a fully valid control", async () => {
    mockFetch();
    await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.textContent).toContain("Will be saved: 1 line · 1 copy (Mainboard 1)");
    expect(container!.querySelector('ul[aria-label="Lines that will be left out"]')).toBeNull();
    expect(container!.textContent).not.toContain("will be left out");
  });

  it("shows the result and creates nothing when every line fails", async () => {
    const allFailing = preview({
      state: "needs-review",
      rows: [
        {
          lineNumber: 1,
          raw: "1 Missing Fixture",
          state: "unresolved",
          value: { board: "mainboard", quantity: 1, name: "Missing Fixture" },
          resolution: { state: "unresolved", reason: "name-not-found" },
        },
        {
          lineNumber: 2,
          raw: "1 Fixture Spell (tst) 2 *F*",
          state: "invalid",
          value: { board: "mainboard", quantity: 1, name: "Fixture Spell", setCode: "tst", collectorNumber: "2" },
          resolution: {
            state: "invalid",
            reason: "finish-not-available",
            detail: "The selected finish is not listed for this exact printing.",
          },
        },
      ],
    });
    mockFetch({ preview: allFailing });
    const { onImported } = await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "all failing");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(resultDialog()).toBeUndefined();
    expect(container!.textContent).toContain("2 lines could not be matched or parsed and will be left out");
    expect(container!.textContent).toContain("Will be saved: 0 lines · 0 copies");
    expect(container!.textContent).toContain("No lines matched a card. Nothing was imported; correct the list");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/decks/import/file/apply")).toBe(false);
    expect(onImported).not.toHaveBeenCalled();
    expect(button("Create deck").disabled).toBe(true);
  });

  it("shows the result before the workspace refresh so a rejected reload cannot hide the created deck", async () => {
    const onImported = vi.fn(async () => {
      throw new Error("reload failed");
    });
    const previewWithMissing = preview({
      rows: [
        ...preview().rows,
        {
          lineNumber: 2,
          raw: "1 Missing Card",
          state: "unresolved",
          value: { board: "mainboard", quantity: 1, name: "Missing Card" },
          resolution: { state: "unresolved", reason: "name-not-found" },
        },
      ],
    });
    mockFetch({ preview: previewWithMissing });
    await mount(onImported);
    await setText(
      container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!,
      "1 Fixture Card\n1 Missing Card",
    );
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const result = resultDialog();
    expect(result.textContent).toContain("The deck was created, but the workspace could not refresh.");
    expect(result.textContent).toContain("importing again would create a second deck.");
    expect(result.textContent).toContain("Line 2: 1 Missing Card (No catalog match (name-not-found))");
    expect(result.textContent).toContain("Correct lines: 1 / 2 card lines");
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/decks/import/file/apply")).toHaveLength(1);
    expect(container!.querySelector("form")).toBeNull();
    expect(button("Create deck")).toBeUndefined();
  });

  it("retries a failed apply with the preview's import id", async () => {
    mockFetch({ applyFailure: { status: 503, body: { error: "The local service is not available." } } });
    const { onImported } = await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(container!.textContent).toContain("The local service is not available.");
    expect(container!.querySelector("form")).not.toBeNull();

    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const applyCalls = fetchMock.mock.calls.filter(([url]) => String(url) === "/api/decks/import/file/apply");
    expect(applyCalls).toHaveLength(2);
    const importIds = applyCalls.map(([, init]) => (init as RequestInit).headers as Record<string, string>);
    expect(importIds[0]!["x-mtg-tool-import-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(importIds[1]!["x-mtg-tool-import-id"]).toBe(importIds[0]!["x-mtg-tool-import-id"]);
    const previewCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/decks/import/file/preview")!;
    expect(((previewCall[1] as RequestInit).headers as Record<string, string>)["x-mtg-tool-import-id"]).toBe(
      importIds[0]!["x-mtg-tool-import-id"],
    );
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("keeps the sheet on an already-created import refusal and opens the named deck", async () => {
    mockFetch({
      applyFailure: {
        status: 409,
        body: {
          error: "This import already created the deck 'Imported deck'. Open it from Decks, or start a new import.",
          code: "deck-import-id-used",
          deckId: IDS.deck,
        },
      },
    });
    const opened: string[] = [];
    const { onImported } = await mount(undefined, { onOpenDeck: (deckId) => opened.push(deckId) });
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container!.textContent).toContain("This import already created the deck 'Imported deck'.");
    expect(container!.querySelector("form")).not.toBeNull();
    expect(container!.querySelector<HTMLInputElement>(".collection-import-name input")?.value).toBe("Imported deck");
    expect(button("Create deck").disabled).toBe(true);
    expect(onImported).not.toHaveBeenCalled();

    const openDeck = button("Open deck");
    expect(openDeck).not.toBeUndefined();
    await click(openDeck);
    expect(opened).toEqual([IDS.deck]);
    expect(container!.querySelector("dialog")).toBeNull();
  });

  it("shows a retained-import refusal without an Open deck action", async () => {
    mockFetch({
      applyFailure: {
        status: 409,
        body: {
          error: "This import already created a deck that is no longer active. Start a new import.",
          code: "deck-import-id-used",
        },
      },
    });
    await mount(undefined, { onOpenDeck: () => undefined });
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container!.textContent).toContain("This import already created a deck that is no longer active.");
    expect(container!.querySelector("form")).not.toBeNull();
    expect(button("Open deck")).toBeUndefined();
    expect(button("Create deck").disabled).toBe(true);
  });

  it("lets Cancel close the sheet while the clipboard permission prompt is pending", async () => {
    mockFetch();
    const { handle } = await mount();
    let resolveRead!: (text: string) => void;
    const readText = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    try {
      await click(button("Paste"));
      expect(button("Cancel").disabled).toBe(false);
      await click(button("Cancel"));
      expect(container!.querySelector("dialog")).toBeNull();

      // Reopen before the prompt settles: a late clipboard result must not
      // repopulate the fresh, empty sheet.
      await act(async () => handle.current!.open());
      expect(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!.value).toBe("");
      await act(async () => {
        resolveRead("1 Fixture Card");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!.value).toBe("");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("lets Escape and the backdrop close the sheet while a read is pending", async () => {
    mockFetch();
    const { handle } = await mount();
    const readText = vi.fn(() => new Promise<string>(() => {}));
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    try {
      await click(button("Paste"));
      await act(async () => {
        dialog().dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
      });
      expect(container!.querySelector("dialog")).toBeNull();

      await act(async () => handle.current!.open());
      await click(button("Paste"));
      const sheet = dialog();
      await act(async () => {
        sheet.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 500, clientY: 500 }));
      });
      await act(async () => {
        sheet.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 500, clientY: 500 }));
      });
      expect(container!.querySelector("dialog")).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("ignores a window file drop while the reviewed preview is still in flight", async () => {
    let releasePreview!: () => void;
    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    mockFetch({ previewGate });
    await mount();
    const textarea = container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!;
    await setText(textarea, "1 Fixture Card");
    await submit();
    expect(container!.textContent).not.toContain("Importing deck…");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(container!.textContent).toContain("Importing deck…");

    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      value: { types: ["Files"], files: [new File(["1 Other Card"], "other.txt", { type: "text/plain" })] },
    });
    await act(async () => {
      window.dispatchEvent(drop);
    });
    expect(textarea.value).toBe("1 Fixture Card");

    await act(async () => {
      releasePreview();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/decks/import/file/preview")).toHaveLength(1);
    expect(container!.querySelector<HTMLInputElement>(".collection-import-name input")?.value).toBe("Imported deck");
  });

  it("fetches a write token before reviewing a deck when the session has none", async () => {
    mockFetch({ token: "fresh-token" });
    await mount(undefined, { writeToken: "" });
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/health")).toHaveLength(1);
    const previews = fetchMock.mock.calls.filter(([url]) => String(url) === "/api/decks/import/file/preview");
    expect(previews).toHaveLength(1);
    expect((previews[0]![1] as RequestInit).headers).toMatchObject({ "x-mtg-tool-write-token": "fresh-token" });
    expect(container!.querySelector<HTMLInputElement>(".collection-import-name input")?.value).toBe("Imported deck");
  });

  it("reviews once when OK is double-clicked while the token is fetched", async () => {
    let release!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockFetch({ tokenGate, token: "fresh-token" });
    await mount(undefined, { writeToken: "" });
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "1 Fixture Card");
    await act(async () => {
      const form = container!.querySelector("form")!;
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => release());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/health")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/decks/import/file/preview")).toHaveLength(1);
  });

  it("keeps a structural file failure blocked", async () => {
    const blocked = preview({
      state: "invalid",
      rows: [
        {
          lineNumber: 1,
          raw: "",
          state: "invalid",
          resolution: { state: "invalid", reason: "source-too-large", detail: "Deck files are limited to 2 MiB." },
        },
      ],
    });
    mockFetch({ preview: blocked });
    const { onImported } = await mount();
    await setText(container!.querySelector<HTMLTextAreaElement>("textarea#deck-import-text")!, "too large");
    await submit();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(container!.textContent).toContain("This file cannot be imported.");
    expect(container!.textContent).toContain("Deck files are limited to 2 MiB.");
    expect(button("Create deck").disabled).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/decks/import/file/apply")).toBe(false);
    expect(onImported).not.toHaveBeenCalled();
  });
});
