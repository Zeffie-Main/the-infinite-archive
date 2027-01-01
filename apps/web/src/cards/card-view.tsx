import {
  type CardFaceFacts,
  type CardVersionFacts,
  type DeckPrintingOption,
  deckPrintingOptionsResponseSchema,
  type Finish,
  paperRefusal,
} from "@mtg-tool/shared";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson } from "../api/client.js";
import { CardFlipButton, cardFlipSurfaceClass } from "../decks/card-face-flip.js";
import { recordRecentCard } from "../home/recent-cards.js";
import { localImageSource } from "../image-source.js";
import { ManaCost } from "../mana-symbols.js";
import { collectionMainHash, deckHash, namedCollectionHash } from "../navigation.js";
import { groupPrintingVariants, type PrintingGroup, requestedOrPreferredFinish } from "../printing-groups.js";
import { readPrintingLanguagePreference } from "../printing-language-preference.js";
import { CardVersionTags } from "../shared/card-version-tags.js";
import { FinishOverlay } from "../shared/finish-overlay.js";
import { finishLabel, formatMoney, languageName } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { LowResMark } from "../shared/low-res-mark.js";
import { MissingPicture } from "../shared/missing-picture.js";
import { focusFirstIn } from "../shared/modal-focus.js";
import { inUseThenOwned, useOwnedCounts } from "../shared/owned-counts.js";
import { filterPrintings, PrintingGrid } from "../shared/printing-grid.js";
import { SheetDialog } from "../shared/sheet.js";
import type { CollectionItem, Variant } from "../shared/types.js";
import { previewArrowStep } from "./preview-keys.js";
import { PriceTrend } from "./price-trend.js";
import { requireBrowserResult } from "./printing-wire.js";
import { CardRulings, FlavorText, RulesText } from "./rulings.js";
import { SetIcon } from "./set-icon.js";
import "./card-view.css";

/** The exact printing on show, as the place that opened the view needs it for its own actions. */
export type ShownPrinting = {
  cardName: string;
  oracleId: string;
  printingId?: string;
  finish?: Finish | null;
  setCode?: string;
  collectorNumber?: string;
  language?: string;
  /** Why the card or this printing can't join a paper deck or wishlist. */
  refusal?: string;
  option?: DeckPrintingOption;
  /** The printing and finish on show are the ones the row already has. */
  inRow?: boolean;
  /** Another printing, finish or language can be put on show. */
  hasChoices?: boolean;
};

type AnyPrinting = PrintingGroup<DeckPrintingOption> | PrintingGroup<Variant>;
type LoadedCard = {
  oracleId: string;
  faces: CardFaceFacts[];
  printingCount: number;
  version: Partial<CardVersionFacts>;
  options: DeckPrintingOption[];
};
type ReadProblem = "missing" | "failed";
/** A printing the light read leaves out, such as another language or a direct link, read on its own. */
type ExactRead = { printingId: string; problem?: ReadProblem; oracleId?: string; printing?: PrintingGroup<Variant> };

const readProblem = (error: unknown): ReadProblem =>
  error instanceof ApiError && [400, 404, 409].includes(error.status) ? "missing" : "failed";

type PrintingSize = "small" | "compact" | "regular";
const printingSizes: Array<{ value: PrintingSize; label: string }> = [
  { value: "small", label: "Small" },
  { value: "compact", label: "Medium" },
  { value: "regular", label: "Large" },
];

/** How the printings were last shown, so the next card opens the same way. */
const printingsViewKey = "mtg-tool.card-view-printings.v1";
function readPrintingsView(): { open: boolean; size: PrintingSize } {
  try {
    const stored = JSON.parse(window.localStorage.getItem(printingsViewKey) ?? "null");
    return {
      open: stored?.open !== false,
      size: printingSizes.find((item) => item.value === stored?.size)?.value ?? "compact",
    };
  } catch {
    return { open: true, size: "compact" };
  }
}
type PrintingSort = "default" | "price-asc" | "price-desc" | "newest" | "oldest";
const printingSorts: Array<{ value: PrintingSort; label: string }> = [
  { value: "default", label: "Default order" },
  { value: "price-asc", label: "Price low to high" },
  { value: "price-desc", label: "Price high to low" },
  { value: "newest", label: "Release date (newest)" },
  { value: "oldest", label: "Release date (oldest)" },
];

function knownPrice(variant: DeckPrintingOption | Variant | undefined): string | undefined {
  const price = variant?.comparisonPrice as { state?: string; amount?: unknown } | undefined;
  return price?.state === "known" && typeof price.amount === "string" ? price.amount : undefined;
}

