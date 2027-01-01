import {
  binderAccentColorSchema,
  binderAccentColors,
  binderCoverImageSchema,
  binderPresentationUpgradeRequiredCode,
  cardSearchResponseSchema,
  type NamedCollectionCreateResponse,
  type NamedCollectionRenameResponse,
  namedCollectionCreateResponseSchema,
  namedCollectionRenameResponseSchema,
} from "@mtg-tool/shared";
import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { localImageSource } from "../image-source.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { binderColor } from "../shared/binder-color.js";
import { cardCropClass } from "../shared/card-crop.js";
import {
  loadBinderPresentation,
  removeConfirmedBinderPresentation,
  saveBinderPresentation,
} from "../shared/binder-presentation.js";
import { Icon } from "../shared/icons.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import type { CardDirectoryPage } from "../shared/types.js";
// The app's one switch look, shared with the deck Collection toggle.
import "../decks/text-export.css";
import "./collection-retirement.css";
import "./binder-dialog.css";

// ManaBox's fixed Material 500 palette; the shared contract owns the exact
// order and values so the picker and the stored record cannot drift apart.
const BINDER_COLORS = binderAccentColors;

const SWATCH_COLUMNS = 6;
// ManaBox's default is not in the recorded finding; use the first fixed
// palette entry so the dot always names a real choice.
const DEFAULT_COLOR = BINDER_COLORS[0].hex;

type CardChoice = { canonicalName: string; printingId: string; imageFace: number; smallImage?: boolean };

/** The saved cover keeps the larger cached scan; the grid prefers small only when the face has one. */
function cardCover(card: CardChoice): string {
  return localImageSource(card.printingId, card.imageFace, "normal");
}

function cardThumb(card: CardChoice): string {
  return localImageSource(card.printingId, card.imageFace, card.smallImage ? "small" : "normal");
}

const PICKER_PAGE_SIZE = 24;
const choiceKey = (card: CardChoice) => `${card.printingId}:${card.imageFace}`;

function directoryChoices(cards: CardDirectoryPage["cards"]): CardChoice[] {
  return cards.flatMap((card): CardChoice[] =>
    card.printingId && card.imageFace !== undefined
      ? [
          {
            canonicalName: card.canonicalName,
            printingId: card.printingId,
            imageFace: card.imageFace,
            smallImage: card.smallImage,
          },
        ]
      : [],
  );
}

function appendChoices(current: CardChoice[], incoming: CardChoice[]): CardChoice[] {
  const known = new Set(current.map(choiceKey));
  const next = [...current];
  for (const card of incoming) {
    const key = choiceKey(card);
    if (known.has(key)) continue;
    known.add(key);
    next.push(card);
  }
  return next;
}

function directoryRequest(term: string, offset: number, signal: AbortSignal) {
  return readApiJson<CardDirectoryPage>("/api/cards/directory", {
    signal,
    params: { q: term, offset, limit: PICKER_PAGE_SIZE, groupPrintings: "0" },
  });
}

function colorName(hex: string): string {
  return BINDER_COLORS.find((entry) => entry.hex.toLowerCase() === hex.toLowerCase())?.name ?? "Chosen";
}

