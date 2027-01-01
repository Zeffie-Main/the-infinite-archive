import {
  type BuildabilityOptions,
  type DeckDocument,
  namedCollectionOverviewSchema,
  type RegisteredDeckRegistrationPlan,
  registeredDeckRegistrationPlanSchema,
  registeredDeckRegistrationResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import { finishLabel, languageName } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { BuildReview, BuildReviewScreen, type ReviewArt, type ReviewGroup } from "./build-review.js";
import type { CollectionSettings } from "./collection-mode.js";
import type { PhysicalStatus } from "./physical.js";
import {
  DeleteRegisteredCardsSheet,
  DisassembleOptionsSheet,
  EditRegistrationSheet,
  MoveCardsToBinderSheet,
  NewDeckFromRegisteredCardsSheet,
  type RegistrationDeck,
  useCopyRegistration,
} from "./registration-sheets.js";

type View = "build" | "edit" | "disassemble" | "move" | "new-deck" | "delete-cards";

function message(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/** The copy-owned model's status, including loading, error and zero-owned registered decks. */
export function copyRegistrationStatus(registration: {
  loaded: boolean;
  error?: string;
  copyCount?: number;
}): PhysicalStatus {
  const ready = registration.loaded && !registration.error;
  return {
    supported: ready,
    registered: Boolean(ready && registration.copyCount !== undefined),
    model: "copies",
  };
}

function recoveryFor(error: unknown): "reload" | "close" | "binders" | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code === "stale-deck") return "reload";
  if (error.code === "registered-deck-schema-unsupported") return "close";
  return error.code === "collection-unavailable" ? "binders" : undefined;
}

export function registrationOptions(binderIds: string[]): BuildabilityOptions {
  return {
    collectionIds: [...binderIds].sort(),
    boards: ["commander", "companion", "mainboard"],
    includeBasicLands: true,
    useSpecifiedVersions: false,
    lookInOtherDecks: false,
    allowProxies: false,
    languages: null,
  };
}

/** Apply must carry the review the preview showed, never the binding of the apply request itself. */
export function registrationApplyPayload(plan: RegisteredDeckRegistrationPlan, options: BuildabilityOptions) {
  return {
    mode: plan.mode,
    versionId: plan.versionId,
    options,
    fingerprint: plan.fingerprint,
    ...(plan.catalogReview ? { expectedCatalogReview: plan.catalogReview } : {}),
  };
}

