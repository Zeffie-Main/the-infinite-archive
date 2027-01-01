import {
  DECK_TITLE_MAX_LENGTH,
  type DeckDocumentResponse,
  type DeckFilePreviewResponse,
  type DeckFormat,
  type DeckSummary,
  deckDocumentResponseSchema,
  deckFilePreviewResponseSchema,
  deckFormatLabels,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { ApiError, parseWire, requestWriteToken, SERVICE_DOWN_MESSAGE, writeApiJson } from "../api/client.js";
import { ImportProgressDialog } from "../collection/collection-import-panel.js";
import "../collection/collection-import-panel.css";
import { focusFirstIn } from "../shared/modal-focus.js";
import { SheetDialog } from "../shared/sheet.js";
import "./deck-import.css";

// A fast preview must not flash the progress box; only a slow one shows it.
const PREVIEW_PROGRESS_DELAY_MS = 250;

// Per-line review choices are stored in a lineNumber-keyed record. The values
// match the shared DeckFileReviewChoice wire contract minus its lineNumber; the
// server validates them when the reviewed file is applied.
type FileChoice =
  | { state: "known"; oracleId: string }
  | { state: "printing"; printingId: string }
  | { state: "unresolved" };
// The reviewed file preview is the server's wire envelope (includes the
// expected catalog snapshot).
type FilePreview = DeckFilePreviewResponse;
type PreviewRow = FilePreview["rows"][number];
type BusyState = "idle" | "reading" | "reviewing" | "importing";
type ImportFailure = { lineNumber: number; raw: string; detail: string };
type ImportResult = {
  failures: ImportFailure[];
  correct: number;
  total: number;
  message?: string;
  adaptations?: string[];
  swaps?: PreviewRow[];
};

function DigitalPrintingNotice({ rows }: { rows: PreviewRow[] }) {
  if (!rows.length) return null;
  return (
    <div className="deck-file-error">
      <strong>Digital-only printings were replaced by the default paper printing:</strong>
      <ul className="deck-import-result-lines" aria-label="Digital printings replaced">
        {rows.map((row) => (
          <li key={`${row.lineNumber}:${row.raw}`}>
            Line: {row.lineNumber} {row.raw}
          </li>
        ))}
      </ul>
    </div>
  );
}

export type DeckImportHandle = {
  open: (request?: { targetDeckId?: string; titleOverride?: string; file?: File }) => void;
  setDragActive: (active: boolean) => void;
};

export function unknownDeckPreferences() {
  const unknown = { state: "unknown", reason: "not-provided" };
  return {
    schemaVersion: 1,
    budget: unknown,
    collectionMode: unknown,
    availability: unknown,
    strategy: unknown,
    normalizedStrategyTags: unknown,
    powerIntent: unknown,
    complexity: unknown,
    proxies: unknown,
    infiniteCombos: unknown,
    tutors: unknown,
    reservedList: unknown,
    protectedCards: [],
    dislikedCards: [],
    printingChoices: {
      gameMedium: "paper",
      preferredLanguages: unknown,
      allowedFinishes: unknown,
      conditions: unknown,
    },
    socialPolicy: neutralSocialPolicy(),
  };
}

function fileChoiceValue(choice?: FileChoice): string {
  if (!choice) return "";
  if (choice.state === "known") return `oracle:${choice.oracleId}`;
  if (choice.state === "printing") return `printing:${choice.printingId}`;
  return "unresolved";
}

/**
 * ManaBox only asks the user to resolve a line when it is genuinely ambiguous
 * between real cards. An unmatched name stays explicit in the result list and
 * never becomes an invented identity, so it is not a review choice.
 */
export function missingDeckFileReviewLines(
  rows: Array<{ lineNumber: number; state: "matched" | "ambiguous" | "unresolved" | "invalid" }>,
  choices: Record<number, unknown>,
): number[] {
  return rows.filter((row) => row.state === "ambiguous" && !choices[row.lineNumber]).map((row) => row.lineNumber);
}

export function isDeckFileDrag(types: Iterable<string>): boolean {
  let hasFiles = false;
  for (const type of types) {
    if (type === "Files") hasFiles = true;
    // Chromium adds these to a native image drag, and app card drags carry their own type.
    else if (type === "text/uri-list" || type === "text/html" || type.startsWith("application/x-infinite-archive-")) {
      return false;
    }
  }
  return hasFiles;
}

function failureDetail(row: PreviewRow): string {
  if (row.resolution?.state === "invalid") return row.resolution.detail;
  if (row.resolution?.state === "unresolved" && row.resolution.reason === "no-paper-printing")
    return "This card has no paper version, so it can't go in a paper deck";
  if (row.resolution?.state === "unresolved") return `No catalog match (${row.resolution.reason})`;
  return "Not imported";
}

/** Every line that will be left out and reported. */
function importFailures(rows: PreviewRow[]): ImportFailure[] {
  return rows
    .filter((row) => row.state === "unresolved" || row.state === "invalid")
    .map((row) => ({
      lineNumber: row.lineNumber,
      raw: row.raw,
      detail: failureDetail(row),
    }));
}

function cardLineTotal(rows: PreviewRow[]): number {
  return rows.length;
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const boardLabel = (board: string) => board.charAt(0).toUpperCase() + board.slice(1);

/** What Create deck will save: accepted lines, their copies and the board each goes to. */
function savedSummary(rows: PreviewRow[]) {
  const accepted = rows.filter((row) => row.state === "matched" || row.state === "ambiguous");
  const boards = new Map<string, number>();
  let copies = 0;
  for (const row of accepted) {
    const quantity = row.value?.quantity ?? 0;
    copies += quantity;
    if (row.value) boards.set(row.value.board, (boards.get(row.value.board) ?? 0) + quantity);
  }
  return { rows: accepted.length, copies, boards: [...boards].map(([board, n]) => `${boardLabel(board)} ${n}`) };
}

function invalidRows(rows: PreviewRow[]): PreviewRow[] {
  return rows.filter((row) => row.state === "invalid");
}

function deckTitleFromFile(file: File): string {
  return file.name.replace(/\.[^.]+$/, "").trim() || "Imported deck";
}

/** The square deck import sheet with a real progress overlay and result report. */
export function DeckImport({
  ref,
  decks,
  deckId,
  writeToken,
  canOpen,
  onImported,
  onOpenDeck,
}: {
  ref?: Ref<DeckImportHandle>;
  decks: DeckSummary[];
  /** The open deck a page-wide drop imports into; empty in the library. */
  deckId: string;
  writeToken: string;
  /** Returns false (after explaining why) when the target deck cannot take an import yet. */
  canOpen: (targetDeckId: string) => boolean;
  /** Shows an applied import in the workspace; the dialog has already closed. */
  onImported: (result: DeckDocumentResponse, target: DeckSummary | undefined) => Promise<void>;
  /** Opens the active deck named by a refused retry of an already-created import. */
  onOpenDeck?: (deckId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [stage, setStage] = useState<"input" | "details">("input");
  const [content, setContent] = useState("");
  const [fileFormat, setFileFormat] = useState<"deck-csv-v1" | "manabox-deck-text-v1">("manabox-deck-text-v1");
  const [sourceName, setSourceName] = useState("");
  const [title, setTitle] = useState("");
  const [targetDeckId, setTargetDeckId] = useState("");
  const deckFormatRef = useRef<DeckFormat>("commander-paper-multiplayer");
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [choices, setChoices] = useState<Record<number, FileChoice>>({});
  const [busy, setBusy] = useState<BusyState>("idle");
  const [showPreviewProgress, setShowPreviewProgress] = useState(false);
  const [importId, setImportId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [importConflict, setImportConflict] = useState<{ deckId?: string } | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const reviewRef = useRef<HTMLDivElement | null>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const previewProgressTimer = useRef<number | null>(null);
  // Bumped when a sheet session starts or ends, so a clipboard/file read from
  // the previous session cannot set content or start a review in this one.
  const readSession = useRef(0);
  const mounted = useRef(true);
  const canOpenRef = useRef(canOpen);
  canOpenRef.current = canOpen;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      previewRequest.current?.abort();
      if (previewProgressTimer.current !== null) window.clearTimeout(previewProgressTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    window.requestAnimationFrame(() => {
      if (stage === "input") inputRef.current?.focus();
      else if (nameRef.current) nameRef.current.focus();
      else if (reviewRef.current) focusFirstIn(reviewRef.current);
    });
  }, [open, stage]);

  const closeImport = useCallback(() => {
    // Reading is the clipboard permission prompt or a file read: it owns no
    // draft, so Cancel, Escape and the backdrop may abandon it.
    if (busy !== "idle" && busy !== "reading") return;
    readSession.current++;
    previewRequest.current = null;
    if (previewProgressTimer.current !== null) window.clearTimeout(previewProgressTimer.current);
    previewProgressTimer.current = null;
    setShowPreviewProgress(false);
    setBusy("idle");
    setOpen(false);
    setStage("input");
    setPreview(null);
    setChoices({});
    setError("");
    setImportConflict(null);
    setImportId(null);
  }, [busy]);

  const openImport = useCallback(
    (target = "", titleOverride = "") => {
      if (!canOpenRef.current(target)) return false;
      readSession.current++;
      setOpen(true);
      setStage("input");
      setContent("");
      setFileFormat("manabox-deck-text-v1");
      setSourceName("");
      setTitle(titleOverride.trim());
      deckFormatRef.current = decks.find((deck) => deck.deckId === target)?.format ?? "commander-paper-multiplayer";
      setTargetDeckId(target);
      setPreview(null);
      setChoices({});
      setBusy("idle");
      setImportId(null);
      setError("");
      setImportConflict(null);
      setResult(null);
      setDragActive(false);
      return true;
    },
    [decks],
  );

  const cancelReview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    if (previewProgressTimer.current !== null) window.clearTimeout(previewProgressTimer.current);
    previewProgressTimer.current = null;
    setShowPreviewProgress(false);
    setBusy("idle");
    setError("");
    setImportConflict(null);
    setImportId(null);
  };

  const reviewContent = useCallback(
    async (text: string, format: "deck-csv-v1" | "manabox-deck-text-v1", titleSeed = "") => {
      previewRequest.current?.abort();
      const controller = new AbortController();
      previewRequest.current = controller;
      const progressId = crypto.randomUUID();
      setBusy("reviewing");
      setShowPreviewProgress(false);
      if (previewProgressTimer.current !== null) window.clearTimeout(previewProgressTimer.current);
      previewProgressTimer.current = window.setTimeout(() => {
        previewProgressTimer.current = null;
        if (mounted.current) setShowPreviewProgress(true);
      }, PREVIEW_PROGRESS_DELAY_MS);
      setError("");
      setImportConflict(null);
      setImportId(progressId);
      try {
        const token = writeToken || (await requestWriteToken());
        if (!mounted.current || controller.signal.aborted) return;
        if (!token) throw new Error(SERVICE_DOWN_MESSAGE);
        const next = parseWire(
          deckFilePreviewResponseSchema,
          await writeApiJson("/api/decks/import/file/preview", {
            method: "POST",
            body: { content: text, format, deckFormat: deckFormatRef.current },
            writeToken: token,
            signal: controller.signal,
            headers: { "x-mtg-tool-import-id": progressId },
          }),
        );
        if (!mounted.current || controller.signal.aborted) return;
        setPreview(next);
        setChoices({});
        setTitle((current) => current.trim() || titleSeed || "Imported deck");
        setStage("details");
      } catch (failure) {
        if (!mounted.current || controller.signal.aborted) return;
        setError((failure as Error).message);
      } finally {
        // A superseded preview must not clear the newer preview's timer or hide
        // its progress: only the request that still owns the sheet may clean up.
        if (previewRequest.current === controller) {
          previewRequest.current = null;
          if (previewProgressTimer.current !== null) {
            window.clearTimeout(previewProgressTimer.current);
            previewProgressTimer.current = null;
          }
          if (mounted.current) {
            setShowPreviewProgress(false);
            if (!controller.signal.aborted) setBusy("idle");
          }
        }
      }
    },
    [writeToken],
  );

  const loadFile = useCallback(async (file: File | undefined, titleSeed = ""): Promise<string | null> => {
    if (!file) return null;
    const extension = file.name.split(".").at(-1)?.toLocaleLowerCase("en-US");
    if (extension !== "txt" && extension !== "csv") {
      setError("Choose a TXT or CSV file to import a deck.");
      return null;
    }
    const session = readSession.current;
    setBusy("reading");
    setError("");
    try {
      const text = await file.text();
      if (!mounted.current || readSession.current !== session) return null;
      setContent(text);
      setFileFormat(extension === "csv" ? "deck-csv-v1" : "manabox-deck-text-v1");
      setSourceName(file.name);
      setTitle((current) => current.trim() || titleSeed.trim() || deckTitleFromFile(file));
      return text;
    } catch (failure) {
      if (mounted.current && readSession.current === session) setError((failure as Error).message);
      return null;
    } finally {
      if (mounted.current && readSession.current === session) setBusy("idle");
    }
  }, []);

  const chooseFile = async (file: File | undefined) => {
    await loadFile(file);
  };

  const startReview = async () => {
    if (busy !== "idle" || previewRequest.current) return;
    if (!content.trim()) {
      setError("Add a deck list first.");
      inputRef.current?.focus();
      return;
    }
    await reviewContent(content, fileFormat);
  };

  const startReviewFromFile = useCallback(
    async (file: File | undefined, titleOverride = "") => {
      if (!file) return;
      if (busy !== "idle" && busy !== "reading") return;
      const text = await loadFile(file, titleOverride);
      if (text === null) return;
      await reviewContent(
        text,
        file.name.toLocaleLowerCase("en-US").endsWith(".csv") ? "deck-csv-v1" : "manabox-deck-text-v1",
        titleOverride || deckTitleFromFile(file),
      );
    },
    [busy, loadFile, reviewContent],
  );

  const backToInput = () => {
    if (busy !== "idle") return;
    setStage("input");
    setPreview(null);
    setChoices({});
    setError("");
    setImportConflict(null);
    setImportId(null);
  };

  const pasteFromClipboard = async () => {
    if (busy !== "idle") return;
    if (!navigator.clipboard?.readText) {
      setError("Clipboard access is unavailable. Paste with Ctrl+V or choose From file.");
      return;
    }
    const session = readSession.current;
    setBusy("reading");
    setError("");
    try {
      const text = await navigator.clipboard.readText();
      if (!mounted.current || readSession.current !== session) return;
      if (!text.trim()) {
        setError("The clipboard is empty.");
        return;
      }
      setContent(text);
      setFileFormat("manabox-deck-text-v1");
      setSourceName("");
      setTitle((current) => current.trim() || "Imported deck");
    } catch {
      if (mounted.current && readSession.current === session)
        setError("Clipboard access was denied. Paste with Ctrl+V or choose From file.");
    } finally {
      if (mounted.current && readSession.current === session) setBusy("idle");
    }
  };

  const missingReviewLines = preview ? missingDeckFileReviewLines(preview.rows, choices) : [];
  const failures = preview ? importFailures(preview.rows) : [];
  const swaps = preview?.rows.filter((row) => row.digitalPrintingReplaced) ?? [];
  const adaptations =
    preview?.rows.flatMap((row) =>
      row.resolution?.state === "matched" && row.resolution.adaptedFrom
        ? [`Line ${row.lineNumber}: ${row.resolution.adaptedFrom} → ${row.resolution.canonicalName}`]
        : [],
    ) ?? [];
  const fileLevelInvalid = preview?.state === "invalid";
  const blockingRows = fileLevelInvalid && preview ? invalidRows(preview.rows) : [];
  const importableRows = preview && !fileLevelInvalid ? preview.rows.length - failures.length : 0;
  const saved = savedSummary(preview && !fileLevelInvalid ? preview.rows : []);
  const canApply =
    Boolean(preview) &&
    Boolean(writeToken) &&
    busy === "idle" &&
    Boolean(targetDeckId || title.trim()) &&
    importableRows > 0 &&
    !fileLevelInvalid &&
    missingReviewLines.length === 0 &&
    !importConflict;

  const focusFirstMissingReview = () => {
    const first = missingReviewLines[0];
    if (!first) return;
    const control = reviewRef.current?.querySelector<HTMLSelectElement>(`[data-review-line="${first}"]`);
    control?.scrollIntoView({ block: "center", behavior: "smooth" });
    control?.focus({ preventScroll: true });
  };

  const apply = async () => {
    if (!canOpenRef.current(targetDeckId)) return;
    if (!preview || !canApply) {
      if (preview && missingReviewLines.length > 0) {
        setError(
          `${missingReviewLines.length} ${
            missingReviewLines.length === 1 ? "line is" : "lines are"
          } ambiguous between real cards. Choose a card for each line.`,
        );
        focusFirstMissingReview();
      }
      return;
    }
    const target = decks.find((deck) => deck.deckId === targetDeckId);
    if (targetDeckId && !target) {
      setError("The target deck is no longer available. Close this sheet and reopen the deck, then try again.");
      return;
    }
    const progressId = importId ?? crypto.randomUUID();
    const failed = failures;
    const total = cardLineTotal(preview.rows);
    setBusy("importing");
    setError("");
    setImportConflict(null);
    let body: DeckDocumentResponse;
    try {
      body = parseWire(
        deckDocumentResponseSchema,
        await writeApiJson("/api/decks/import/file/apply", {
          method: "POST",
          body: {
            content,
            format: fileFormat,
            deckFormat: deckFormatRef.current,
            sourceContentSha256: preview.sourceContentSha256,
            expectedCatalogSnapshotId: preview.expectedCatalogSnapshotId,
            ...(preview.expectedCatalogReview ? { expectedCatalogReview: preview.expectedCatalogReview } : {}),
            title: target?.title ?? title.trim(),
            notes: "",
            preferences: unknownDeckPreferences(),
            choices: Object.entries(choices).map(([lineNumber, choice]) => ({
              lineNumber: Number(lineNumber),
              ...choice,
            })),
            ...(target ? { targetDeckId: target.deckId, expectedActiveVersionId: target.versionId } : {}),
          },
          writeToken,
          headers: { "x-mtg-tool-import-id": progressId },
        }),
      );
    } catch (failure) {
      if (mounted.current) {
        setImportConflict(
          failure instanceof ApiError && failure.code === "deck-import-id-used"
            ? { ...(failure.deckId ? { deckId: failure.deckId } : {}) }
            : null,
        );
        setError((failure as Error).message);
        setBusy("idle");
      }
      return;
    }

    // The write is committed. Show the report before the navigation refresh so
    // a failed reload cannot hide it or invite a duplicate import.
    setOpen(false);
    setPreview(null);
    setContent("");
    setFileFormat("manabox-deck-text-v1");
    setSourceName("");
    setChoices({});
    setImportId(null);
    setBusy("idle");
    const report =
      failed.length > 0 || adaptations.length > 0 || swaps.length > 0
        ? { failures: failed, correct: total - failed.length, total, adaptations, swaps }
        : null;
    if (report) setResult(report);
    try {
      await onImported(body, target);
    } catch {
      if (!mounted.current) return;
      setResult((current) => ({
        failures: current?.failures ?? [],
        adaptations: current?.adaptations ?? adaptations,
        swaps: current?.swaps ?? swaps,
        correct: current?.correct ?? total,
        total: current?.total ?? total,
        message:
          "The deck was created, but the workspace could not refresh. Reopen it from Decks; importing again would create a second deck.",
      }));
    }
  };

  const openConflictDeck = () => {
    const id = importConflict?.deckId;
    if (!id || !onOpenDeck) return;
    closeImport();
    onOpenDeck(id);
  };

  const selectChoice = (lineNumber: number, value: string) => {
    setError("");
    setChoices((current) => {
      const next = { ...current };
      if (!value) delete next[lineNumber];
      else if (value === "unresolved") next[lineNumber] = { state: "unresolved" };
      else if (value.startsWith("oracle:")) next[lineNumber] = { state: "known", oracleId: value.slice(7) };
      else next[lineNumber] = { state: "printing", printingId: value.slice(9) };
      return next;
    });
  };

  useImperativeHandle(
    ref,
    () => ({
      open: ({ targetDeckId: target = "", titleOverride = "", file } = {}) => {
        if (!openImport(target, titleOverride)) return;
        if (file) void startReviewFromFile(file, titleOverride);
      },
      setDragActive,
    }),
    [openImport, startReviewFromFile],
  );

  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      if (!event.dataTransfer || !isDeckFileDrag(event.dataTransfer.types)) return;
      event.preventDefault();
      // A drop would reset the draft under an in-flight preview or apply, so it
      // stays ignored until the sheet is idle.
      if (busy !== "idle") return;
      event.dataTransfer.dropEffect = "copy";
      setDragActive(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget === null) setDragActive(false);
    };
    const onDragEnd = () => setDragActive(false);
    const onDrop = (event: DragEvent) => {
      if (!event.dataTransfer || !isDeckFileDrag(event.dataTransfer.types)) return;
      event.preventDefault();
      setDragActive(false);
      if (busy !== "idle") return;
      const file = event.dataTransfer.files[0];
      if (openImport(deckId) && file) void startReviewFromFile(file);
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("drop", onDrop);
    };
  }, [busy, deckId, openImport, startReviewFromFile]);

  const busyNow = busy !== "idle";
  const inputRows = preview?.rows.length ?? 0;
  const inputStatus = preview
    ? `${plural(preview.summary.sourceRows, "row")} · ${plural(preview.summary.parsedQuantity, "copy", "copies")} · ${preview.summary.matchedRows} matched${preview.summary.ambiguousRows ? ` · ${preview.summary.ambiguousRows} ambiguous` : ""}${preview.summary.unresolvedRows ? ` · ${preview.summary.unresolvedRows} unmatched` : ""}`
    : "";

  return (
    <>
      {open && (
        <SheetDialog
          title={targetDeckId ? "Import into this deck" : "Import a deck"}
          onClose={closeImport}
          busy={busy === "importing"}
          label={targetDeckId ? "Import into this deck" : "Import a deck"}
          className="collection-import-sheet deck-import-sheet"
        >
          <form
            className="collection-import-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (stage === "input") void startReview();
              else void apply();
            }}
          >
            {stage === "input" ? (
              <div className="collection-import-stage">
                <div className="collection-import-input-block">
                  <label htmlFor="deck-import-text">Deck list</label>
                  <textarea
                    id="deck-import-text"
                    ref={inputRef}
                    value={content}
                    disabled={busyNow}
                    spellCheck={false}
                    placeholder={"One card per line, for example:\n1 Sol Ring (CMM) 400\n2 Arcane Signet"}
                    onChange={(event) => {
                      setContent(event.currentTarget.value);
                      setFileFormat("manabox-deck-text-v1");
                      setSourceName("");
                      setError("");
                    }}
                  />
                  <div className="collection-import-source-actions">
                    {sourceName && <span className="collection-import-source-summary">Source: {sourceName}</span>}
                    <label className="collection-import-link collection-import-file-control">
                      From file
                      <input
                        type="file"
                        accept=".txt,.csv,text/plain,text/csv"
                        disabled={busyNow}
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0];
                          event.currentTarget.value = "";
                          void chooseFile(file);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="collection-import-link"
                      disabled={busyNow}
                      onClick={() => void pasteFromClipboard()}
                    >
                      Paste
                    </button>
                  </div>
                </div>
                {error && (
                  <p className="deck-file-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="collection-import-stage-actions">
                  <span className="collection-import-stage-spacer" />
                  <button
                    type="button"
                    className="secondary-button collection-import-compact-button"
                    onClick={closeImport}
                    disabled={busy !== "idle" && busy !== "reading"}
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={busyNow || !content.trim()}>
                    {busy === "reading" ? "Reading…" : "Review import"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="collection-import-stage" ref={reviewRef}>
                <p className="collection-import-source-summary" role="status">
                  {sourceName ? `Source: ${sourceName} · ` : ""}
                  {inputStatus}
                </p>
                {!targetDeckId && (
                  <label className="collection-import-name">
                    Deck name
                    <input
                      ref={nameRef}
                      type="text"
                      value={title}
                      maxLength={DECK_TITLE_MAX_LENGTH}
                      disabled={busyNow}
                      onChange={(event) => {
                        setTitle(event.currentTarget.value);
                        setError("");
                      }}
                    />
                  </label>
                )}
                {!targetDeckId && (
                  <label className="collection-import-name">
                    Format
                    <select
                      aria-label="Deck format"
                      value="commander-paper-multiplayer"
                      disabled={busyNow}
                      onChange={() => undefined}
                    >
                      <option value="commander-paper-multiplayer">{deckFormatLabels[deckFormatRef.current]}</option>
                    </select>
                  </label>
                )}
                {preview?.notes?.map((note) => (
                  <p className="collection-import-note" key={note}>
                    {note}
                  </p>
                ))}
                {blockingRows.length > 0 && (
                  <div className="deck-file-error" role="alert">
                    <strong>This file cannot be imported. Correct these source problems and check again:</strong>
                    <ul className="deck-import-result-lines" aria-label="Blocking file problems">
                      {blockingRows.map((row) => (
                        <li key={`${row.lineNumber}:${row.raw}`}>
                          Line {row.lineNumber}: {row.raw || "(empty line)"} ({failureDetail(row)})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!fileLevelInvalid && (
                  <p className="collection-import-note">
                    Will be saved: {plural(saved.rows, "line")} · {plural(saved.copies, "copy", "copies")}
                    {saved.boards.length > 0 && ` (${saved.boards.join(", ")})`}
                  </p>
                )}
                {!fileLevelInvalid && failures.length > 0 && (
                  <div className="deck-import-review">
                    <strong>
                      {plural(failures.length, "line")} could not be matched or parsed and will be left out:
                    </strong>
                    <ul className="deck-import-result-lines" aria-label="Lines that will be left out">
                      {failures.map((line) => (
                        <li key={`${line.lineNumber}:${line.raw}`}>
                          Line {line.lineNumber}: {line.raw || "(empty line)"} ({line.detail})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!fileLevelInvalid && adaptations.length > 0 && (
                  <div className="deck-import-review">
                    <strong>Review spelling adaptations</strong>
                    <p className="collection-import-note">
                      Each supplied name has one close canonical match. Check these before importing.
                    </p>
                    <ul className="deck-import-review-list" aria-label="Spelling adaptations">
                      {adaptations.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {preview && preview.summary.ambiguousRows > 0 && (
                  <div className="deck-import-review">
                    <strong>Review ambiguous lines</strong>
                    <p className="collection-import-note">
                      These names match more than one real card. Choose the intended card; the import cannot guess.
                    </p>
                    <ol className="deck-import-review-list" aria-label="Ambiguous deck lines">
                      {preview.rows
                        .filter((row) => row.state === "ambiguous")
                        .map((row) => (
                          <li key={`${row.lineNumber}:${row.raw}`}>
                            <span>
                              Line {row.lineNumber}: {row.raw}
                            </span>
                            {row.resolution?.state === "ambiguous" && (
                              <select
                                aria-label={`Review line ${row.lineNumber}`}
                                data-review-line={row.lineNumber}
                                value={fileChoiceValue(choices[row.lineNumber])}
                                disabled={busyNow}
                                onChange={(event) => selectChoice(row.lineNumber, event.currentTarget.value)}
                              >
                                <option value="">Choose the intended card…</option>
                                {row.resolution.candidates
                                  .filter((candidate) => candidate.oracleId)
                                  .map((candidate) =>
                                    (row.value?.setCode || row.value?.scryfallId) && candidate.printingId ? (
                                      <option key={candidate.printingId} value={`printing:${candidate.printingId}`}>
                                        {candidate.canonicalName} · {candidate.setCode?.toUpperCase()}{" "}
                                        {candidate.collectorNumber} · {candidate.language?.toUpperCase()}
                                      </option>
                                    ) : (
                                      <option key={candidate.oracleId} value={`oracle:${candidate.oracleId}`}>
                                        {candidate.canonicalName}
                                      </option>
                                    ),
                                  )}
                              </select>
                            )}
                          </li>
                        ))}
                    </ol>
                    {missingReviewLines.length > 0 && (
                      <p role="alert" className="deck-file-error">
                        {missingReviewLines.length} {missingReviewLines.length === 1 ? "line needs" : "lines need"} a
                        card choice before importing.
                      </p>
                    )}
                  </div>
                )}
                {preview && !fileLevelInvalid && importableRows === 0 && (
                  <p className="deck-file-error" role="alert">
                    No lines matched a card. Nothing was imported; correct the list and check again.
                  </p>
                )}
                {error && (
                  <p className="deck-file-error" role="alert">
                    {error}
                  </p>
                )}
                {importConflict?.deckId && onOpenDeck && (
                  <button type="button" className="collection-import-link" onClick={openConflictDeck}>
                    Open deck
                  </button>
                )}
                <div className="collection-import-stage-actions">
                  <button
                    type="button"
                    className="secondary-button collection-import-compact-button"
                    onClick={backToInput}
                    disabled={busyNow}
                  >
                    Back
                  </button>
                  <span className="collection-import-stage-spacer" />
                  <button
                    type="button"
                    className="secondary-button collection-import-compact-button"
                    onClick={closeImport}
                    disabled={busyNow}
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={!canApply}>
                    {busy === "importing" ? "Importing…" : targetDeckId ? "Add cards" : "Create deck"}
                  </button>
                </div>
              </div>
            )}
          </form>
        </SheetDialog>
      )}
      {(busy === "importing" || (busy === "reviewing" && showPreviewProgress)) && (
        <ImportProgressDialog
          stage={busy}
          importId={importId}
          onCancel={cancelReview}
          progressPath="/api/decks/import/progress"
          title="Importing deck…"
        />
      )}
      {result && (
        <SheetDialog
          title="Import result"
          subtitle={
            result.message ??
            (result.failures.length > 0
              ? "There were some errors during import."
              : result.adaptations?.length
                ? "Spelling adaptations applied."
                : "All lines matched.")
          }
          onClose={() => setResult(null)}
          className="collection-import-sheet deck-import-result-sheet"
        >
          <DigitalPrintingNotice rows={result.swaps ?? []} />
          {result.adaptations && result.adaptations.length > 0 && (
            <ul className="deck-import-result-lines" aria-label="Spelling adaptations">
              {result.adaptations.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          {result.failures.length > 0 && (
            <ul className="deck-import-result-lines" aria-label="Lines not imported">
              {result.failures.map((line) => (
                <li key={`${line.lineNumber}:${line.raw}`}>
                  Line {line.lineNumber}: {line.raw || "(empty line)"} ({line.detail})
                </li>
              ))}
            </ul>
          )}
          <p className="deck-import-result-count">
            Correct lines: {result.correct} / {result.total} card lines
          </p>
          <div className="collection-import-stage-actions">
            <span className="collection-import-stage-spacer" />
            <button type="button" onClick={() => setResult(null)}>
              OK
            </button>
          </div>
        </SheetDialog>
      )}
      {dragActive && (
        <div
          className="deck-file-global-drop"
          aria-hidden="true"
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setDragActive(false);
            if (busy !== "idle") return;
            if (openImport(deckId)) void startReviewFromFile(event.dataTransfer.files[0]);
          }}
        >
          <span>Drop a TXT file to import its deck list</span>
        </div>
      )}
    </>
  );
}