function priceText(variant: DeckPrintingOption | Variant | undefined): string {
  const amount = knownPrice(variant);
  return amount === undefined ? "" : formatMoney(amount, "USD");
}

function printingSortValue(variant: DeckPrintingOption, sort: PrintingSort) {
  if (sort === "newest" || sort === "oldest") {
    return variant.releasedAt?.state === "known" ? variant.releasedAt.value : undefined;
  }
  const amount = knownPrice(variant);
  return amount?.trim() && Number.isFinite(Number(amount)) ? Number(amount) : undefined;
}

function onePerSheet(groups: PrintingGroup<DeckPrintingOption>[]): PrintingGroup<DeckPrintingOption>[] {
  const sheets = new Map<string, PrintingGroup<DeckPrintingOption>>();
  for (const group of groups) {
    const key = `${group.variants[0]!.setCode} ${group.variants[0]!.collectorNumber}`;
    if (!sheets.has(key)) sheets.set(key, group);
  }
  return [...sheets.values()];
}

export async function readExactPrinting(
  printingId: string,
  signal?: AbortSignal,
): Promise<{ oracleId?: string | null; printing?: PrintingGroup<Variant> }> {
  const params = new URLSearchParams({ printingId, scope: "printing", currency: "USD" });
  const result = requireBrowserResult(await readApiJson<unknown>(`/api/cards/printings?${params}`, { signal }));
  return {
    oracleId: result.card.oracleId,
    printing: groupPrintingVariants(result.variants.filter((variant) => variant.printingId === printingId))[0],
  };
}

const asOption = (variant: DeckPrintingOption | Variant): DeckPrintingOption =>
  ({ ...variant, setName: variant.setName ?? undefined }) as DeckPrintingOption;

/** Tokens have no card read of their own: their printing carries the words and their relation the type line. */
function tokenFaces(name: string, typeLine: string | undefined, printing: Variant | undefined): CardFaceFacts[] {
  const typeLines = typeLine?.split(" // ") ?? [];
  return name.split(" // ").map((faceName, index) => {
    const text = printing?.textFaces?.[index];
    return {
      faceIndex: text?.faceIndex ?? index,
      name: faceName,
      typeLine: typeLines[index] ?? null,
      oracleText: text?.oracleText.state === "known" ? text.oracleText.value : null,
      manaCost: null,
      power: null,
      toughness: null,
      loyalty: null,
      defense: null,
    };
  });
}

function faceStat(face: CardFaceFacts): string {
  if (face.power && face.toughness) return `${face.power}/${face.toughness}`;
  if (face.loyalty) return `Loyalty ${face.loyalty}`;
  return face.defense ? `Defense ${face.defense}` : "";
}

/** One binder lot's own facts, shown in place of the printings grid and the pickers. */
export type CardViewLot = {
  finish: Finish | null;
  /** The known comparison price formatted the way the tile shows it; empty when not known. */
  price: string;
  language?: string;
  /** Printed or reskinned name above the card's real name. */
  displayName?: string;
  cardName: string;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  rarity?: CollectionItem["rarity"];
  /** Fallback picture when the card read has no usable image. */
  imageSource?: string;
  /** Condition, copies and paid price, rendered beneath the printing line. */
  facts: ReactNode;
};

/** The deck, precon or wishlist row (or deck token) the view was opened from. */
export type CardViewRow = {
  printingId?: string;
  finish?: Finish;
  /** False while the row has no printing of its own; the picture is then only the default one. */
  printingSaved: boolean;
  /** Copies of this card in the deck by printing; null while the deck loads, absent outside a deck. */
  inDeck?: ReadonlyMap<string, number> | null;
  /** `options` lists the token's printings, which are found by name. */
  token?: { name: string; typeLine?: string; options?: DeckPrintingOption[] };
};