export function registrationReviewGroups(
  plan: RegisteredDeckRegistrationPlan,
  entryArt?: ReadonlyMap<string, ReviewArt>,
): ReviewGroup[] {
  const missing: ReviewGroup[] = plan.missing.length
    ? [
        {
          key: "missing",
          title: "Missing",
          kind: "missing",
          note: "These cards are not confirmed in your collection. They stay on the deck list and are not added.",
          lines: plan.missing.map((row) => ({
            key: row.entryId,
            name: row.name,
            detail: "Not confirmed in your collection",
            quantity: row.quantity,
            art: entryArt?.get(row.entryId),
          })),
        },
      ]
    : [];
  return [
    ...missing,
    ...plan.sources.map((source) => ({
      key: source.collectionId,
      title: source.displayName,
      badge: source.kind === "binder" ? "Binder" : "Deck",
      kind: "source" as const,
      ...(source.kind === "registered-deck"
        ? { note: "These copies will be taken from this deck. It stays registered with any copies left." }
        : {}),
      lines: source.lines.map((line) => ({
        key: `${line.entryId}:${line.lotId}`,
        name: line.name,
        detail: `${line.setCode ? `${line.setCode.toUpperCase()} #${line.collectorNumber ?? "?"}` : "Printing unknown"} · ${
          line.finish ? finishLabel(line.finish) : "Finish unknown"
        }${line.language ? ` · ${languageName(line.language)}` : ""}`,
        quantity: line.quantity,
        art: entryArt?.get(line.entryId),
      })),
    })),
  ];
}

const registrationBoards = [
  { value: "commander", label: "Commander" },
  { value: "mainboard", label: "Mainboard" },
  { value: "companion", label: "Companion" },
  { value: "sideboard", label: "Sideboard" },
] as const;
const registrationLanguages = ["en", "ja", "de", "fr", "it", "es", "pt", "ko", "ru", "zhs", "zht"] as const;

/** A pinned summary of the matching options, edited in place; every change re-derives the review. */
function RegistrationOptions({
  options,
  settings,
  onSettings,
  onChange,
  disabled,
}: {
  options: BuildabilityOptions;
  settings: CollectionSettings;
  onSettings: (settings: CollectionSettings) => void;
  onChange: (options: BuildabilityOptions) => void;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  // The pinned box publishes its height so a focused group heading scrolls clear of it.
  useLayoutEffect(() => {
    const node = box.current;
    const screen = node?.closest<HTMLElement>(".build-review-screen");
    if (!node || !screen) return;
    const sync = () => screen.style.setProperty("--deck-panel-height", `${node.offsetHeight}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (editing) box.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [editing]);
  const summary = (label: string, checked: boolean) => (
    <li key={label} className={checked ? undefined : "registration-summary-off"}>
      <span aria-hidden="true">
        <Icon name={checked ? "check" : "blocked"} className="ui-icon--label" />
      </span>{" "}
      {label}
      <span className="deck-visually-hidden">{checked ? ": on" : ": off"}</span>
    </li>
  );
  const toggle = (label: string, checked: boolean, action?: (checked: boolean) => void) => (
    <label className="deck-collection-row">
      <span>{label}</span>
      <span className="deck-text-export-switch">
        <input
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={disabled || !action}
          onChange={(event) => action?.(event.target.checked)}
        />
        <span className="deck-text-export-switch-track" aria-hidden="true" />
      </span>
    </label>
  );
  const boards = (value: (typeof registrationBoards)[number]["value"], checked: boolean) => {
    const next = checked ? [...options.boards, value] : options.boards.filter((board) => board !== value);
    onChange({ ...options, boards: [...new Set(next)].sort() });
  };
  const languages = options.languages ?? [];
  const languageSummary = options.languages === null ? "All languages" : options.languages.map(languageName).join(", ");
  const language = (code: string, checked: boolean) => {
    const next = checked ? [...languages, code] : languages.filter((item) => item !== code);
    onChange({ ...options, languages: next.length ? [...new Set(next)].sort() : null });
  };
  return (
    <div ref={box} className="deck-top-panels registration-options">
      <section
        className="deck-collection-panel"
        aria-label="Registration options"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !editing) return;
          // Escape closes the editor first; the next one leaves the review.
          event.stopPropagation();
          setEditing(false);
          editButton.current?.focus({ preventScroll: true });
        }}
      >
        <div className="registration-groups">
          <div>
            <h3>Cards considered from the deck</h3>
            {editing ? (
              <div className="deck-collection-options">
                {registrationBoards.map((board) =>
                  toggle(board.label, options.boards.includes(board.value), (checked) => boards(board.value, checked)),
                )}
                {toggle("Basic lands", settings.includeBasicLands, (checked) =>
                  onSettings({ ...settings, includeBasicLands: checked }),
                )}
              </div>
            ) : (
              <ul className="registration-summary">
                {registrationBoards.map((board) => summary(board.label, options.boards.includes(board.value)))}
                {summary("Basic lands", settings.includeBasicLands)}
              </ul>
            )}
          </div>
          <div>
            <h3>Collection match rules</h3>
            {editing ? (
              <>
                <div className="deck-collection-options">
                  {toggle("Use specified versions", settings.useSpecifiedVersions, (checked) =>
                    onSettings({ ...settings, useSpecifiedVersions: checked }),
                  )}
                  {toggle("Look in other decks", settings.lookInOtherDecks, (checked) =>
                    onSettings({ ...settings, lookInOtherDecks: checked }),
                  )}
                  {toggle("Allow proxies", settings.allowProxies, (checked) =>
                    onSettings({ ...settings, allowProxies: checked }),
                  )}
                </div>
                <details className="registration-languages">
                  <summary>Languages: {languageSummary}</summary>
                  <div className="registration-language-grid" role="group" aria-label="Languages considered">
                    {registrationLanguages.map((code) => (
                      <label key={code}>
                        <input
                          type="checkbox"
                          checked={languages.includes(code)}
                          disabled={disabled}
                          onChange={(event) => language(code, event.target.checked)}
                        />
                        <span>{languageName(code)}</span>
                      </label>
                    ))}
                  </div>
                </details>
              </>
            ) : (
              <ul className="registration-summary">
                {summary("Use specified versions", settings.useSpecifiedVersions)}
                {summary("Look in other decks", settings.lookInOtherDecks)}
                {summary("Allow proxies", settings.allowProxies)}
                <li>Languages: {languageSummary}</li>
              </ul>
            )}
          </div>
        </div>
        <button
          ref={editButton}
          type="button"
          className="secondary-button registration-edit"
          aria-label="Edit options"
          title="Edit options"
          aria-expanded={editing}
          onClick={() => setEditing(!editing)}
        >
          <Icon name="sliders" className="sliders-icon" />
        </button>
      </section>
    </div>
  );
}

/** Build/Update review over the deck's registered copies. Missing cards create nothing. */
export function RegisteredDeckBuildReview({
  mode,
  deck,
  writeToken,
  entryArt,
  settings,
  onSettings,
  onDone,
  onReload,
  onClose,
}: {
  mode: "build" | "update";
  deck: RegistrationDeck;
  writeToken: string;
  entryArt?: ReadonlyMap<string, ReviewArt>;
  /** The Collection box's match rules; both surfaces change the same state. */
  settings: CollectionSettings;
  onSettings: (settings: CollectionSettings) => void;
  onDone: (mode: "build" | "update") => void;
  onReload: () => void;
  onClose: () => void;
}) {
  const [baseOptions, setBaseOptions] = useState<BuildabilityOptions>();
  // Boards and languages are review-only; the four match rules always come from the shared box state.
  const options = useMemo(
    () =>
      baseOptions && {
        ...baseOptions,
        includeBasicLands: settings.includeBasicLands,
        useSpecifiedVersions: settings.useSpecifiedVersions,
        lookInOtherDecks: settings.lookInOtherDecks,
        allowProxies: settings.allowProxies,
      },
    [baseOptions, settings],
  );
  const [setupError, setSetupError] = useState("");
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [plan, setPlan] = useState<RegisteredDeckRegistrationPlan>();
  const [reviewOptions, setReviewOptions] = useState<BuildabilityOptions>();
  const [previewError, setPreviewError] = useState("");
  const [recovery, setRecovery] = useState<"reload" | "close" | "binders">();
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setSetupError("");
    void (async () => {
      const overview = parseWire(
        namedCollectionOverviewSchema,
        await readApiJson("/api/collection/named/collections", { signal: controller.signal }),
      );
      if (controller.signal.aborted) return;
      if (overview.state !== "available") throw new Error("Binders are unavailable for this store.");
      const binderIds = overview.collections.map((binder) => binder.collectionId);
      // A re-read keeps the user's other choices and drops only binders that no longer exist.
      setBaseOptions((previous) =>
        previous
          ? { ...previous, collectionIds: previous.collectionIds.filter((id) => binderIds.includes(id)) }
          : registrationOptions(binderIds),
      );
    })().catch((error: unknown) => {
      if (!controller.signal.aborted)
        setSetupError(error instanceof Error ? error.message : "Your binders could not be read. Try again.");
    });
    return () => controller.abort();
  }, [setupAttempt, writeToken]);
  useEffect(() => {
    if (!options) return;
    const controller = new AbortController();
    setPlan(undefined);
    setReviewOptions(undefined);
    setPreviewError("");
    setRecovery(undefined);
    void (async () => {
      const next = parseWire(
        registeredDeckRegistrationPlanSchema,
        await writeApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/registered/preview`, {
          method: "POST",
          writeToken,
          body: { mode, versionId: deck.versionId, options },
          signal: controller.signal,
        }),
      );
      if (controller.signal.aborted) return;
      if (next.deckId !== deck.deckId || next.versionId !== deck.versionId || next.mode !== mode)
        throw new Error("The review belongs to another deck or version. Close this and try again.");
      setPlan(next);
      setReviewOptions(options);
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setPreviewError(message(error));
      setRecovery(recoveryFor(error));
    });
    return () => controller.abort();
  }, [options, previewAttempt, deck.deckId, deck.versionId, mode, writeToken]);
  const groups = useMemo(() => (plan ? registrationReviewGroups(plan, entryArt) : []), [plan, entryArt]);
  const clearReview = () => {
    setPlan(undefined);
    setReviewOptions(undefined);
    setPreviewError("");
    setRecovery(undefined);
    setFailure("");
  };
  const changeOptions = (next: BuildabilityOptions) => {
    setBaseOptions(next);
    clearReview();
  };
  const changeSettings = (next: CollectionSettings) => {
    onSettings(next);
    clearReview();
  };
  const retryPreview = () => {
    if (recovery === "reload") return onReload();
    if (recovery === "close") return onClose();
    if (recovery === "binders") return setSetupAttempt((value) => value + 1);
    setPreviewAttempt((value) => value + 1);
  };
  const submit = async () => {
    if (!plan || !reviewOptions || busy) return;
    setBusy(true);
    setFailure("");
    try {
      const result = parseWire(
        registeredDeckRegistrationResponseSchema,
        await writeApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/registered/apply`, {
          method: "POST",
          writeToken,
          body: registrationApplyPayload(plan, reviewOptions),
        }),
      );
      if (result.mode !== mode || result.registration.deckId !== deck.deckId)
        throw new Error("The registration could not be confirmed. Reload the deck before trying again.");
      notifyCollectionPublicationChanged();
      onDone(mode);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 409 || error.code === "registered-deck-schema-unsupported")) {
        setPlan(undefined);
        setReviewOptions(undefined);
        setPreviewError(message(error));
        setRecovery(recoveryFor(error));
      } else setFailure(message(error));
      setBusy(false);
    }
  };
  const planned = plan?.plannedQuantity ?? 0;
  const owned = plan?.ownedQuantity ?? 0;
  const fromDecks = plan?.sources
    .filter((source) => source.kind === "registered-deck")
    .reduce((total, source) => total + source.lines.reduce((sum, line) => sum + line.quantity, 0), 0);
  const fromBinders = planned - (fromDecks ?? 0);
  const executionMessage =
    planned === 0
      ? "No copies will be taken from a binder."
      : fromDecks
        ? fromBinders > 0
          ? `${planned} ${planned === 1 ? "copy" : "copies"} will be taken: ${fromBinders} from your binders and ${fromDecks} from other decks.`
          : `${fromDecks} ${fromDecks === 1 ? "copy" : "copies"} will be taken from other decks.`
        : `${planned} ${planned === 1 ? "copy" : "copies"} will be taken from your binders.`;
  const error = setupError || previewError;
  return (
    <BuildReviewScreen title={mode === "build" ? "Register deck" : "Update"} onClose={onClose} busy={busy}>
      {error ? (
        <p className="sheet-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="sheet-text-button"
            onClick={() => {
              if (setupError) setSetupAttempt((value) => value + 1);
              else retryPreview();
            }}
          >
            {recovery === "reload" ? "Reload deck" : recovery === "close" ? "Close" : "Retry"}
          </button>
        </p>
      ) : null}
      {/* Options stay editable beside a preview error so the user can change what caused it. */}
      {options ? (
        <RegistrationOptions
          options={options}
          settings={settings}
          onSettings={changeSettings}
          onChange={changeOptions}
          disabled={busy}
        />
      ) : (
        !setupError && (
          <p className="sheet-body" role="status">
            Reading your binders…
          </p>
        )
      )}
      {!error && options && !plan && (
        <p className="sheet-body" role="status">
          Matching your collection…
        </p>
      )}
      {plan && (
        <>
          <p className="sheet-body">
            {mode === "update" && owned > 0
              ? `This deck already owns ${owned} ${owned === 1 ? "copy" : "copies"}; Update keeps them. `
              : ""}
            {executionMessage}{" "}
            {(planned > 0 || owned > 0) && "The deck list will show the exact printings and foils of these copies. "}
            {plan.missing.length > 0 && "Missing cards stay on the deck list and are never added to your collection."}
          </p>
          <BuildReview groups={groups} />
        </>
      )}
      <div className="build-review-more">
        {failure && (
          <p className="sheet-error" role="alert">
            {failure}
          </p>
        )}
      </div>
      <div className="build-review-actions">
        <button
          type="button"
          className="build-review-build"
          disabled={busy || !plan || !reviewOptions}
          onClick={() => void submit()}
        >
          {busy ? (mode === "build" ? "Registering…" : "Updating…") : mode === "build" ? "Register deck" : "Update"}
        </button>
      </div>
    </BuildReviewScreen>
  );
}

