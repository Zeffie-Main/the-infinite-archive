import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, readApiJson, writeApiJson } from "../api/client.js";
import { BinderPicker } from "../shared/binder-picker.js";
import { saveImportedBinderPresentation } from "../shared/binder-presentation.js";
import { formatFileSize } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { containFocus } from "../shared/modal-focus.js";
import { SheetDialog } from "../shared/sheet.js";
import type { ImportPreview, NamedImportPreview } from "../shared/types.js";
import { BinderDialog } from "./binder-dialog.js";
import {
  type CollectionImportDestination,
  type CollectionImportDestinationOption,
  destinationProblem,
  hasBlockingImportRows,
  type ImportApplyResult,
  importPreviewProblem,
  importSuccessMessage,
  legacyImportApplyBody,
  namedImportApplyBody,
  parseLegacyImportApplyResult,
  parseNamedImportApplyResult,
  reviewMatchesDestination,
} from "./collection-import-controller.js";
import { collectionTextLineNumbers, collectionTextToCsv } from "./collection-text-input.js";
import "./collection-import-panel.css";

export type ImportBusyState = "idle" | "reading" | "reviewing" | "importing";
type BusyState = ImportBusyState;
type InputMode = "text" | "csv";
type ImportStage = "input" | "destination";
type DestinationChoice = "none" | "existing";
// ManaBox opens Import with plain text selected; a CSV file or radio is explicit.
const DEFAULT_INPUT_MODE: InputMode = "text";
type SourceKind = "none" | "file" | "paste" | "typed" | "edited";
type Notice = { kind: "success" | "info" | "error"; text: string };

export type ImportSuccessNotice = {
  message: string;
  quantity: number;
  warningCount: number;
  warnings: Array<{ code: string; message: string; rowNumber?: number }>;
};

/** A file dropped on the Collections overview, consumed once per token. */
export type DroppedImportFile = { file: File; token: number };

/** A refused file drop for the open sheet, consumed once per token. */
export type DroppedImportFailure = { message: string; token: number };

const PANEL_ID = "collection-import-panel";
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

// A text file that starts with a CSV header is a collection CSV even without a .csv name.
function looksLikeCsvHeader(text: string): boolean {
  const line = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .find((value) => value.trim() !== "");
  if (!line) return false;
  return line.split(",").some((cell) => {
    const label = cell
      .trim()
      .replace(/^"+|"+$/g, "")
      .trim()
      .toLocaleLowerCase("en-US");
    return label === "name" || label === "card name";
  });
}

export function importSuccessNotice(message: string, quantity: number, preview: ImportPreview): ImportSuccessNotice {
  return {
    message,
    quantity,
    warningCount: preview.issueCount,
    warnings: preview.issues
      .filter((issue) => issue.severity === "warning")
      .slice(0, 20)
      .map(({ code, message: warning, rowNumber }) => ({
        code,
        message: warning,
        ...(rowNumber ? { rowNumber } : {}),
      })),
  };
}

function inputByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function canStartCollectionImport({
  stage,
  active,
  serviceAvailable,
  writeToken,
  fileText,
  sourceLabel,
  destinationReady,
  busy,
}: {
  stage: ImportStage;
  active: boolean;
  serviceAvailable: boolean;
  writeToken: string;
  fileText: string;
  sourceLabel: string;
  destinationReady: boolean;
  busy: boolean;
}): boolean {
  return (
    stage === "destination" &&
    active &&
    serviceAvailable &&
    Boolean(writeToken) &&
    Boolean(fileText) &&
    Boolean(sourceLabel) &&
    destinationReady &&
    !busy
  );
}

type ImportReviewResult = { preview: ImportPreview; review: NamedImportPreview | null };

type ImportProgressPhase = "reading" | "matching" | "preparing" | "saving";

type ImportProgressState = {
  phase: ImportProgressPhase;
  completed: number;
  total: number;
  percent: number;
  done: boolean;
};

const IMPORT_PROGRESS_POLL_MS = 250;
const IMPORT_PROGRESS_MISS_LIMIT = 10;
// The preview registers the id only after it parses the body and the read store
// warms, so 404s before the first success are expected; this ~30 s ceiling keeps
// a preview that never registers from being polled forever.
const IMPORT_PROGRESS_REGISTRATION_MISS_LIMIT = 120;

const IMPORT_PHASE_LABELS: Record<ImportProgressPhase, string> = {
  reading: "Reading the file…",
  matching: "Matching cards…",
  preparing: "Preparing cards…",
  saving: "Saving…",
};

/** Reject a malformed poll body instead of rendering an invented percentage. */
function parseImportProgress(raw: unknown): ImportProgressState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const phase = record.phase;
  if (phase !== "reading" && phase !== "matching" && phase !== "preparing" && phase !== "saving") return null;
  const { completed, total, percent } = record;
  if (
    typeof completed !== "number" ||
    typeof total !== "number" ||
    typeof percent !== "number" ||
    !Number.isFinite(completed) ||
    !Number.isFinite(total) ||
    !Number.isFinite(percent)
  ) {
    return null;
  }
  return {
    phase,
    completed,
    total,
    percent: Math.max(0, Math.min(100, Math.round(percent))),
    done: record.done === true,
  };
}

