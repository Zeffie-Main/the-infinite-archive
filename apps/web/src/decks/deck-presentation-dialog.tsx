import {
  type CatalogReviewBinding,
  DECK_TITLE_MAX_LENGTH,
  type DeckDocument,
  type DeckPresentationResponse,
  type DeckSummary,
  deckDocumentResponseSchema,
  deckPresentationResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ApiError,
  parseWire,
  readApiJson,
  requestWriteToken,
  SERVICE_DOWN_MESSAGE,
  writeApiJson,
} from "../api/client.js";
import { localImageSource } from "../image-source.js";
import "../collection/binder-dialog.css";
import { cardCropClass } from "../shared/card-crop.js";
import { Icon } from "../shared/icons.js";
import { SheetDialog } from "../shared/sheet.js";
import {
  type ArtOption,
  type ArtRef,
  deckArtKey,
  deckArtNoMatchMessage,
  fetchDeckArtOptions,
  fetchDeckEntryTypeLines,
  filterDeckArtOptions,
  isDeckArtOptionSelected,
  resolvePresentationSelection,
} from "./deck-artwork.js";
import { DECK_FORMATS } from "./deck-create-dialog.js";
import { CommanderColors } from "./deck-tile.js";
import "./deck-presentation.css";

const formatLabel = (value: string) => DECK_FORMATS.find((option) => option.value === value)?.label ?? value;