/** Create or edit one binder; the two modes differ only in copy and the write. */
export function BinderDialog({
  writeToken,
  initialName,
  editing,
  onCancel,
  onSaved,
  onCreate,
  wishlist,
}: {
  writeToken: string;
  /** A name typed before a failed import, kept when the dialog opens again. */
  initialName?: string;
  editing?: {
    collectionId: string;
    displayName: string;
    accentColor: string | null;
    coverImage: string | null;
    coverTypeLine?: string | null;
  };
  onCancel: () => void;
  onSaved: (
    collectionId: string,
    displayName: string,
    presentation: { accentColor: string | null; coverImage: string | null },
  ) => void;
  /**
   * Collection import creates the binder through its own guarded apply, so it
   * supplies this to collect the same name/colour/image without a manual write.
   */
  onCreate?: (input: { displayName: string; accentColor: string; coverImage: string | null }) => void;
  /** The same dialog for a wishlist, which saves through its own route; a rejection shows its message and stays open. */
  wishlist?: {
    defaultColor: string;
    onSubmit: (input: { displayName: string; accentColor: string; coverImage: string | null }) => Promise<void>;
  };
}) {
  const noun = wishlist ? "wishlist" : "binder";
  const [name, setName] = useState(initialName ?? editing?.displayName ?? "");
  // An old binder has no stored presentation; start from the colour its tile
  // already shows (including a not-yet-carried browser value) instead of
  // silently turning it red on the next write.
  const [initial] = useState(() => {
    if (!editing)
      return {
        color: wishlist?.defaultColor ?? DEFAULT_COLOR,
        image: null as string | null,
        coverTypeLine: null as string | null,
      };
    const local = loadBinderPresentation(editing.collectionId);
    return {
      color: editing.accentColor ?? local?.color ?? wishlist?.defaultColor ?? binderColor(editing.collectionId),
      image: editing.coverImage ?? local?.image ?? null,
      coverTypeLine: editing.coverImage ? (editing.coverTypeLine ?? null) : null,
    };
  });
  const hadPresentation =
    editing !== undefined &&
    (editing.accentColor !== null ||
      editing.coverImage !== null ||
      loadBinderPresentation(editing.collectionId) !== null);
  const [color, setColor] = useState(initial.color);
  const [image, setImage] = useState(initial.image);
  const [imageTypeLine, setImageTypeLine] = useState<string | null>(initial.coverTypeLine);
  const [colorOpen, setColorOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nameError, setNameError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const colorButton = useRef<HTMLButtonElement>(null);
  const colorPanel = useRef<HTMLDivElement>(null);
  const imageButton = useRef<HTMLButtonElement>(null);
  const swatches = useRef<Array<HTMLButtonElement | null>>([]);
  const submitting = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const nameId = useId();
  const nameErrorId = useId();
  const submitErrorId = useId();
  const colorPanelId = useId();
  const backdrop = useBackdropDismiss(onCancel, !busy);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore = lockPageScroll();
    element.showModal();
    const frame = window.requestAnimationFrame(() => nameInput.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      element.close();
      restore();
      const trigger = opener.current;
      window.requestAnimationFrame(() => {
        // A nested dialog (the binder picker sheet) still owns the page; return
        // focus to its trigger unless an unrelated dialog opened meanwhile.
        const owner = trigger?.closest("dialog[open]");
        const unrelated = Array.from(document.querySelectorAll("dialog[open]")).some((open) => open !== owner);
        if (unrelated || !trigger?.isConnected) return;
        trigger.focus({ preventScroll: true });
      });
    };
  }, []);

  useEffect(() => {
    if (!colorOpen) return;
    const selected = BINDER_COLORS.findIndex((entry) => entry.hex === color);
    const frame = window.requestAnimationFrame(() => {
      swatches.current[Math.max(0, selected)]?.focus();
    });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (colorButton.current?.contains(target) || colorPanel.current?.contains(target)) return;
      setColorOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [color, colorOpen]);

  const closeColorPanel = () => {
    setColorOpen(false);
    colorButton.current?.focus();
  };

  const moveSwatch = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = swatches.current.filter((button): button is HTMLButtonElement => button !== null);
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const delta =
      event.key === "ArrowRight"
        ? 1
        : event.key === "ArrowLeft"
          ? -1
          : event.key === "ArrowDown"
            ? SWATCH_COLUMNS
            : event.key === "ArrowUp"
              ? -SWATCH_COLUMNS
              : event.key === "Home"
                ? -BINDER_COLORS.length
                : event.key === "End"
                  ? BINDER_COLORS.length
                  : 0;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeColorPanel();
      return;
    }
    if (!delta || current < 0) return;
    event.preventDefault();
    const next = (current + delta + BINDER_COLORS.length) % BINDER_COLORS.length;
    buttons[next]?.focus();
  };

  const chooseColor = (hex: string) => {
    setColor(hex);
    setColorOpen(false);
    colorButton.current?.focus();
  };

  const submit = async () => {
    if (submitting.current) return;
    const displayName = name.trim().normalize("NFC");
    if (!displayName) {
      setNameError("Can't be empty");
      nameInput.current?.focus();
      return;
    }
    if (onCreate) {
      onCreate({ displayName, accentColor: color, coverImage: image });
      return;
    }
    if (!writeToken) {
      setSubmitError("The local service is not ready to save changes. Reload the app and try again.");
      nameInput.current?.focus();
      return;
    }
    submitting.current = true;
    setBusy(true);
    setSubmitError("");
    setNameError("");
    try {
      if (wishlist) {
        await wishlist.onSubmit({ displayName, accentColor: color, coverImage: image });
      } else if (editing) {
        // Always verify the binder still exists, even when the label is unchanged;
        // otherwise a deleted binder would leave orphan presentation data behind.
        const colorChanged = color !== initial.color;
        const coverChanged = image !== initial.image;
        // Legacy local values (an off-palette HSL accent or data-URL cover) stay
        // local until the user picks a new one; an unchanged one is not sent and
        // cannot fail the colour/name edit.
        const representableAccent = binderAccentColorSchema.safeParse(color).success;
        const representableCover = image === null || binderCoverImageSchema.safeParse(image).success;
        const sendAccent = colorChanged || (representableAccent && hadPresentation);
        const sendCover = coverChanged || (representableCover && hadPresentation);
        const sendsPresentation = sendAccent || sendCover;
        const url = `/api/collection/named/collections/${encodeURIComponent(editing.collectionId)}`;
        let body: NamedCollectionRenameResponse;
        let confirmedPresentation = false;
        try {
          body = parseWire(
            namedCollectionRenameResponseSchema,
            await writeApiJson(url, {
              method: "PATCH",
              body: {
                displayName,
                expectedDisplayName: editing.displayName,
                // A name-only edit of a binder with no stored presentation must not
                // invent one; a leftover browser value or a changed choice is saved.
                ...(sendAccent ? { accentColor: color } : {}),
                ...(sendCover ? { coverImage: image } : {}),
              },
              writeToken,
            }),
          );
          confirmedPresentation = sendsPresentation;
        } catch (caught) {
          if (
            !sendsPresentation ||
            !(caught instanceof ApiError) ||
            caught.code !== binderPresentationUpgradeRequiredCode
          )
            throw caught;
          // The store predates the facet: keep the rename (if any) and leave the
          // chosen presentation in this browser for the one-time carry-over.
          body = parseWire(
            namedCollectionRenameResponseSchema,
            await writeApiJson(url, {
              method: "PATCH",
              body: { displayName, expectedDisplayName: editing.displayName },
              writeToken,
            }),
          );
          saveBinderPresentation(editing.collectionId, { color, image });
        }
        if (body.collectionId !== editing.collectionId) {
          throw new Error("The local service returned a binder that does not match the requested one.");
        }
        if (confirmedPresentation)
          removeConfirmedBinderPresentation(
            editing.collectionId,
            {
              ...(sendAccent ? { accentColor: body.accentColor } : {}),
              ...(sendCover ? { coverImage: body.coverImage } : {}),
            },
            {
              accentColor: colorChanged && sendAccent,
              coverImage: coverChanged && sendCover,
            },
          );
        onSaved(editing.collectionId, body.displayName, {
          accentColor: body.accentColor,
          coverImage: body.coverImage,
        });
      } else {
        let body: NamedCollectionCreateResponse;
        let confirmedPresentation = false;
        try {
          body = parseWire(
            namedCollectionCreateResponseSchema,
            await writeApiJson("/api/collection/named/collections", {
              method: "POST",
              body: { displayName, accentColor: color, coverImage: image },
              writeToken,
            }),
          );
          confirmedPresentation = true;
        } catch (caught) {
          if (!(caught instanceof ApiError) || caught.code !== binderPresentationUpgradeRequiredCode) throw caught;
          // Create the binder without its presentation rather than failing the
          // whole action; the chosen value waits locally for the upgrade.
          body = parseWire(
            namedCollectionCreateResponseSchema,
            await writeApiJson("/api/collection/named/collections", {
              method: "POST",
              body: { displayName },
              writeToken,
            }),
          );
          saveBinderPresentation(body.collectionId, { color, image });
        }
        if (confirmedPresentation)
          removeConfirmedBinderPresentation(body.collectionId, {
            accentColor: body.accentColor,
            coverImage: body.coverImage,
          });
        onSaved(body.collectionId, body.displayName, {
          accentColor: body.accentColor,
          coverImage: body.coverImage,
        });
      }
    } catch (caught) {
      setSubmitError(caught instanceof Error ? caught.message : `Could not save the ${noun}.`);
      nameInput.current?.focus();
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  };

  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog binder-dialog"
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onCancel();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape" && colorOpen) {
          event.preventDefault();
          event.stopPropagation();
          closeColorPanel();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!busy) onCancel();
          return;
        }
        event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <header className="collection-retirement-dialog-head binder-dialog-head">
        <h2 id={titleId}>{`${editing ? "Edit" : "New"} ${noun}`}</h2>
      </header>
      <div className="collection-retirement-dialog-body binder-dialog-body">
        <div className={`binder-dialog-name${nameError || submitError ? " binder-dialog-name--invalid" : ""}`}>
          <label htmlFor={nameId}>Name</label>
          <div className="binder-dialog-name-row">
            <input
              id={nameId}
              ref={nameInput}
              type="text"
              maxLength={100}
              value={name}
              disabled={busy}
              aria-invalid={Boolean(nameError || submitError)}
              aria-describedby={
                [nameError ? nameErrorId : null, submitError ? submitErrorId : null].filter(Boolean).join(" ") ||
                undefined
              }
              onChange={(event) => {
                setName(event.currentTarget.value);
                if (nameError) setNameError("");
                if (submitError) setSubmitError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") void submit();
              }}
            />
            <button
              ref={colorButton}
              type="button"
              className="binder-dialog-color"
              aria-label={`Color: ${colorName(color)}`}
              aria-expanded={colorOpen}
              aria-controls={colorOpen ? colorPanelId : undefined}
              disabled={busy}
              onClick={() => setColorOpen((current) => !current)}
            >
              <span
                className="binder-dialog-color-dot"
                style={{ background: color }}
                data-color={color}
                aria-hidden="true"
              />
            </button>
          </div>
          {colorOpen && (
            <div className="binder-dialog-color-overlay">
              <div
                ref={colorPanel}
                id={colorPanelId}
                className="binder-dialog-color-panel"
                role="dialog"
                aria-label="Color"
                onKeyDown={moveSwatch}
              >
                <p className="binder-dialog-color-title">Color</p>
                <div
                  className="binder-dialog-swatches"
                  role="group"
                  aria-label={wishlist ? "Wishlist colors" : "Binder colors"}
                >
                  {BINDER_COLORS.map((entry, index) => (
                    <button
                      key={entry.hex}
                      ref={(element) => {
                        swatches.current[index] = element;
                      }}
                      type="button"
                      className="binder-dialog-swatch"
                      style={{ background: entry.hex }}
                      data-color={entry.hex}
                      aria-label={entry.name}
                      aria-pressed={color.toLowerCase() === entry.hex.toLowerCase()}
                      onClick={() => chooseColor(entry.hex)}
                    />
                  ))}
                </div>
              </div>
            </div>
          )}
          {nameError && (
            <p className="binder-dialog-field-error" id={nameErrorId} role="alert">
              {nameError}
            </p>
          )}
          {submitError && (
            <p className="binder-dialog-field-error" id={submitErrorId} role="alert">
              {submitError}
            </p>
          )}
        </div>

        {image ? (
          <button
            ref={imageButton}
            type="button"
            className="binder-dialog-image-thumb"
            aria-label="Edit image"
            disabled={busy}
            onClick={() => setPickerOpen(true)}
          >
            <span className="binder-dialog-image-thumb-art">
              <FallbackImage key={image} src={image} />
            </span>
            <span>Edit</span>
          </button>
        ) : (
          <button
            ref={imageButton}
            type="button"
            className="binder-dialog-image"
            disabled={busy}
            onClick={() => setPickerOpen(true)}
          >
            <Icon name="picture" />
            Image
          </button>
        )}
      </div>
      <div className="collection-retirement-dialog-actions binder-dialog-actions">
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="binder-dialog-primary" disabled={busy} onClick={() => void submit()}>
          {busy ? (editing ? "Saving…" : "Creating…") : editing ? "Save" : "Create"}
        </button>
      </div>

      {pickerOpen && (
        <BinderImagePicker
          color={color}
          displayName={name.trim() || (wishlist ? "Wishlist" : "Binder")}
          image={image}
          typeLine={imageTypeLine}
          wishlist={Boolean(wishlist)}
          opener={imageButton}
          onClose={() => setPickerOpen(false)}
          onSave={(next, coverTypeLine) => {
            setImage(next);
            setImageTypeLine(coverTypeLine);
            setPickerOpen(false);
          }}
        />
      )}
    </dialog>
  );
}