/**
 * The new-store registration surface. It is only rendered when the store has
 * the `registered_decks` facet; an old ledger store keeps the physical dialog.
 */
export function CopyRegistration({
  document,
  writeToken,
  registrationRequest,
  entryArt,
  settings,
  onSettings,
  onReviewOpen,
  onStatus,
  onApplied,
}: {
  document: DeckDocument;
  writeToken: string;
  registrationRequest?: number;
  entryArt?: ReadonlyMap<string, ReviewArt>;
  settings: CollectionSettings;
  onSettings: (settings: CollectionSettings) => void;
  onReviewOpen?: (open: boolean) => void;
  onStatus?: (status: PhysicalStatus) => void;
  onApplied: (newDeckId?: string, built?: boolean) => void;
}) {
  const deck = useMemo<RegistrationDeck>(
    () => ({ deckId: document.deckId, versionId: document.version.versionId, title: document.version.title }),
    [document.deckId, document.version.versionId, document.version.title],
  );
  const registration = useCopyRegistration(deck);
  const [view, setView] = useState<View | null>(null);
  const reviewOpenRef = useRef(onReviewOpen);
  reviewOpenRef.current = onReviewOpen;
  const reviewOpen = view === "build";
  useEffect(() => {
    reviewOpenRef.current?.(reviewOpen);
    return () => reviewOpenRef.current?.(false);
  }, [reviewOpen]);
  const lastRequest = useRef(registrationRequest ?? 0);
  useEffect(() => {
    if (
      !registrationRequest ||
      registrationRequest === lastRequest.current ||
      !registration.loaded ||
      registration.error
    )
      return;
    lastRequest.current = registrationRequest;
    setView(registration.copyCount === undefined ? "build" : "edit");
  }, [registrationRequest, registration.loaded, registration.copyCount, registration.error]);
  useEffect(() => {
    onStatus?.(copyRegistrationStatus(registration));
  }, [registration.loaded, registration.error, registration.copyCount, onStatus]);
  const close = () => setView(null);
  const finished = (newDeckId: string | undefined, built: boolean) => {
    registration.retry();
    setView(null);
    onApplied(newDeckId, built);
  };
  if (!registration.loaded) return null;
  return (
    <div className="deck-buildability-control">
      {registration.error && (
        <p className="sheet-error" role="alert">
          {registration.error}{" "}
          <button type="button" className="sheet-text-button" onClick={registration.retry}>
            Retry
          </button>
        </p>
      )}
      {view === "build" && (
        <RegisteredDeckBuildReview
          mode={registration.copyCount === undefined ? "build" : "update"}
          deck={deck}
          writeToken={writeToken}
          entryArt={entryArt}
          settings={settings}
          onSettings={onSettings}
          onDone={(mode) => finished(undefined, mode === "build")}
          onReload={() => finished(undefined, false)}
          onClose={close}
        />
      )}
      {view === "edit" && (
        <EditRegistrationSheet
          onUpdate={() => setView("build")}
          onDisassemble={() => setView("disassemble")}
          onClose={close}
        />
      )}
      {view === "disassemble" && (
        <DisassembleOptionsSheet
          copies={registration.copyCount}
          model="copies"
          deckTitle={deck.title}
          deleteCardsAvailable
          onMove={() => setView("move")}
          onNewDeck={() => setView("new-deck")}
          onDeleteCards={() => setView("delete-cards")}
          onClose={close}
        />
      )}
      {view === "move" && (
        <MoveCardsToBinderSheet
          deck={deck}
          writeToken={writeToken}
          onDone={() => finished(undefined, false)}
          onClose={close}
        />
      )}
      {view === "new-deck" && (
        <NewDeckFromRegisteredCardsSheet
          deck={deck}
          writeToken={writeToken}
          onDone={(newDeckId) => finished(newDeckId, false)}
          onClose={close}
        />
      )}
      {view === "delete-cards" && (
        <DeleteRegisteredCardsSheet
          deck={deck}
          writeToken={writeToken}
          onDone={() => finished(undefined, false)}
          onClose={close}
        />
      )}
    </div>
  );
}