/** Edits one library deck's name and its artwork from the exact printings already in the deck. */
export function DeckPresentationDialog({
  deck,
  writeToken,
  onClose,
  onSaved,
  onStale,
}: {
  deck: DeckSummary;
  writeToken: string;
  onClose: () => void;
  onSaved: (deck: DeckSummary, saved: DeckPresentationResponse) => void;
  /** Called after a 409 so the library can show the newer head. */
  onStale: () => Promise<void>;
}) {
  // Bind writes to the version this library tab displayed. The detail fetch
  // below may see a newer head when another tab has already advanced it.
  const [expectedVersionId, setExpectedVersionId] = useState(deck.versionId);
  const [presentationStale, setPresentationStale] = useState(false);
  const [presentationTitle, setPresentationTitle] = useState(deck.title);
  const [format, setFormat] = useState<string>(DECK_FORMATS[0].value);
  const [formatConfirm, setFormatConfirm] = useState<{ from: string; to: string } | null>(null);
  const [presentationDocument, setPresentationDocument] = useState<DeckDocument | null>(null);
  const [presentationReview, setPresentationReview] = useState<CatalogReviewBinding>();
  const [presentationOptions, setPresentationOptions] = useState<ArtOption[]>([]);
  const [presentationTypeLines, setPresentationTypeLines] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [presentationArt, setPresentationArt] = useState<ArtOption | null>(null);
  const [artworkQuery, setArtworkQuery] = useState("");
  const [showVersions, setShowVersions] = useState(false);
  const [presentationBusy, setPresentationBusy] = useState(true);
  const [presentationSaving, setPresentationSaving] = useState(false);
  const [presentationError, setPresentationError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [nameError, setNameError] = useState("");
  const presentationSavePending = useRef(false);
  const initialArtwork = useRef(deck.artwork);
  const nameInput = useRef<HTMLInputElement | null>(null);
  const artworkSearch = useRef<HTMLInputElement | null>(null);
  const artworkGrid = useRef<HTMLDivElement | null>(null);
  const formatSelect = useRef<HTMLSelectElement | null>(null);
  const formatConfirmButton = useRef<HTMLButtonElement | null>(null);
  const nameId = useId();
  const nameErrorId = useId();
  const formatId = useId();
  const formatConfirmId = useId();

  // The sheet focuses its first control; the name is the editor's starting point.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => nameInput.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    let current = true;
    setPresentationBusy(true);
    setLoadFailed(false);
    setLoadError("");
    void (async () => {
      try {
        const body = parseWire(
          deckDocumentResponseSchema,
          await readApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}`),
        );
        if (!current) return;
        setPresentationDocument(body.document);
        setFormat(body.document.version.format);
        setPresentationReview(body.catalogReview);
        const { versionId, entries } = body.document.version;
        // Type lines only refine the crop, so the window never waits for them.
        void fetchDeckEntryTypeLines(deck.deckId, versionId, entries).then((typeLines) => {
          if (current) setPresentationTypeLines(typeLines);
        });
        const options = await fetchDeckArtOptions(deck.deckId, versionId);
        if (!current) return;
        setPresentationOptions(options);
        let legacyRef: ArtRef | null = null;
        let stored: string | null = null;
        try {
          stored = window.localStorage.getItem(deckArtKey(deck.deckId));
        } catch {
          /* Legacy cover storage is optional. */
        }
        if (stored) {
          try {
            legacyRef = JSON.parse(stored) as ArtRef;
          } catch {
            /* ignore invalid legacy value */
          }
        }
        setPresentationArt(resolvePresentationSelection(options, initialArtwork.current, legacyRef));
      } catch (error) {
        if (!current) return;
        setLoadFailed(true);
        setLoadError((error as Error).message);
        setPresentationOptions([]);
      } finally {
        if (current) setPresentationBusy(false);
      }
    })();
    return () => {
      current = false;
    };
  }, [deck.deckId, reloadKey]);

  const closePresentation = useCallback(() => {
    if (!presentationSavePending.current) onClose();
  }, [onClose]);

  const cancelFormatChange = () => {
    setFormatConfirm(null);
    window.requestAnimationFrame(() => formatSelect.current?.focus());
  };

  const confirmFormatChange = () => {
    if (!formatConfirm) return;
    const next = formatConfirm.to;
    setFormatConfirm(null);
    void savePresentation(next);
  };

  const savePresentation = async (confirmedFormat?: string) => {
    if (presentationSavePending.current || presentationBusy || presentationSaving || loadFailed) return;
    if (!presentationDocument) return;
    const title = presentationTitle.trim();
    if (!title) {
      setNameError("A deck name cannot be blank.");
      return;
    }
    if (title.length > DECK_TITLE_MAX_LENGTH) {
      setNameError(`Deck names must be ${DECK_TITLE_MAX_LENGTH} characters or fewer.`);
      return;
    }
    presentationSavePending.current = true;
    setPresentationSaving(true);
    const token = writeToken || (await requestWriteToken());
    if (!token) {
      presentationSavePending.current = false;
      setPresentationSaving(false);
      setPresentationError(SERVICE_DOWN_MESSAGE);
      return;
    }
    const currentFormat = presentationDocument.version.format;
    if (confirmedFormat === undefined && format !== currentFormat) {
      presentationSavePending.current = false;
      setPresentationSaving(false);
      setFormatConfirm({ from: currentFormat, to: format });
      return;
    }
    setNameError("");
    setPresentationError("");
    try {
      let activeVersionId = expectedVersionId;
      let review = presentationReview;
      if (confirmedFormat !== undefined && confirmedFormat !== currentFormat) {
        const version = parseWire(
          deckDocumentResponseSchema,
          await writeApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/versions`, {
            method: "POST",
            body: {
              expectedActiveVersionId: activeVersionId,
              ...(presentationReview ? { expectedCatalogReview: presentationReview } : {}),
              document: {
                ...presentationDocument,
                version: { ...presentationDocument.version, format: confirmedFormat },
              },
            },
            writeToken: token,
          }),
        );
        activeVersionId = version.document.version.versionId;
        review = version.catalogReview;
        setExpectedVersionId(activeVersionId);
        setPresentationDocument(version.document);
        setPresentationReview(version.catalogReview);
      }
      const body = parseWire(
        deckPresentationResponseSchema,
        await writeApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/presentation`, {
          method: "PUT",
          body: {
            title,
            expectedActiveVersionId: activeVersionId,
            ...(review ? { expectedCatalogReview: review } : {}),
            artwork: presentationArt
              ? { printingId: presentationArt.printingId, faceIndex: presentationArt.faceIndex }
              : null,
          },
          writeToken: token,
        }),
      );
      // Remove the legacy local-storage value only after a successful API save
      // persisted the artwork.
      try {
        window.localStorage.removeItem(deckArtKey(deck.deckId));
      } catch {
        /* best effort */
      }
      onSaved(deck, body);
    } catch (error) {
      if (error instanceof ApiError && error.code === "deck-format-upgrade-required") {
        setPresentationError("This store needs an upgrade before changing a deck's format.");
      } else {
        setPresentationError((error as Error).message);
        if (error instanceof ApiError && error.status === 409) {
          setPresentationStale(true);
          setPresentationError(
            "The deck or catalog changed since this editor was opened. Close it and reopen it before saving.",
          );
          await onStale();
        }
      }
    } finally {
      presentationSavePending.current = false;
      setPresentationSaving(false);
    }
  };

  // The confirmation takes keyboard focus; Escape cancels it without writing.
  useEffect(() => {
    if (!formatConfirm) return;
    const frame = window.requestAnimationFrame(() => formatConfirmButton.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [formatConfirm]);

  // Versions off shows one art choice per card name; on shows every exact in-deck
  // printing face, so a card printed twice in the deck can use either printing.
  const cardGroups = useMemo(() => {
    const groups = new Map<string, ArtOption[]>();
    for (const option of presentationOptions) {
      const key = option.canonicalName.toLocaleLowerCase("en-US");
      const group = groups.get(key);
      if (group) group.push(option);
      else groups.set(key, [option]);
    }
    return [...groups.values()];
  }, [presentationOptions]);
  const visibleOptions = useMemo(
    () => (showVersions ? presentationOptions : cardGroups.flatMap((group) => group[0] ?? [])),
    [cardGroups, presentationOptions, showVersions],
  );
  const filteredOptions = useMemo(
    () => filterDeckArtOptions(visibleOptions, artworkQuery),
    [artworkQuery, visibleOptions],
  );
  const previewTitle = presentationTitle.trim() || deck.title;
  const previewArtIsSaved =
    Boolean(presentationArt) &&
    Boolean(initialArtwork.current) &&
    presentationArt?.printingId === initialArtwork.current?.printingId &&
    presentationArt?.faceIndex === initialArtwork.current?.faceIndex;
  const previewCrop = presentationArt
    ? previewArtIsSaved
      ? cardCropClass(deck.artworkTypeLine)
      : cardCropClass(presentationTypeLines.get(presentationArt.printingId) ?? null, presentationArt.faceIndex)
    : "";
  const removePresentationArt = () => {
    setPresentationArt(null);
    // The clicked Remove control disables itself; the next art choice (or the
    // search field when the grid is empty) is the next logical focus target.
    window.requestAnimationFrame(() => {
      (artworkGrid.current?.querySelector<HTMLButtonElement>("button") ?? artworkSearch.current)?.focus();
    });
  };

  return (
    <SheetDialog title="Edit deck" onClose={closePresentation} busy={presentationSaving} className="deck-image-sheet">
      <div className="binder-image-preview-tile deck-image-preview">
        {presentationArt ? (
          <>
            <img
              className={previewCrop ? `binder-image-preview-art ${previewCrop}` : "binder-image-preview-art"}
              src={localImageSource(presentationArt.printingId, presentationArt.faceIndex, "normal")}
              alt=""
              draggable={false}
            />
            <span className="binder-image-preview-shade" aria-hidden="true" />
          </>
        ) : (
          <span className="binder-image-preview-empty">No image</span>
        )}
        <span className="deck-image-preview-copy">
          <strong className="binder-image-preview-label">{previewTitle}</strong>
          <span>{formatLabel(format)}</span>
        </span>
        <span className="deck-image-preview-colors">
          {format !== "modern-paper" && <CommanderColors deck={deck} />}
        </span>
        <button
          type="button"
          className="binder-image-preview-clear"
          aria-label="Remove image"
          disabled={!presentationArt || presentationSaving}
          onClick={removePresentationArt}
        >
          <Icon name="trash" className="ui-icon--button" />
        </button>
      </div>

      <div className={`binder-dialog-name deck-image-name${nameError ? " binder-dialog-name--invalid" : ""}`}>
        <label htmlFor={nameId}>Name</label>
        <div className="binder-dialog-name-row">
          <input
            id={nameId}
            ref={nameInput}
            type="text"
            value={presentationTitle}
            maxLength={DECK_TITLE_MAX_LENGTH}
            disabled={presentationSaving}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? nameErrorId : undefined}
            onChange={(event) => {
              setPresentationTitle(event.currentTarget.value);
              setNameError("");
            }}
          />
        </div>
        {nameError && (
          <p id={nameErrorId} className="binder-dialog-field-error" role="alert">
            {nameError}
          </p>
        )}
      </div>

      <div className="binder-dialog-name deck-image-format">
        <label htmlFor={formatId}>Format</label>
        <div className="binder-dialog-name-row">
          <select
            id={formatId}
            ref={formatSelect}
            value={format}
            disabled={presentationBusy || presentationSaving}
            onChange={(event) => {
              setFormat(event.currentTarget.value);
              setFormatConfirm(null);
              setPresentationError("");
            }}
          >
            {DECK_FORMATS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="deck-image-controls">
        <div className="binder-image-search deck-image-search">
          <label className="binder-image-visually-hidden" htmlFor={`${nameId}-search`}>
            Search cards
          </label>
          <input
            id={`${nameId}-search`}
            ref={artworkSearch}
            type="search"
            placeholder="Search cards"
            value={artworkQuery}
            maxLength={200}
            onChange={(event) => setArtworkQuery(event.currentTarget.value)}
          />
        </div>
        <label className="binder-image-versions deck-image-versions">
          <span>Versions</span>
          <input
            type="checkbox"
            role="switch"
            checked={showVersions}
            aria-checked={showVersions}
            aria-label="Versions"
            onChange={(event) => setShowVersions(event.currentTarget.checked)}
          />
        </label>
      </div>

      {presentationError && (
        <p className="binder-dialog-field-error deck-image-error" role="alert">
          {presentationError}
        </p>
      )}
      {presentationBusy && (
        <p className="deck-image-message" role="status">
          Loading deck cards…
        </p>
      )}
      {loadFailed && (
        <div className="deck-image-load-error" role="alert">
          <p>{loadError}</p>
          <button type="button" className="secondary-button" onClick={() => setReloadKey((current) => current + 1)}>
            Retry
          </button>
        </div>
      )}
      {!presentationBusy &&
        !loadFailed &&
        presentationOptions.length === 0 &&
        (presentationDocument?.version.entries.some((entry) => entry.printing.state === "printing") ? (
          <p className="deck-image-message">None of this deck's chosen printings has a picture yet.</p>
        ) : (
          <p className="deck-image-message">Choose a printing for a card in this deck to use its picture here.</p>
        ))}
      {!loadFailed && filteredOptions.length > 0 && (
        <div className="deck-image-grid" role="group" aria-label="Deck card images" ref={artworkGrid}>
          {filteredOptions.map((option) => (
            <button
              type="button"
              key={`${option.printingId}:${option.faceIndex}`}
              className="deck-image-card"
              aria-pressed={isDeckArtOptionSelected(option, presentationArt)}
              onClick={() => setPresentationArt(option)}
            >
              <span className="deck-image-card-frame">
                <img
                  src={localImageSource(option.printingId, option.faceIndex, option.smallImage ? "small" : "normal")}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
              </span>
              <span className="deck-image-card-name">{option.canonicalName}</span>
              {showVersions && (
                <small className="deck-image-card-meta">
                  {option.setCode.toUpperCase()} {option.collectorNumber} · {option.language.toUpperCase()}
                  {option.faceIndex >= 0 ? ` · face ${option.faceIndex + 1}` : ""}
                </small>
              )}
            </button>
          ))}
        </div>
      )}
      {!loadFailed &&
        !presentationBusy &&
        presentationOptions.length > 0 &&
        filteredOptions.length === 0 &&
        artworkQuery.trim() && <p className="deck-image-no-match">{deckArtNoMatchMessage(artworkQuery)}</p>}

      {formatConfirm && (
        <div
          className="deck-format-confirm"
          role="alertdialog"
          aria-labelledby={formatConfirmId}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancelFormatChange();
            } else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
              event.preventDefault();
              confirmFormatChange();
            }
          }}
        >
          <p id={formatConfirmId}>
            Change format from {formatLabel(formatConfirm.from)} to {formatLabel(formatConfirm.to)}? This saves a new
            deck revision and rechecks the deck. Cards and collection are not moved.
          </p>
          <div className="sheet-actions">
            <button type="button" className="secondary-button" onClick={cancelFormatChange}>
              Cancel
            </button>
            <button type="button" className="sheet-primary" ref={formatConfirmButton} onClick={confirmFormatChange}>
              Change format
            </button>
          </div>
        </div>
      )}

      <div className="sheet-actions deck-image-actions">
        <button
          type="button"
          className="secondary-button"
          onClick={closePresentation}
          disabled={presentationSaving || Boolean(formatConfirm)}
        >
          Cancel
        </button>
        <button
          type="button"
          className="sheet-primary"
          onClick={() => void savePresentation()}
          disabled={
            presentationBusy ||
            presentationSaving ||
            presentationStale ||
            loadFailed ||
            !presentationDocument ||
            !presentationTitle.trim() ||
            Boolean(formatConfirm)
          }
        >
          {presentationSaving ? "Saving…" : "Save"}
        </button>
      </div>
    </SheetDialog>
  );
}