function useImportProgress(importId: string | null | undefined, progressPath: string): ImportProgressState | null {
  const [progress, setProgress] = useState<ImportProgressState | null>(null);
  useEffect(() => {
    if (!importId) return;
    let cancelled = false;
    let misses = 0;
    let registered = false;
    let timer: number | undefined;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const next = parseImportProgress(
          await readApiJson<unknown>(`${progressPath}/${encodeURIComponent(importId)}`, {
            signal: controller.signal,
          }),
        );
        registered = true;
        misses = 0;
        if (!cancelled && next) {
          // A late response never walks the bar backwards.
          setProgress((previous) => (previous && previous.percent > next.percent ? previous : next));
          if (next.done) return;
        }
      } catch (error) {
        // Before the first success the server may not have registered the id yet;
        // after it, a run of 404s means the entry expired, so stop and keep the
        // last measurement instead of polling.
        if (error instanceof ApiError && error.status === 404) {
          misses += 1;
          const limit = registered ? IMPORT_PROGRESS_MISS_LIMIT : IMPORT_PROGRESS_REGISTRATION_MISS_LIMIT;
          if (!cancelled && misses >= limit) return;
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void poll(), IMPORT_PROGRESS_POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [importId, progressPath]);
  return progress;
}

/**
 * Validate the staged file before the destination chooser opens. The read-only
 * route runs the same parser and resolution as the eventual import, without a
 * destination or a write, so its refusal is the exact reason shown in the sheet.
 */
async function requestImportValidation(csv: string, writeToken: string, signal: AbortSignal): Promise<ImportPreview> {
  const body = await writeApiJson<ImportPreview | { error?: string }>("/api/collection/import/validate", {
    method: "POST",
    body: { csv, format: "auto", corrections: [] },
    writeToken,
    signal,
  });
  if (!("summary" in body)) {
    throw new Error("error" in body && body.error ? body.error : "The file could not be checked.");
  }
  return body;
}

async function requestImportReview(
  csv: string,
  mode: "named" | "legacy",
  destination: CollectionImportDestination | null,
  writeToken: string,
  signal: AbortSignal,
  importId: string,
): Promise<ImportReviewResult> {
  if (mode === "named") {
    if (!destination) throw new Error("Choose an import destination first.");
    const body = await writeApiJson<NamedImportPreview | { error?: string }>("/api/collection/named/import/preview", {
      method: "POST",
      body: { csv, format: "auto", corrections: [], destination },
      writeToken,
      signal,
      headers: { "x-mtg-tool-import-id": importId },
    });
    if (!("preview" in body)) {
      throw new Error("error" in body && body.error ? body.error : "The file could not be checked.");
    }
    if (!reviewMatchesDestination(destination, body)) {
      throw new Error("The local service returned a different import destination. Choose Import again.");
    }
    return { preview: body.preview, review: body };
  }

  const body = await writeApiJson<ImportPreview | { error?: string }>("/api/collection/import/preview", {
    method: "POST",
    body: { csv, format: "auto", corrections: [] },
    writeToken,
    signal,
    headers: { "x-mtg-tool-import-id": importId },
  });
  if (!("summary" in body)) {
    throw new Error("error" in body && body.error ? body.error : "The file could not be checked.");
  }
  return { preview: body, review: null };
}

/**
 * Centred progress surface for the one-step import. The server yields between
 * row batches and publishes measured rows, so the bar advances on a real
 * percentage; polling is read-only. Reviewing can still be cancelled because
 * nothing is written yet, while a dispatched apply is one atomic transaction and
 * its control stays disabled rather than pretending it could unwind.
 */
export function ImportProgressDialog({
  stage,
  importId,
  onCancel,
  progressPath = "/api/collection/import/progress",
  title = "Importing cards…",
  returnFocus,
}: {
  stage: "reviewing" | "importing";
  importId?: string | null;
  onCancel: () => void;
  /** The shared progress endpoint root for the import family (collection by default). */
  progressPath?: string;
  title?: string;
  /** The control that started the check; busy buttons disable and lose focus before mount. */
  returnFocus?: () => HTMLElement | null;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = `${PANEL_ID}-progress-title`;
  const stageId = `${PANEL_ID}-progress-stage`;
  const canCancel = stage === "reviewing";
  const progress = useImportProgress(importId, progressPath);
  const tracked = Boolean(importId);
  const percent = progress?.percent ?? 0;
  // The commit has no measured percent; the bar holds and the phase names it.
  const measured = tracked && (progress?.phase !== "saving" || progress.done);
  const phaseText = progress
    ? IMPORT_PHASE_LABELS[progress.phase]
    : canCancel
      ? "Checking the file…"
      : IMPORT_PHASE_LABELS.saving;
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // This dialog only opens over the import sheet, which owns the body scroll
    // lock. A second snapshot here would restore "hidden" after the sheet's
    // cleanup and leave the page locked once both unmount together.
    element.showModal();
    const frame = window.requestAnimationFrame(() => {
      if (element.isConnected && element.open) cancel.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      element.close();
      // A failed or cancelled check closes only this overlay; the sheet's
      // Import control that opened it must not lose focus to <body>.
      const target = returnFocus?.() ?? opener;
      if (target?.isConnected) target.focus();
    };
  }, []);
  useEffect(() => {
    if (canCancel) return;
    dialog.current?.focus();
  }, [canCancel]);
  return (
    <dialog
      ref={dialog}
      className="collection-import-progress-dialog"
      aria-labelledby={titleId}
      aria-describedby={stageId}
      aria-busy="true"
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        if (canCancel) onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <h2 id={titleId}>{title}</h2>
      <p id={stageId} className="collection-import-progress-stage" role="status">
        {phaseText}
      </p>
      {measured && (
        <p className="collection-import-progress-percent" aria-hidden="true">
          {percent}%
        </p>
      )}
      <div
        className="collection-import-progress-track"
        role="progressbar"
        aria-label="Import progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={measured ? percent : undefined}
        aria-valuetext={
          // The commit is one unmeasurable transaction, so Saving names the phase
          // rather than claiming a measured percent inside it.
          tracked && progress && progress.phase !== "saving"
            ? `${phaseText.replace(/…$/u, "")}, ${percent}%`
            : phaseText
        }
      >
        <span
          className={`collection-import-progress-bar${tracked ? "" : " collection-import-progress-bar--indeterminate"}`}
          aria-hidden="true"
          style={tracked ? { width: `${percent}%` } : undefined}
        />
      </div>
      <p className="collection-import-progress-note">
        {canCancel
          ? "Nothing is saved until this check finishes."
          : "The save is already running and cannot be cancelled."}
      </p>
      <button type="button" ref={cancel} onClick={onCancel} disabled={!canCancel}>
        Cancel
      </button>
    </dialog>
  );
}

/**
 * The single import surface on the Collections overview. File selection only
 * reads local text. Import obtains the guarded review, refuses a file that
 * cannot be applied, and otherwise applies that exact review without a second
 * confirmation or a rendered preview.
 */
export function CollectionImportPanel({
  active,
  mode,
  writeToken,
  serviceAvailable,
  destinations,
  invalidationSignal,
  open,
  droppedFile,
  dropFailure,
  onDropFailureHandled,
  onClose,
  onBusyChange,
  onApplied,
  onSucceeded,
  onCollectionChanged,
}: {
  /** True only while the overview is the visible screen. */
  active: boolean;
  /** Legacy is offered only for the explicit metadata-absent fallback. */
  mode: "named" | "legacy";
  writeToken: string;
  serviceAvailable: boolean;
  destinations: readonly CollectionImportDestinationOption[];
  /** Re-read/invalidate a retained draft after rename, import or catalog change. */
  invalidationSignal: number;
  /** The overlay is shown only while open; the draft survives closing. */
  open: boolean;
  /** A file dropped on the overview, loaded once per token while this panel is mounted. */
  droppedFile?: DroppedImportFile | null;
  /** A refused drop for the open sheet, shown inside it once per token. */
  dropFailure?: DroppedImportFailure | null;
  /** Clears the parent's refused drop when the sheet opens or closes. */
  onDropFailureHandled?: () => void;
  onClose: () => void;
  /** Reports read/write activity so the overview's disclosure stays truthful. */
  onBusyChange?: (busy: ImportBusyState) => void;
  onApplied: () => void;
  onSucceeded?: (notice: ImportSuccessNotice) => void;
  onCollectionChanged: () => void;
}) {
  const [inputMode, setInputMode] = useState<InputMode>(DEFAULT_INPUT_MODE);
  const [rawInput, setRawInput] = useState("");
  const [sourceKind, setSourceKind] = useState<SourceKind>("none");
  const [stage, setStage] = useState<ImportStage>("input");
  const [fileName, setFileName] = useState("");
  const [fileText, setFileText] = useState("");
  // A destination is deliberately unselected at first: the chooser stays compact
  // until the user picks an existing collection or creates one.
  const [destinationChoice, setDestinationChoice] = useState<DestinationChoice>("none");
  const [existingId, setExistingId] = useState("");
  const [newBinderOpen, setNewBinderOpen] = useState(false);
  // The shared dialog collects these; the guarded apply creates the binder.
  const pendingPresentation = useRef<{
    displayName: string;
    accentColor: string;
    coverImage: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<BusyState>("idle");
  const [importId, setImportId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const inputFieldId = `${PANEL_ID}-input`;
  const inputModeGroupId = `${PANEL_ID}-input-mode`;
  const helpId = `${PANEL_ID}-help`;
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const submitRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const publicationRef = useRef(false);
  const importOpener = useRef<HTMLElement | null>(null);
  const activeRef = useRef(active);
  const mounted = useRef(true);
  const observedSignal = useRef(invalidationSignal);
  const skipNextSignalInvalidation = useRef(false);
  const previousMode = useRef(mode);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  // The overview keeps this panel mounted while collapsed. Publish the current
  // read/write activity so its compact trigger can show pending work and stay
  // open while the guarded apply is still in flight.
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(
    () => () => {
      onBusyChange?.("idle");
    },
    [onBusyChange],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
      request.current?.abort();
      request.current = null;
    };
  }, []);

  const invalidate = useCallback((options: { notice?: Notice | null } = {}) => {
    generation.current += 1;
    request.current?.abort();
    request.current = null;
    if (!publicationRef.current) {
      busyRef.current = false;
      setBusy("idle");
    }
    if (options.notice !== undefined) setNotice(options.notice);
  }, []);

  // A hidden overview keeps its safe draft but suspends reads.
  useEffect(() => {
    if (active) return;
    invalidate();
  }, [active, invalidate]);

  // Rename, catalog refresh and successful import signals keep the draft but
  // retire any in-flight read so it cannot publish into a changed overview.
  useEffect(() => {
    if (observedSignal.current === invalidationSignal) return;
    observedSignal.current = invalidationSignal;
    if (skipNextSignalInvalidation.current) {
      skipNextSignalInvalidation.current = false;
      return;
    }
    invalidate({
      // Preserve an existing success notice when this signal came from our own
      // successful import; only a retained draft needs the recheck prompt.
      notice:
        fileName && fileText
          ? { kind: "info", text: "The collection list changed. Choose Import to check this file again." }
          : undefined,
    });
  }, [fileText, fileName, invalidate, invalidationSignal]);

  // A list refresh only invalidates the destination if the selected binder is
  // gone. The guarded apply still checks the exact review against the store.
  useEffect(() => {
    if (destinationChoice !== "existing" || !existingId) return;
    if (destinations.some((option) => option.collectionId === existingId)) return;
    setExistingId("");
    setDestinationChoice("none");
    invalidate({
      notice: {
        kind: "info",
        text: "The selected binder is no longer available. Choose a destination and import again.",
      },
    });
  }, [destinationChoice, destinations, existingId, invalidate]);

  // A mode change is a different destination contract; reset the draft rather
  // than carrying a named draft into the legacy primary source or vice versa.
  useEffect(() => {
    if (previousMode.current === mode) return;
    previousMode.current = mode;
    invalidate({ notice: null });
    setRawInput("");
    setFileName("");
    setFileText("");
    setSourceKind("none");
    setStage("input");
    setDestinationChoice("none");
    setExistingId("");
  }, [invalidate, mode]);

  const selectedDestination = (): CollectionImportDestination | null => {
    if (destinationChoice === "existing") {
      return existingId ? { kind: "existing", collectionId: existingId } : null;
    }
    return null;
  };

  const openNewDestination = () => {
    if (busyRef.current) return;
    invalidate({ notice: null });
    setNewBinderOpen(true);
  };

  // The stacked New binder dialog owns name, colour and image; its guarded import
  // creates the binder.
  const createBinderAndImport = (input: { displayName: string; accentColor: string; coverImage: string | null }) => {
    pendingPresentation.current = input;
    setNewBinderOpen(false);
    setDestinationChoice("none");
    setExistingId("");
    invalidate({ notice: null });
    // Create is about to unmount; return focus to the chooser's + if the import
    // fails and the chooser stays open.
    const chooserTrigger = document.querySelector<HTMLButtonElement>(
      "dialog.collection-import-sheet .binder-picker-new",
    );
    void runImport({ kind: "new", name: input.displayName }, chooserTrigger);
  };

  // Choosing a binder tile is the whole confirmation: it starts the import.
  const chooseExistingDestination = (collectionId: string) => {
    if (busyRef.current) return;
    // An abandoned new-binder choice must never decorate an existing binder.
    pendingPresentation.current = null;
    setDestinationChoice("existing");
    setExistingId(collectionId);
    void runImport({ kind: "existing", collectionId });
  };

  const focusInput = () => {
    window.requestAnimationFrame(() => {
      if (activeRef.current) inputRef.current?.focus();
    });
  };

  const sourceLabelFor = (kind: SourceKind): string => {
    if (kind === "file") return fileName;
    if (kind === "paste") return inputMode === "csv" ? "Pasted CSV" : "Pasted text";
    if (kind === "edited") return inputMode === "csv" ? "Edited CSV" : "Edited text";
    if (kind === "typed") return inputMode === "csv" ? "Typed CSV" : "Typed text";
    return "";
  };

  const prepareStagedCsv = (): string | null => {
    if (!rawInput.trim()) {
      setNotice({ kind: "error", text: "Add text or CSV first." });
      return null;
    }
    if (inputByteLength(rawInput) > MAX_IMPORT_BYTES) {
      setNotice({ kind: "error", text: "Choose input no larger than 25 MiB." });
      return null;
    }
    if (rawInput.includes("\u0000")) {
      setNotice({ kind: "error", text: "Input cannot contain NUL characters." });
      return null;
    }
    // CSV is sent exactly as entered. Only plain text is converted, and the
    // service still resolves unknown names and validates every row.
    if (inputMode === "csv") return rawInput;
    try {
      return collectionTextToCsv(rawInput);
    } catch (error) {
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : "The text could not be prepared for import.",
      });
      return null;
    }
  };

  const updateRawInput = (value: string) => {
    const nextKind: SourceKind =
      sourceKind === "file" || sourceKind === "paste" || sourceKind === "edited" ? "edited" : "typed";
    setSourceKind(nextKind);
    setFileName(sourceLabelFor(nextKind));
    setRawInput(value);
    // CSV stays byte-for-byte as entered; text is converted only on Continue.
    setFileText(inputMode === "csv" ? value : "");
    invalidate({ notice: null });
  };

  const changeInputMode = (nextMode: InputMode) => {
    if (nextMode === inputMode) return;
    setInputMode(nextMode);
    setRawInput("");
    setFileText("");
    setFileName("");
    setSourceKind("none");
    setStage("input");
    invalidate({ notice: null });
  };

  // OK checks the staged file before the chooser opens. The same read-only
  // parser the import uses refuses an empty, malformed or unresolved file in
  // this sheet, so no destination is ever offered for something that cannot be
  // applied.
  const continueToDestination = async () => {
    if (busyRef.current) return;
    const csv = prepareStagedCsv();
    if (csv === null) return;
    if (!writeToken || !serviceAvailable) {
      setNotice({ kind: "error", text: "The local service is not ready. Try again when it is available." });
      return;
    }
    busyRef.current = true;
    importOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy("reviewing");
    setNotice(null);
    const requestGeneration = ++generation.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const preview = await requestImportValidation(csv, writeToken, controller.signal);
      if (
        !mounted.current ||
        controller.signal.aborted ||
        requestGeneration !== generation.current ||
        !activeRef.current
      )
        return;
      if (hasBlockingImportRows(preview)) {
        setNotice({
          kind: "error",
          text: importPreviewProblem(preview, inputMode === "csv" ? undefined : collectionTextLineNumbers(rawInput)),
        });
        return;
      }
      setFileText(csv);
      if (!fileName) setFileName(sourceLabelFor(sourceKind === "none" ? "typed" : sourceKind));
      setStage("destination");
      setNotice(null);
    } catch (error) {
      if (
        !mounted.current ||
        requestGeneration !== generation.current ||
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      )
        return;
      setNotice({
        kind: "error",
        text: error instanceof ApiError || error instanceof Error ? error.message : "The file could not be checked.",
      });
    } finally {
      if (requestGeneration === generation.current) {
        if (request.current === controller) request.current = null;
        if (!publicationRef.current) {
          busyRef.current = false;
          if (mounted.current) setBusy("idle");
        }
      }
    }
  };

  const backToInput = () => {
    if (busyRef.current) return;
    setStage("input");
    focusInput();
  };

  const pasteFromClipboard = async () => {
    if (busyRef.current || publicationRef.current) return;
    if (!navigator.clipboard?.readText) {
      setNotice({
        kind: "error",
        text: "Clipboard access is unavailable. Paste with Ctrl+V or choose From file. The current input is kept.",
      });
      return;
    }
    const pasteGeneration = ++generation.current;
    request.current?.abort();
    request.current = null;
    busyRef.current = true;
    setBusy("reading");
    try {
      const text = await navigator.clipboard.readText();
      if (!mounted.current || !activeRef.current || pasteGeneration !== generation.current) return;
      if (!text.trim()) {
        setNotice({ kind: "error", text: "The clipboard is empty. The current input is kept." });
        return;
      }
      if (inputByteLength(text) > MAX_IMPORT_BYTES) {
        setNotice({ kind: "error", text: "Clipboard input is larger than 25 MiB. The current input is kept." });
        return;
      }
      setRawInput(text);
      setSourceKind("paste");
      setFileName(inputMode === "csv" ? "Pasted CSV" : "Pasted text");
      setFileText(inputMode === "csv" ? text : "");
      setStage("input");
      invalidate({
        notice: { kind: "info", text: "Pasted from the clipboard. Continue to choose a destination." },
      });
    } catch {
      if (mounted.current && activeRef.current && pasteGeneration === generation.current) {
        setNotice({
          kind: "error",
          text: "Clipboard access was denied. Paste with Ctrl+V or choose From file. The current input is kept.",
        });
      }
    } finally {
      if (pasteGeneration === generation.current) {
        busyRef.current = false;
        if (mounted.current) setBusy("idle");
      }
    }
  };

  const applyNamedImport = async (
    nextReview: NamedImportPreview,
    csv: string,
    requestGeneration: number,
    progressId: string,
    reviewedName: string | null,
  ) => {
    publicationRef.current = true;
    setBusy("importing");
    let result: ImportApplyResult;
    try {
      const raw = await writeApiJson<unknown>("/api/collection/named/import/apply", {
        method: "POST",
        body: namedImportApplyBody(nextReview, csv, [], true),
        writeToken,
        headers: { "x-mtg-tool-import-id": progressId },
      });
      result = parseNamedImportApplyResult(raw, nextReview);
      const presentation = pendingPresentation.current;
      if (presentation && result.collectionId) {
        pendingPresentation.current = null;
        await saveImportedBinderPresentation(
          result.collectionId,
          presentation.displayName,
          { accentColor: presentation.accentColor, coverImage: presentation.coverImage },
          writeToken,
        );
      }
    } finally {
      // Once dispatched, the server may have committed even when the response
      // is lost or malformed. Refresh all collection views after it settles.
      try {
        skipNextSignalInvalidation.current = true;
        onApplied();
        onCollectionChanged();
      } finally {
        publicationRef.current = false;
        busyRef.current = false;
        if (mounted.current) setBusy("idle");
      }
    }
    if ("error" in result) throw new Error(result.error);
    if (!mounted.current || requestGeneration !== generation.current || !activeRef.current) return;
    const name =
      reviewedName ??
      (nextReview.destination.kind === "existing" ? "the selected collection" : nextReview.destination.name);
    setFileName("");
    setFileText("");
    setRawInput("");
    setSourceKind("none");
    setStage("input");
    setDestinationChoice("none");
    setExistingId("");
    const message = importSuccessMessage(result, name);
    setNotice({ kind: "success", text: message });
    onSucceeded?.(importSuccessNotice(message, result.quantity, nextReview.preview));
  };

  const applyLegacyImport = async (
    nextPreview: ImportPreview,
    csv: string,
    requestGeneration: number,
    progressId: string,
  ) => {
    publicationRef.current = true;
    setBusy("importing");
    let result: ImportApplyResult;
    try {
      const raw = await writeApiJson<unknown>("/api/collection/import/apply", {
        method: "POST",
        body: legacyImportApplyBody(nextPreview, csv, [], true),
        writeToken,
        headers: { "x-mtg-tool-import-id": progressId },
      });
      result = parseLegacyImportApplyResult(raw);
    } finally {
      try {
        skipNextSignalInvalidation.current = true;
        onApplied();
        onCollectionChanged();
      } finally {
        publicationRef.current = false;
        busyRef.current = false;
        if (mounted.current) setBusy("idle");
      }
    }
    if ("error" in result) throw new Error(result.error);
    if (!mounted.current || requestGeneration !== generation.current || !activeRef.current) return;
    setFileName("");
    setFileText("");
    setRawInput("");
    setSourceKind("none");
    setStage("input");
    const message = importSuccessMessage(result, "the Main collection");
    setNotice({ kind: "success", text: message });
    onSucceeded?.(importSuccessNotice(message, result.quantity, nextPreview));
  };

  const runImport = async (chosen?: CollectionImportDestination, returnFocusTo?: HTMLElement | null) => {
    if (busyRef.current || !activeRef.current) return;
    if (stage !== "destination") {
      setNotice({ kind: "error", text: "Add input and choose a destination first." });
      setStage("input");
      return;
    }
    const csv = prepareStagedCsv();
    if (csv === null) return;
    if (!fileName) {
      setNotice({ kind: "error", text: "Add text, CSV or a file first." });
      return;
    }
    if (!writeToken || !serviceAvailable) {
      setNotice({ kind: "error", text: "The local service is not ready. Try again when it is available." });
      return;
    }
    const destination = mode === "named" ? (chosen ?? selectedDestination()) : null;
    if (mode === "named" && !destination) {
      setNotice({ kind: "error", text: "Choose a binder or create one first." });
      return;
    }
    const destinationName =
      destination?.kind === "existing"
        ? (destinations.find((option) => option.collectionId === destination.collectionId)?.displayName ?? null)
        : null;
    if (destination) {
      const problem = destinationProblem(destination, destinations);
      if (problem) {
        setNotice({ kind: "error", text: problem });
        return;
      }
    }
    busyRef.current = true;
    importOpener.current =
      returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setBusy("reviewing");
    setNotice(null);
    const progressId = crypto.randomUUID();
    setImportId(progressId);
    const requestGeneration = ++generation.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    let publicationDispatched = false;
    try {
      const result = await requestImportReview(csv, mode, destination, writeToken, controller.signal, progressId);
      if (
        !mounted.current ||
        controller.signal.aborted ||
        requestGeneration !== generation.current ||
        !activeRef.current
      )
        return;
      if (hasBlockingImportRows(result.preview)) {
        setNotice({
          kind: "error",
          text: importPreviewProblem(
            result.preview,
            inputMode === "csv" ? undefined : collectionTextLineNumbers(rawInput),
          ),
        });
        return;
      }
      if (mode === "named") {
        if (!result.review) throw new Error("The local service did not return a named import review.");
        publicationDispatched = true;
        await applyNamedImport(result.review, csv, requestGeneration, progressId, destinationName);
        return;
      }
      publicationDispatched = true;
      await applyLegacyImport(result.preview, csv, requestGeneration, progressId);
    } catch (error) {
      if (
        !mounted.current ||
        requestGeneration !== generation.current ||
        (!publicationDispatched && (controller.signal.aborted || (error as Error).name === "AbortError"))
      )
        return;
      // A refused write keeps the draft. Only another explicit Import may
      // acquire a fresh review. Never retry automatically.
      setNotice({
        kind: "error",
        text:
          error instanceof ApiError || error instanceof Error ? error.message : "The collection could not be imported.",
      });
    } finally {
      if (requestGeneration === generation.current) {
        if (request.current === controller) request.current = null;
        if (!publicationDispatched && !publicationRef.current) {
          busyRef.current = false;
          if (mounted.current) setBusy("idle");
        }
      }
    }
  };

  const inspectFile = async (file: File | undefined) => {
    if (!file || publicationRef.current) return;
    const nextGeneration = ++generation.current;
    request.current?.abort();
    request.current = null;
    busyRef.current = false;
    setBusy("reading");
    setNotice(null);
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        throw new Error("Choose a file no larger than 25 MiB.");
      }
      const text = await file.text();
      if (!mounted.current || nextGeneration !== generation.current || !activeRef.current) return;
      if (!text.trim()) {
        // A failed or empty load must not discard the draft already staged.
        setNotice({ kind: "error", text: "The selected file is empty. The current input is kept." });
        return;
      }
      // The file itself decides its format, not the selected Text/CSV button.
      const fileMode: InputMode =
        file.name.toLocaleLowerCase("en-US").endsWith(".csv") || file.type === "text/csv" || looksLikeCsvHeader(text)
          ? "csv"
          : "text";
      setInputMode(fileMode);
      setRawInput(text);
      setSourceKind("file");
      setFileName(file.name);
      // CSV is already the request payload. Text stays editable and is
      // converted only when the user continues.
      setFileText(fileMode === "csv" ? text : "");
      setStage("input");
    } catch (error) {
      if (!mounted.current || nextGeneration !== generation.current) return;
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : "The selected file could not be read.",
      });
    } finally {
      if (nextGeneration === generation.current && mounted.current) setBusy("idle");
    }
  };

  // A dropped file is the same file-only read as "From file": it replaces the
  // staged draft and leaves Review import as the explicit next step.
  useEffect(() => {
    if (!droppedFile) return;
    setStage("input");
    setDestinationChoice("none");
    setExistingId("");
    setHelpOpen(false);
    void inspectFile(droppedFile.file);
  }, [droppedFile]);

  // A refused drop on the open sheet is reported in place, never on the page
  // behind the modal dialog.
  useEffect(() => {
    if (!dropFailure) return;
    setNotice({ kind: "error", text: dropFailure.message });
  }, [dropFailure]);

  // The sheet unmounts while this panel stays mounted. A refused-drop notice
  // belongs to that open session and must not greet the next one; clearing only
  // on close also preserves a size/read error set by the drop that opened it.
  useEffect(() => {
    onDropFailureHandled?.();
    if (!open) setNotice(null);
  }, [open, onDropFailureHandled]);

  const busyNow = busy !== "idle";
  const cancelReview = () => {
    if (busy !== "reviewing" || publicationRef.current) return;
    invalidate({ notice: { kind: "info", text: "Import cancelled. The file is still staged." } });
  };
  const sourceLabel = fileName || sourceLabelFor(sourceKind);
  const sourceBytes = stage === "destination" ? inputByteLength(rawInput) : 0;
  const destination = mode === "named" ? selectedDestination() : null;
  const destinationError = destination ? destinationProblem(destination, destinations) : null;
  const destinationReady = mode === "legacy" || (Boolean(destination) && !destinationError);
  // OK stays pressable with an empty draft so its refusal can state the reason
  // in the sheet; the check runs on submit rather than silently disabling it.
  const canContinue = stage === "input" && !busyNow;
  const canImport = canStartCollectionImport({
    stage,
    active,
    serviceAvailable,
    writeToken,
    fileText,
    sourceLabel,
    destinationReady,
    busy: busyNow,
  });
  const importLabel = busy === "reviewing" ? "Checking…" : busy === "importing" ? "Importing…" : "Import";

  // Escape, a backdrop click or Cancel ends the whole flow: nothing staged,
  // chosen or created under this sheet is resumed by the next Import.
  const discardDraft = () => {
    invalidate({ notice: null });
    setInputMode(DEFAULT_INPUT_MODE);
    setRawInput("");
    setFileText("");
    setFileName("");
    setSourceKind("none");
    setStage("input");
    setDestinationChoice("none");
    setExistingId("");
    pendingPresentation.current = null;
    setNewBinderOpen(false);
    setHelpOpen(false);
    setImportId(null);
  };
  const cancelAndClose = () => {
    if (busyRef.current || publicationRef.current) return;
    discardDraft();
    onClose();
  };
  const textHelp =
    inputMode === "csv"
      ? "CSV: paste or open a collection CSV with its header row. It is sent exactly as written."
      : "Text: one card per line, for example 4 Tarmogoyf or 1 Sol Ring (CMM) 400 *F*. Missing values use defaults.";

  return (
    <section className="collection-import-panel">
      {open && (
        <SheetDialog
          title={
            stage === "input"
              ? mode === "legacy"
                ? "Import into the Main collection"
                : "Import"
              : mode === "named"
                ? "Choose a binder"
                : "Confirm the Main collection"
          }
          onClose={cancelAndClose}
          busy={busyNow}
          className="collection-import-sheet"
        >
          <form
            className="collection-import-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (stage === "input") void continueToDestination();
              else void runImport();
            }}
            onKeyDown={(event) => {
              // Help is the sheet's own disclosure: Escape closes only it.
              if (!helpOpen || event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              setHelpOpen(false);
            }}
          >
            {notice && (
              <div
                className={`collection-notice collection-notice--${notice.kind}`}
                role={notice.kind === "error" ? "alert" : "status"}
              >
                <span className="collection-notice-text">{notice.text}</span>
                <button
                  type="button"
                  className="collection-notice-dismiss"
                  aria-label="Dismiss import message"
                  onClick={() => setNotice(null)}
                >
                  <Icon name="close" />
                </button>
              </div>
            )}

            {stage === "input" ? (
              <div className="collection-import-stage">
                <fieldset className="collection-import-mode" role="group" aria-label="Input format" disabled={busyNow}>
                  <label>
                    <input
                      type="radio"
                      name={inputModeGroupId}
                      checked={inputMode === "text"}
                      onChange={() => changeInputMode("text")}
                    />
                    <span>Text</span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={inputModeGroupId}
                      checked={inputMode === "csv"}
                      onChange={() => changeInputMode("csv")}
                    />
                    <span>CSV file</span>
                  </label>
                </fieldset>

                <div className="collection-import-input-block">
                  <textarea
                    id={inputFieldId}
                    ref={inputRef}
                    aria-label={inputMode === "csv" ? "Import CSV" : "Import text"}
                    value={rawInput}
                    disabled={busyNow}
                    spellCheck={false}
                    placeholder={
                      inputMode === "csv"
                        ? "Paste a CSV, including its header row."
                        : "One card name per line, for example: 2 Sol Ring"
                    }
                    onChange={(event) => updateRawInput(event.target.value)}
                  />
                  <div className="collection-import-source-actions">
                    {sourceLabel && <span className="collection-import-source-summary">Source: {sourceLabel}</span>}
                    <label className="collection-import-link collection-import-file-control">
                      From file
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".txt,.csv,text/plain,text/csv"
                        disabled={busyNow}
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          event.target.value = "";
                          void inspectFile(file);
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

                {helpOpen && (
                  <p className="collection-import-note" id={helpId}>
                    {textHelp}
                  </p>
                )}

                <div className="collection-import-stage-actions">
                  <button
                    type="button"
                    className="collection-import-link"
                    aria-expanded={helpOpen}
                    aria-controls={helpId}
                    onClick={() => setHelpOpen((value) => !value)}
                  >
                    Help
                  </button>
                  <span className="collection-import-stage-spacer" />
                  <button
                    type="button"
                    className="secondary-button collection-import-compact-button"
                    onClick={cancelAndClose}
                    disabled={busyNow}
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={!canContinue}>
                    {busy === "reading" ? "Reading…" : "Review import"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="collection-import-stage">
                <p className="collection-import-source-summary">
                  Source: {sourceLabel || "unknown"} · {formatFileSize(sourceBytes)}
                  {inputMode === "text" ? " · converted from text" : ""}
                </p>
                {mode === "named" ? (
                  <div className="collection-import-destination">
                    <BinderPicker
                      binders={destinations.map((option) => ({
                        id: option.collectionId,
                        displayName: option.displayName,
                        accentColor: option.accentColor,
                        totalQuantity: option.totalQuantity,
                      }))}
                      selected={existingId}
                      disabled={busyNow}
                      onSelect={chooseExistingDestination}
                      onNew={openNewDestination}
                      newExpanded={newBinderOpen}
                    />
                  </div>
                ) : (
                  <div className="collection-import-destination collection-import-destination--legacy">
                    <div className="collection-import-legacy-card">
                      <strong>Main collection</strong>
                    </div>
                  </div>
                )}

                <div className="collection-import-stage-actions collection-import-actions-buttons">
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
                    onClick={cancelAndClose}
                    disabled={busyNow}
                  >
                    Cancel
                  </button>
                  {mode === "legacy" && (
                    <button
                      type="submit"
                      ref={submitRef}
                      disabled={!canImport}
                      aria-busy={busy === "reviewing" || busy === "importing"}
                    >
                      {importLabel}
                    </button>
                  )}
                </div>
              </div>
            )}
          </form>
        </SheetDialog>
      )}
      {open && newBinderOpen && (
        // The same create-binder dialog as Collections +, stacked over the chooser.
        <BinderDialog
          writeToken={writeToken}
          initialName={pendingPresentation.current?.displayName}
          onCancel={() => setNewBinderOpen(false)}
          onSaved={() => {}}
          onCreate={createBinderAndImport}
        />
      )}
      {(busy === "reviewing" || busy === "importing") && (
        <ImportProgressDialog
          stage={busy}
          importId={mode === "named" ? importId : null}
          onCancel={cancelReview}
          returnFocus={() => importOpener.current}
        />
      )}
    </section>
  );
}
