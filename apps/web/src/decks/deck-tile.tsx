import { type DeckSummary, deckFormatLabels } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { localImageSource } from "../image-source.js";
import { MANA_COLOR_NAMES, ManaSymbol } from "../mana-symbols.js";
import { cardCropClass } from "../shared/card-crop.js";
import { Icon } from "../shared/icons.js";
import { MissingPicture } from "../shared/missing-picture.js";
import { needsValidation } from "./needs-validation.js";
import { type ArtRef, deckArtKey, fetchDeckArtOptions, findDeckArtOption } from "./deck-artwork.js";

/** The Commander pips shared by the Decks tab, the Collections registered list and the deck image editor. */
export function CommanderColors({ deck }: { deck: Pick<DeckSummary, "commanderColors" | "commanderColorState"> }) {
  const explicitUnknown =
    deck.commanderColorState === "unknown" ||
    deck.commanderColorState === "partial" ||
    deck.commanderColorState === "none";
  const label =
    deck.commanderColorState === "none"
      ? "Commander not set"
      : deck.commanderColorState === "unknown"
        ? "Commander color identity unknown"
        : `${deck.commanderColors.map((color) => MANA_COLOR_NAMES[color]).join(", ") || "Colorless"}${deck.commanderColorState === "partial" ? "; another commander is unknown" : ""}`;
  return (
    <span className="commander-colors" role="img" aria-label={label} title={label}>
      {deck.commanderColors.length === 0 && deck.commanderColorState === "known" && (
        <span className="deck-mana-symbol deck-mana-symbol--C" aria-hidden="true">
          <ManaSymbol color="C" />
        </span>
      )}
      {deck.commanderColors.map((color) => (
        <span key={color} className={`deck-mana-symbol deck-mana-symbol--${color}`} aria-hidden="true">
          <ManaSymbol color={color} />
        </span>
      ))}
      {explicitUnknown && (
        <span className="deck-mana-unknown" aria-hidden="true">
          ?
        </span>
      )}
    </span>
  );
}

/** The saved-deck artwork picture shared by deck tiles and the Home deck list. */
export function DeckArtwork({
  deck,
}: {
  deck: Pick<DeckSummary, "deckId" | "versionId" | "artwork" | "artworkTypeLine">;
}) {
  // The source string is the artwork identity. A refreshed deck object with the
  // same printing/face must not reset a failed image or repeat the legacy read.
  const serverArt = deck.artwork ? localImageSource(deck.artwork.printingId, deck.artwork.faceIndex, "normal") : "";
  const [art, setArt] = useState(serverArt);
  const [failedArt, setFailedArt] = useState("");
  const crop = art === serverArt ? cardCropClass(deck.artworkTypeLine) : "";

  useEffect(() => {
    let cancelled = false;
    if (serverArt) {
      setArt(serverArt);
      return;
    }
    setArt("");
    let stored: string | null;
    try {
      stored = window.localStorage.getItem(deckArtKey(deck.deckId));
    } catch {
      return;
    }
    if (!stored) return;
    void (async () => {
      try {
        const ref = JSON.parse(stored) as ArtRef;
        const option = findDeckArtOption(await fetchDeckArtOptions(deck.deckId, deck.versionId), ref);
        if (!cancelled && option) setArt(localImageSource(option.printingId, option.faceIndex, "normal"));
      } catch {
        /* A legacy value that no longer resolves leaves the tile plain. */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [deck.deckId, deck.versionId, serverArt]);

  return (
    <>
      {art && (
        <img
          key={art}
          className={crop ? `deck-tile-art ${crop}` : "deck-tile-art"}
          src={art}
          alt=""
          draggable={false}
          onError={() => setFailedArt(art)}
          onLoad={() => setFailedArt((failed) => (failed === art ? "" : failed))}
        />
      )}
      {art && failedArt === art && (
        <span className="deck-tile-art-status">
          <MissingPicture reason="not-downloaded" />
        </span>
      )}
    </>
  );
}

/**
 * The same artwork, title, board label and Commander pips on every saved-deck
 * tile. Server-persisted artwork wins; a legacy local-storage ref resolves to
 * its exact printing while that face is eligible in the active deck.
 */
export function DeckTileBody({ deck }: { deck: DeckSummary }) {
  return (
    <>
      <DeckArtwork deck={deck} />
      <span className="deck-tile-copy">
        <strong>
          <span className="deck-tile-title">{deck.title}</span>
        </strong>
        <span className="deck-tile-meta">
          {deck.format === "no-format"
            ? "No format"
            : `${deckFormatLabels[deck.format ?? "commander-paper-multiplayer"]} deck`}
          {needsValidation({
            format: deck.format,
            playableQuantity: deck.playableQuantity,
            hasCommander: deck.commanderColorState !== "none",
            validated: deck.validation?.versionId === deck.versionId,
          }) && (
            <span className="deck-tile-validation">
              <Icon name="warning" className="ui-icon--label" /> Needs validation
            </span>
          )}
        </span>
      </span>
      {deck.format !== "modern-paper" && <CommanderColors deck={deck} />}
    </>
  );
}