/** One card over the list it was opened from. The place that opens it owns the address, the actions and the stepping. */
export function CardView({
  oracleId: linkedOracleId,
  printingId,
  lot,
  row,
  actions,
  onShowPrinting,
  onPrevious,
  onNext,
  onClose,
}: {
  /** Absent for a link that names only a printing. */
  oracleId?: string;
  printingId?: string;
  lot?: CardViewLot;
  row?: CardViewRow;
  actions: (shown: ShownPrinting) => ReactNode;
  onShowPrinting: (oracleId: string, printingId: string) => void;
  onPrevious?: () => void;
  onNext?: () => void;
  onClose: () => void;
}) {
  const [card, setCard] = useState<LoadedCard | null>(null);
  const [cardProblem, setCardProblem] = useState<{ oracleId: string; problem: ReadProblem } | null>(null);
  const [exact, setExact] = useState<ExactRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [chosenFinish, setChosenFinish] = useState<{ printingId: string; finish: Finish } | null>(null);
  const [failedPicture, setFailedPicture] = useState("");
  const recordedCard = useRef("");
  const box = useRef<HTMLDivElement>(null);

  // Every answer names its card or printing, so one that belongs to a card already left is never shown.
  const lotMode = Boolean(lot);
  const exactRead = printingId && exact?.printingId === printingId ? exact : undefined;
  const oracleId = linkedOracleId ?? (row?.token ? undefined : exactRead?.oracleId);
  // A link to a token's printing says so only by naming no card.
  const tokenMode = Boolean(row && !linkedOracleId && (row.token || (exactRead?.printing && !exactRead.oracleId)));
  const owned = useOwnedCounts(oracleId);
  const loaded = card && card.oracleId === oracleId ? card : undefined;
  const groups = groupPrintingVariants(loaded?.options ?? row?.token?.options ?? []);
  const listed = groups.find((group) => group.printingId === printingId);
  const needsExact = Boolean(printingId && (row?.token || (!listed && (!linkedOracleId || loaded))));
  const allowsToken = Boolean(row && !linkedOracleId);
  // A link can pair a card with a printing that is not one of its own.
  const linkMismatch = Boolean(exactRead?.oracleId && exactRead.oracleId !== oracleId);
  const printingMissing = Boolean(!listed && (exactRead?.problem === "missing" || linkMismatch));
  const shown: AnyPrinting | undefined =
    (tokenMode ? exactRead?.printing : undefined) ??
    listed ??
    (exactRead?.printing && !linkMismatch ? exactRead.printing : undefined) ??
    (!lotMode && (!printingId || printingMissing) ? groups[0] : undefined);
  const problem =
    (cardProblem?.oracleId === oracleId ? cardProblem?.problem : undefined) ??
    (!(tokenMode && listed) && (exactRead?.problem === "failed" || (exactRead?.problem && !linkedOracleId))
      ? exactRead.problem
      : undefined);

  // The face and filter belong to one card. The sort stays with the open view.
  const cardKey = row?.token ? `${row.token.name} ${row.token.typeLine ?? ""}` : (oracleId ?? printingId);
  const [face, setFace] = useState({ cardKey, flipped: false, turns: 0, query: "" });
  if (face.cardKey !== cardKey) setFace({ cardKey, flipped: false, turns: 0, query: "" });
  const [printingsView, setPrintingsView] = useState(readPrintingsView);
  const changePrintingsView = (change: Partial<typeof printingsView>) => {
    const next = { ...printingsView, ...change };
    setPrintingsView(next);
    try {
      window.localStorage.setItem(printingsViewKey, JSON.stringify(next));
    } catch {
      /* The choice still applies while the view is open. */
    }
  };
  const [sort, setSort] = useState<PrintingSort>("default");

  useEffect(() => {
    if (!oracleId) return;
    const controller = new AbortController();
    setCardProblem(null);
    const query = `oracleId=${encodeURIComponent(oracleId)}`;
    const languageScope = readPrintingLanguagePreference() ? "&otherLanguages=1" : "";
    readApiJson(`/api/cards/printing-picker?${query}${languageScope}`, { signal: controller.signal })
      .then((body) => {
        if (controller.signal.aborted) return;
        const result = parseWire(deckPrintingOptionsResponseSchema, body);
        setCard({
          oracleId,
          faces: result.faces ?? [],
          printingCount: result.printingCount ?? 0,
          version: { platforms: result.platforms, versionKind: result.versionKind },
          options: result.variants,
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setCardProblem({ oracleId, problem: readProblem(error) });
      });
    return () => controller.abort();
  }, [oracleId, attempt]);

  useEffect(() => {
    if (!needsExact || !printingId) return;
    const controller = new AbortController();
    setExact((current) => (current?.printingId === printingId && current.problem ? null : current));
    readExactPrinting(printingId, controller.signal)
      .then(({ oracleId: found, printing }) => {
        if (controller.signal.aborted) return;
        setExact(
          printing && (found || allowsToken)
            ? { printingId, oracleId: found ?? undefined, printing }
            : { printingId, problem: "missing" },
        );
      })
      .catch((error) => {
        if (!controller.signal.aborted) setExact({ printingId, problem: readProblem(error) });
      });
    return () => controller.abort();
  }, [needsExact, printingId, allowsToken, attempt]);

  // Stepping can remove the control that had the focus, such as "Next card" at the end of the list.
  useEffect(() => {
    const dialog = box.current?.closest("dialog");
    if (dialog && !dialog.contains(document.activeElement)) focusFirstIn(dialog);
    if (box.current) box.current.scrollTop = 0;
  }, [cardKey]);

  // The printings' heading stays under the actions while the printings scroll, however many rows the actions take.
  const actionsRef = useCallback((element: HTMLDivElement | null) => {
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() =>
      box.current?.style.setProperty("--card-view-actions-height", `${element.offsetHeight}px`),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const step = useRef<(event: KeyboardEvent) => void>(() => {});
  step.current = (event) => {
    if (
      (event.target as Element | null)?.closest?.(
        '[role="menu"], .add-to-deck-panel, .add-to-binder-dialog, .deck-printing-backdrop',
      )
    )
      return;
    const direction = previewArrowStep(event, true);
    if (direction === -1) onPrevious?.();
    else if (direction === 1) onNext?.();
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => step.current(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const variants: Array<DeckPrintingOption | Variant> = shown?.variants ?? [];
  const first = variants[0];
  const faces =
    loaded?.faces ??
    (tokenMode && first
      ? tokenFaces(row?.token?.name ?? first.canonicalName, row?.token?.typeLine, exactRead?.printing?.variants[0])
      : []);
  const pictures = first?.images?.filter(
    (image) => image.normalUri.state === "known" || image.smallUri?.state === "known",
  );
  const backPicture = faces[1] && pictures?.find((image) => image.faceIndex === faces[1]!.faceIndex);
  const canFlip = Boolean(backPicture && pictures!.length > 1);
  const flipped = face.flipped && canFlip;
  const picture = flipped ? backPicture : pictures?.[0];
  const readSource =
    first && picture
      ? localImageSource(first.printingId, picture.faceIndex, picture.normalUri.state === "known" ? "normal" : "small")
      : "";
  const source = readSource || lot?.imageSource || "";
  // One picture can carry two faces (split, adventure): both are read together.
  const shownFaces = canFlip ? [faces[flipped ? 1 : 0]!] : faces;
  const cardName = first?.canonicalName || faces.map((item) => item.name).join(" // ");
  const heading = shownFaces.length === 1 ? shownFaces[0]!.name : cardName;
  const flavorName = first?.flavorName && !flipped ? first.flavorName : undefined;
  const cost = shownFaces
    .map((item) => item.manaCost)
    .filter(Boolean)
    .join(" // ");
  const finish = lot
    ? lot.finish
    : requestedOrPreferredFinish(
        variants,
        chosenFinish && chosenFinish.printingId === shown?.printingId
          ? chosenFinish.finish
          : row?.printingId === shown?.printingId
            ? row?.finish
            : undefined,
      );
  const price = lot ? lot.price : priceText(variants.find((variant) => variant.finish === finish));
  const sheet = groups.find(
    (group) =>
      group.printingId === shown?.printingId ||
      group.variants[0]!.languages?.some((item) => item.printingId === shown?.printingId),
  );
  const languages = [...(sheet?.variants[0]!.languages ?? [])].sort(
    (left, right) => Number(right.language === "en") - Number(left.language === "en"),
  );
  // One tile per set and number, as the Cards tile counts them; the other languages are in the language list.
  const sheets = tokenMode ? groups : onePerSheet(groups);
  const printingTotal = Math.max(sheets.length, loaded?.printingCount ?? 0);
  const single = lotMode || printingTotal < 2;
  const found = groupPrintingVariants(filterPrintings(loaded?.options ?? row?.token?.options ?? [], face.query));
  const matching = tokenMode ? found : onePerSheet(found);
  const tileVariantFor = (group: PrintingGroup<DeckPrintingOption>) => {
    const tileFinish =
      group.printingId === sheet?.printingId ? finish : requestedOrPreferredFinish(group.variants, row?.finish);
    return group.variants.find((variant) => variant.finish === tileFinish) ?? group.variants[0]!;
  };

  const inRow = Boolean(
    row?.printingSaved &&
      row.printingId === shown?.printingId &&
      finish === requestedOrPreferredFinish(variants, row.finish),
  );
  const inDeckOf = (group: PrintingGroup<DeckPrintingOption>) =>
    [...new Set([group.printingId, ...(group.variants[0]!.languages ?? []).map((item) => item.printingId)])].reduce(
      (total, id) => total + (row?.inDeck?.get(id) ?? 0),
      0,
    );
  // Set once per card, when the deck and the owned copies are known: a tile must not move under the pointer.
  const tileOrder = useRef<{ cardKey?: string; ids: string[] }>({ ids: [] });
  const ordersTiles = !tokenMode && row?.inDeck !== undefined;
  if (ordersTiles && loaded && owned !== undefined && row.inDeck && tileOrder.current.cardKey !== cardKey) {
    const used = new Set(sheets.filter((group) => inDeckOf(group) > 0).map((group) => group.printingId));
    tileOrder.current = { cardKey, ids: inUseThenOwned(sheets, used, owned).map((group) => group.printingId) };
  }
  // Outside a deck the printing the card was opened on comes first, so it is in view without scrolling.
  if (!ordersTiles && sheets.length > 0 && tileOrder.current.cardKey !== cardKey) {
    const opened = sheets.filter(
      (group) =>
        group.printingId === printingId || group.variants[0]!.languages?.some((item) => item.printingId === printingId),
    );
    tileOrder.current = { cardKey, ids: [...new Set([...opened, ...sheets])].map((group) => group.printingId) };
  }
  const tilesReady = !ordersTiles || tileOrder.current.cardKey === cardKey;
  if (tilesReady) {
    const place = new Map(tileOrder.current.ids.map((id, index) => [id, index]));
    matching.sort((left, right) => (place.get(left.printingId) ?? 0) - (place.get(right.printingId) ?? 0));
  }
  if (tilesReady && sort !== "default") {
    const direction = sort === "oldest" || sort === "price-asc" ? 1 : -1;
    const values = new Map(matching.map((group) => [group, printingSortValue(tileVariantFor(group), sort)]));
    matching.sort((left, right) => {
      const a = values.get(left);
      const b = values.get(right);
      if (a === b) return 0;
      if (a === undefined) return 1;
      if (b === undefined) return -1;
      return a < b ? -direction : direction;
    });
  }

  const copies = owned;
  const ownedTotal = (copies ?? []).reduce((total, row) => total + row.quantity, 0);
  const holders = new Map<string, { name: string; hash: string; quantity: number }>();
  for (const holder of (copies ?? []).flatMap((row) => row.holders)) {
    const hash =
      holder.kind === "deck"
        ? deckHash(holder.deckId)
        : holder.collectionId
          ? namedCollectionHash(holder.collectionId)
          : collectionMainHash();
    const known = holders.get(hash);
    if (known) known.quantity += holder.quantity;
    else holders.set(hash, { name: holder.displayName ?? "Collection", hash, quantity: holder.quantity });
  }
  const ownedOf = (id: string) =>
    (copies ?? []).reduce((total, row) => total + (row.printingId === id ? row.quantity : 0), 0);

  /** The printed words of another language when they are known, the English rules text otherwise. */
  const faceText = (item: CardFaceFacts) => {
    const exactFace = (first as Variant | undefined)?.textFaces?.find((text) => text.faceIndex === item.faceIndex);
    const printed = exactFace?.printedText;
    const flavor = exactFace?.flavorText;
    return {
      rules: first?.language !== "en" && printed?.state === "known" && printed.value ? printed.value : item.oracleText,
      flavor:
        flavor?.state === "known"
          ? flavor.value
          : (first as DeckPrintingOption | undefined)?.flavorTexts?.find((text) => text.faceIndex === item.faceIndex)
              ?.text,
    };
  };

  const ready = tokenMode ? Boolean(shown) : Boolean(loaded && (shown || groups.length === 0));
  const lotReady = Boolean(lotMode && printingId && loaded && shown && !printingMissing && !linkMismatch && !problem);
  const lotPending = Boolean(lotMode && printingId && !lotReady && !printingMissing && !problem && !linkMismatch);
  const shownPrintingId = ready ? shown?.printingId : undefined;
  const tokenTypeLine = tokenMode ? row?.token?.typeLine : undefined;
  useEffect(() => {
    if (!shownPrintingId || !cardName) return;
    if (!tokenMode && !oracleId) return;
    const key = tokenMode ? `token:${shownPrintingId}` : `${oracleId}:${shownPrintingId}`;
    if (recordedCard.current === key) return;
    recordedCard.current = key;
    // Runs again when the card, its shown printing or the loaded name changes.
    if (tokenMode) {
      recordRecentCard({
        printingId: shownPrintingId,
        name: row?.token?.name ?? cardName,
        ...(tokenTypeLine ? { typeLine: tokenTypeLine } : {}),
      });
    } else if (oracleId) {
      recordRecentCard({ oracleId, printingId: shownPrintingId, name: cardName });
    }
  }, [oracleId, row?.token?.name, tokenMode, shownPrintingId, cardName, tokenTypeLine]);
  const priceUnavailable = !price;
  const refusal = lot
    ? paperRefusal(variants.find((variant) => variant.finish === lot.finish) ?? first ?? {}, "printing")
    : loaded
      ? (paperRefusal(loaded.version) ?? paperRefusal(first ?? {}, "printing"))
      : undefined;
  const lotHeading = lot ? (lot.displayName ?? lot.cardName) : undefined;
  const title = lot ? (
    <>
      {lotHeading}
      {lotReady && cost && (
        <>
          {" "}
          <ManaCost cost={cost} />
        </>
      )}
      {lot.displayName && <small>{lot.cardName}</small>}
    </>
  ) : ready ? (
    <>
      {flavorName ?? heading}
      {cost && (
        <>
          {" "}
          <ManaCost cost={cost} />
        </>
      )}
      {flavorName && <small>{heading}</small>}
    </>
  ) : problem ? (
    problem === "missing" ? (
      "Card not found"
    ) : (
      "Card is unavailable"
    )
  ) : (
    "Loading card…"
  );

  return (
    <SheetDialog
      title={title}
      label={lot ? lotHeading : ready ? (heading ?? "Card") : problem ? "Card is unavailable" : "Card"}
      className={`card-view${(lotMode || ready) && single ? " card-view--single" : ""}`}
      onClose={onClose}
    >
      <button type="button" className="card-view-close" aria-label="Close card" onClick={onClose}>
        <Icon name="close" className="ui-icon--button" />
      </button>
      {onPrevious && (
        <button
          type="button"
          className="card-view-step card-view-step--previous"
          aria-label="Previous card"
          onClick={onPrevious}
        >
          <Icon name="chevron-left" className="card-view-step-icon" />
        </button>
      )}
      {onNext && (
        <button type="button" className="card-view-step card-view-step--next" aria-label="Next card" onClick={onNext}>
          <Icon name="chevron-right" className="card-view-step-icon" />
        </button>
      )}
      <div
        className={`card-view-art ${cardFlipSurfaceClass(flipped, face.turns)}`}
        aria-busy={!ready && !problem ? true : undefined}
      >
        {source && source !== failedPicture ? (
          <img
            key={source}
            src={source}
            alt={
              lot
                ? `${lot.cardName} ${(lot.setCode ?? first?.setCode ?? "").toUpperCase()} ${lot.collectorNumber ?? first?.collectorNumber ?? ""}`.trim()
                : `${heading} ${first!.setCode.toUpperCase()} ${first!.collectorNumber}`
            }
            onError={() => setFailedPicture(source)}
          />
        ) : (
          (lotMode || ready) && (
            <span className="card-view-no-picture">{source ? "Picture unavailable" : "No picture"}</span>
          )
        )}
        {source && source !== failedPicture && <FinishOverlay finish={finish} />}
        {canFlip && (
          <CardFlipButton
            flipped={flipped}
            onFlip={() => setFace((current) => ({ ...current, flipped: !flipped, turns: current.turns + 1 }))}
          />
        )}
        {source && source !== failedPicture && <LowResMark status={picture?.status} />}
      </div>
      <div className="card-view-body" ref={box}>
        {!lotMode && !ready && !problem && <p role="status">Loading…</p>}
        {!lotMode && !ready && problem && (
          <div role="alert">
            <p>
              {problem === "missing"
                ? "This link points to a card that is not in the card database."
                : "This card could not be opened."}
            </p>
            {problem === "failed" && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  // The button goes away while the read runs, so the close button takes the focus.
                  focusFirstIn(box.current?.closest("dialog") ?? null);
                  setCardProblem(null);
                  setExact((current) => (current?.problem ? null : current));
                  setAttempt((current) => current + 1);
                }}
              >
                Retry
              </button>
            )}
          </div>
        )}
        {lotMode &&
          !lotReady &&
          (lotPending ? (
            <p role="status">Loading…</p>
          ) : (
            <p className="card-view-unavailable">Card details are not available.</p>
          ))}
        {(lotMode || (ready && (oracleId || tokenMode))) && (
          <>
            <div className={`card-view-info${lotMode ? " card-view-info--lot" : ""}`}>
              {(!lotMode || lotReady) && (
                <>
                  {shownFaces[0] && (
                    <p className="card-view-type">
                      {shownFaces[0].typeLine}
                      {faceStat(shownFaces[0]) && <b>{faceStat(shownFaces[0])}</b>}
                    </p>
                  )}
                  <div className="card-view-rules" role="region" aria-label="Rules text">
                    {shownFaces.map((item, index) => {
                      const { rules, flavor } = faceText(item);
                      return (
                        <div key={item.faceIndex}>
                          {index > 0 && (
                            <p className="card-view-second-face">
                              <b>{item.name}</b> {item.manaCost && <ManaCost cost={item.manaCost} />} {item.typeLine}{" "}
                              {faceStat(item) && <b>{faceStat(item)}</b>}
                            </p>
                          )}
                          {rules && <RulesText text={rules} />}
                          {flavor && (
                            <p className="card-view-flavor">
                              <FlavorText text={flavor} />
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
              <div className="card-view-facts">
                {lot ? (
                  <>
                    <div className="card-view-printing">
                      <SetIcon
                        setCode={lot.setCode ?? first?.setCode}
                        rarity={lot.rarity ?? (first as Variant | undefined)?.rarity}
                      />
                      <span className="card-view-set">
                        {lot.setName ??
                          (first as Variant | undefined)?.setName ??
                          (lot.setCode ?? first?.setCode)?.toUpperCase() ??
                          "Set unknown"}
                      </span>
                      <span className="card-view-number">
                        {(lot.collectorNumber ?? first?.collectorNumber)
                          ? `#${lot.collectorNumber ?? first?.collectorNumber}`
                          : "Number unknown"}
                        {` · ${finishLabel(lot.finish)} · ${lot.language ? languageName(lot.language) : "Language unknown"}`}
                      </span>
                      <CardVersionTags facts={first ?? {}} />
                      <strong className={priceUnavailable ? "card-view-no-price" : undefined}>
                        {lot.price || "No price"}
                      </strong>
                    </div>
                    {lotReady && shown?.printingId && <PriceTrend printingId={shown.printingId} finish={lot.finish} />}
                    {lot.facts}
                  </>
                ) : (
                  first && (
                    <div className="card-view-printing">
                      <SetIcon setCode={first.setCode} rarity={(first as Variant).rarity} />
                      <span className="card-view-set">{first.setName ?? first.setCode.toUpperCase()}</span>
                      <span className="card-view-number">
                        #{first.collectorNumber}
                        {variants.length === 1 && ` · ${finishLabel(finish)}`}
                      </span>
                      <CardVersionTags facts={first} />
                      {variants.length > 1 && !tokenMode && (
                        <span className="card-view-finishes" role="group" aria-label="Finish">
                          {variants.map((variant) => (
                            <button
                              key={variant.finish}
                              type="button"
                              aria-pressed={variant.finish === finish}
                              onClick={() => {
                                if (variant.finish)
                                  setChosenFinish({ printingId: variant.printingId, finish: variant.finish });
                              }}
                            >
                              {finishLabel(variant.finish)}
                            </button>
                          ))}
                        </span>
                      )}
                      {languages.length > 1 && (
                        <select
                          aria-label="Language"
                          value={shown?.printingId}
                          onChange={(event) => onShowPrinting(oracleId ?? "", event.currentTarget.value)}
                        >
                          {languages.map((item) => (
                            <option key={item.printingId} value={item.printingId}>
                              {languageName(item.language)}
                            </option>
                          ))}
                        </select>
                      )}
                      <strong className={price ? undefined : "card-view-no-price"}>{price || "No price"}</strong>
                    </div>
                  )
                )}
                {!lotMode && first && shown?.printingId && <PriceTrend printingId={shown.printingId} finish={finish} />}
                {!lotMode && printingMissing && (
                  <p className="card-view-owned" role="status">
                    The linked printing was not found.
                  </p>
                )}
                {copies === null && <p className="card-view-owned">Your copies could not be read.</p>}
                {ownedTotal > 0 && (
                  <p className="card-view-owned">
                    <span>Owned {ownedTotal.toLocaleString()}</span>
                    {[...holders.values()].map((holder) => (
                      <a key={holder.hash} href={holder.hash}>
                        {holder.name} <b>{holder.quantity.toLocaleString()}</b>
                      </a>
                    ))}
                  </p>
                )}
              </div>
              <div className="card-view-actions" ref={actionsRef}>
                {actions({
                  cardName: lot ? lot.cardName : cardName,
                  oracleId: oracleId ?? "",
                  printingId: shown?.printingId ?? (lotMode ? printingId : undefined),
                  finish,
                  setCode: lot?.setCode ?? first?.setCode,
                  collectorNumber: lot?.collectorNumber ?? first?.collectorNumber,
                  language: lot?.language ?? first?.language,
                  refusal,
                  option: variants.length
                    ? asOption(variants.find((variant) => variant.finish === finish) ?? variants[0]!)
                    : undefined,
                  inRow,
                  hasChoices: !single || (!tokenMode && (variants.length > 1 || languages.length > 1)),
                })}
              </div>
            </div>
            {!tokenMode && oracleId && (lotMode ? lotReady : ready) && (
              <CardRulings key={oracleId} oracleId={oracleId} />
            )}
            {!lotMode && ready && (oracleId || tokenMode) && !single && (
              <section className="card-view-printings" aria-label="Printings">
                <header>
                  <button
                    type="button"
                    className="card-view-printings-toggle"
                    aria-expanded={printingsView.open}
                    onClick={() => changePrintingsView({ open: !printingsView.open })}
                  >
                    <b>Printings</b> {sheets.length.toLocaleString()}
                    {sheets.length < printingTotal &&
                      ` · ${(printingTotal - sheets.length).toLocaleString()} only in other languages`}
                  </button>
                  {printingsView.open && (
                    <div className="directory-sort card-view-printings-tools">
                      {sheets.length > 12 && (
                        <input
                          type="search"
                          aria-label="Filter printings"
                          placeholder="Set, number, finish"
                          value={face.query}
                          onChange={(event) => {
                            const query = event.currentTarget.value;
                            setFace((current) => ({ ...current, query }));
                          }}
                        />
                      )}
                      <select
                        aria-label="Printing size"
                        value={printingsView.size}
                        onChange={(event) => changePrintingsView({ size: event.currentTarget.value as PrintingSize })}
                      >
                        {printingSizes.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Sort printings"
                        value={sort}
                        onChange={(event) => setSort(event.currentTarget.value as PrintingSort)}
                      >
                        {printingSorts.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </header>
                {printingsView.open && tilesReady && (
                  <PrintingGrid
                    key={cardKey}
                    className={`card-view-grid card-view-grid--${printingsView.size}`}
                    groups={matching}
                    query={`${sort}:${face.query}`}
                    currentPrintingId={sheet?.printingId}
                    scrollRoot={box}
                    empty={matching.length === 0 && <p>No printing matches.</p>}
                    renderTile={(group, tilePicture, failed) => {
                      const option = group.variants[0]!;
                      const current = group.printingId === sheet?.printingId;
                      const copiesHere = ownedOf(group.printingId);
                      const inDeckHere = inDeckOf(group);
                      const ownedChip = copiesHere > 0 && (
                        <span className="card-view-chip">{copiesHere.toLocaleString()}</span>
                      );
                      return (
                        <div className="card-view-tile">
                          <button
                            type="button"
                            aria-pressed={current}
                            aria-label={`${option.setName ?? option.setCode.toUpperCase()} #${option.collectorNumber}${
                              tokenMode && option.language !== "en" ? `, ${languageName(option.language)}` : ""
                            }${copiesHere ? `, ${copiesHere.toLocaleString()} owned` : ""}${
                              inDeckHere ? `, ${inDeckHere.toLocaleString()} in deck` : ""
                            }`}
                            onClick={() => {
                              // A foil row looks at foils, and a filter such as "etched" shows the finish it found.
                              const wanted = row && requestedOrPreferredFinish(group.variants, row.finish);
                              if (wanted) setChosenFinish({ printingId: group.printingId, finish: wanted });
                              onShowPrinting(oracleId ?? "", group.printingId);
                            }}
                          >
                            {tilePicture?.img ??
                              (failed ? (
                                <span
                                  className="card-view-no-picture"
                                  role="img"
                                  aria-label={`${option.canonicalName} image unavailable; not cached locally`}
                                >
                                  <MissingPicture reason="not-downloaded" />
                                </span>
                              ) : (
                                <span className="card-view-no-picture">No picture</span>
                              ))}
                            {inDeckHere > 0 ? (
                              <span className="card-view-chips">
                                {ownedChip}
                                <span className="card-view-chip card-view-chip--deck">
                                  {inDeckHere.toLocaleString()} in deck
                                </span>
                              </span>
                            ) : (
                              ownedChip
                            )}
                          </button>
                          <span className="card-view-caption">
                            <b>{option.setCode.toUpperCase()}</b>{" "}
                            <span>
                              #{option.collectorNumber}
                              {tokenMode && option.language !== "en" && ` · ${languageName(option.language)}`}
                            </span>
                            <em>{priceText(tileVariantFor(group))}</em>
                          </span>
                          <CardVersionTags facts={option} />
                        </div>
                      );
                    }}
                  />
                )}
              </section>
            )}
          </>
        )}
      </div>
    </SheetDialog>
  );
}