function BinderImagePicker({
  color,
  displayName,
  image,
  typeLine,
  wishlist,
  opener,
  onClose,
  onSave,
}: {
  color: string;
  displayName: string;
  image: string | null;
  typeLine: string | null;
  wishlist: boolean;
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSave: (image: string | null, typeLine: string | null) => void;
}) {
  const [draftImage, setDraftImage] = useState(image);
  const [draftTypeLine, setDraftTypeLine] = useState(typeLine);
  const [touched, setTouched] = useState(false);
  const [search, setSearch] = useState("");
  const [versions, setVersions] = useState(false);
  const [cards, setCards] = useState<CardChoice[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [message, setMessage] = useState("");
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const nextOffset = useRef(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const backdrop = useBackdropDismiss(onClose, true);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const restore = lockPageScroll();
    element.showModal();
    const frame = window.requestAnimationFrame(() => searchInput.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      element.close();
      restore();
      window.requestAnimationFrame(() => {
        if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      });
    };
  }, [opener]);

  useEffect(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    setLoadingMore(false);
    setLoadMoreFailed(false);
    nextOffset.current = 0;
    const term = search.trim();
    if (term.length < 2) {
      setCards([]);
      setState("idle");
      setMessage("");
      setHasMore(false);
      return;
    }
    const timer = window.setTimeout(() => {
      const controller = new AbortController();
      requestRef.current = controller;
      setCards([]);
      setState("loading");
      setMessage("");
      setHasMore(false);
      const request: Promise<{ page?: CardDirectoryPage; cards: CardChoice[] }> = versions
        ? directoryRequest(term, 0, controller.signal).then((page) => ({
            page,
            cards: directoryChoices(page.cards),
          }))
        : readApiJson<unknown>("/api/cards/search", {
            signal: controller.signal,
            params: { q: term, limit: PICKER_PAGE_SIZE },
          }).then((body) => ({
            cards: parseWire(cardSearchResponseSchema, body).matches.flatMap((match): CardChoice[] =>
              match.preview
                ? [
                    {
                      canonicalName: match.canonicalName,
                      printingId: match.preview.printingId,
                      imageFace: match.preview.faceIndex,
                      smallImage: match.preview.smallImage,
                    },
                  ]
                : [],
            ),
          }));
      request
        .then(({ page, cards }) => {
          if (controller.signal.aborted || requestRef.current !== controller) return;
          if (page) {
            setCards(appendChoices([], cards));
            nextOffset.current = page.offset + page.cards.length;
            setHasMore(page.cards.length > 0 && nextOffset.current < page.totalCards);
          } else {
            setCards(cards);
            setHasMore(false);
          }
          setState("ready");
        })
        .catch((caught) => {
          if (controller.signal.aborted || requestRef.current !== controller || (caught as Error).name === "AbortError")
            return;
          setState("error");
          setMessage(caught instanceof Error ? caught.message : "Could not search the catalog.");
        });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      requestRef.current?.abort();
    };
  }, [search, versions]);

  const loadMore = () => {
    if (!versions || !hasMore || loadingMore) return;
    const term = search.trim();
    if (term.length < 2) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    directoryRequest(term, nextOffset.current, controller.signal)
      .then((page) => {
        if (controller.signal.aborted || requestRef.current !== controller) return;
        setCards((current) => appendChoices(current, directoryChoices(page.cards)));
        nextOffset.current = page.offset + page.cards.length;
        setHasMore(page.cards.length > 0 && nextOffset.current < page.totalCards);
        setLoadingMore(false);
      })
      .catch((caught) => {
        if (controller.signal.aborted || requestRef.current !== controller || (caught as Error).name === "AbortError")
          return;
        setLoadingMore(false);
        setLoadMoreFailed(true);
      });
  };
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;

  useEffect(() => {
    if (state !== "ready" || !versions || !hasMore || loadingMore || loadMoreFailed) return;
    const root = bodyRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel || typeof IntersectionObserver === "undefined") return;
    let observer: IntersectionObserver | undefined;
    let active = true;
    const observe = () => {
      if (!active) return;
      observer?.disconnect();
      observer = new IntersectionObserver(
        (entries, source) => {
          if (active && source === observer && entries.some((entry) => entry.isIntersecting)) {
            loadMoreRef.current();
          }
        },
        { root, rootMargin: `0px 0px ${root.clientHeight}px 0px` },
      );
      observer.observe(sentinel);
    };
    observe();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(observe);
    resize?.observe(root);
    return () => {
      active = false;
      resize?.disconnect();
      observer?.disconnect();
    };
  }, [state, versions, hasMore, loadingMore, loadMoreFailed, cards.length]);

  return (
    <dialog
      ref={dialog}
      className="binder-image-picker"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <header className="binder-image-picker-head">
        <h2 id={titleId}>{wishlist ? "Choose wishlist cover art" : "Choose binder cover art"}</h2>
        <div className="binder-image-picker-actions">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={!draftImage && !touched}
            onClick={() => onSave(draftImage, draftTypeLine)}
          >
            Save
          </button>
        </div>
      </header>
      <div className="binder-image-picker-body" ref={bodyRef}>
        <div className="binder-image-preview-tile" style={{ ["--binder-color" as string]: color }}>
          {draftImage ? (
            <>
              <FallbackImage
                key={draftImage}
                src={draftImage}
                className={["binder-image-preview-art", cardCropClass(draftTypeLine)].filter(Boolean).join(" ")}
              />
              <span className="binder-image-preview-shade" aria-hidden="true" />
            </>
          ) : (
            <span className="binder-image-preview-empty">No image</span>
          )}
          <span className="binder-image-preview-label">{displayName}</span>
          <button
            type="button"
            className="binder-image-preview-clear"
            aria-label="Clear image"
            disabled={!draftImage}
            onClick={() => {
              setDraftImage(null);
              setDraftTypeLine(null);
              setTouched(true);
            }}
          >
            <Icon name="trash" className="ui-icon--button" />
          </button>
        </div>

        <div className="binder-image-search">
          <label className="binder-image-visually-hidden" htmlFor={`${titleId}-search`}>
            Search cards
          </label>
          <input
            id={`${titleId}-search`}
            ref={searchInput}
            type="text"
            placeholder="Search cards"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
          {search && (
            <button
              type="button"
              className="binder-image-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearch("");
                searchInput.current?.focus();
              }}
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
          )}
        </div>

        <label className="binder-image-versions">
          <span>Versions</span>
          <span className="deck-text-export-switch">
            <input
              type="checkbox"
              role="switch"
              checked={versions}
              aria-checked={versions}
              aria-label="Versions"
              onChange={(event) => setVersions(event.currentTarget.checked)}
            />
            <span className="deck-text-export-switch-track" aria-hidden="true" />
          </span>
        </label>

        {state === "idle" && <p className="binder-image-hint">Search cards to choose a cover.</p>}
        {state === "loading" && (
          <p className="binder-image-hint" role="status">
            Searching cards…
          </p>
        )}
        {state === "error" && (
          <p className="binder-image-error" role="alert">
            {message}
          </p>
        )}
        {state === "ready" && cards.length === 0 && <p className="binder-image-hint">No cards found.</p>}
        {cards.length > 0 && (
          <div className="binder-image-grid" role="group" aria-label="Card images">
            {cards.map((card) => {
              const cover = cardCover(card);
              const selected = draftImage === cover;
              return (
                <button
                  key={`${card.printingId}:${card.imageFace}`}
                  type="button"
                  className="binder-image-card"
                  aria-pressed={selected}
                  onClick={() => {
                    setDraftImage(cover);
                    setDraftTypeLine(null);
                    setTouched(true);
                  }}
                >
                  <span className="binder-image-card-frame">
                    <FallbackImage key={cardThumb(card)} src={cardThumb(card)} loading="lazy" />
                    {selected && (
                      <span className="binder-image-card-check" aria-hidden="true">
                        <Icon name="check" />
                      </span>
                    )}
                  </span>
                  <span className="binder-image-card-name">{card.canonicalName}</span>
                </button>
              );
            })}
          </div>
        )}
        {loadingMore && (
          <p className="binder-image-hint" role="status">
            Loading more…
          </p>
        )}
        {loadMoreFailed && (
          <p className="binder-image-error binder-image-more" role="alert">
            Could not load more cards.{" "}
            <button type="button" className="text-button" onClick={loadMore}>
              Try again
            </button>
          </p>
        )}
        {state === "ready" && versions && hasMore && (
          <div ref={sentinelRef} className="binder-image-sentinel" aria-hidden="true" />
        )}
      </div>
    </dialog>
  );
}

function FallbackImage({ src, className, loading }: { src: string; className?: string; loading?: "lazy" }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <img className={className} src={src} alt="" loading={loading} onError={() => setFailed(true)} />;
}
