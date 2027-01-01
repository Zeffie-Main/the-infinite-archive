import type { DeckEntry, DeckTokenCard } from "@mtg-tool/shared";
import { createContext, useContext, useState } from "react";
import {
  mergeDeckTokens,
  TokenCardOpenContext,
  TokenGrid,
  isTokenRelation,
  openTokenCard,
  useDeckTokens,
} from "./build/build-tokens-section.js";
import type { SaveTokenPrinting } from "./deck-screen-types.js";
import "./deck-tokens-block.css";

export const DeckTokensReadyContext = createContext(true);

export function DeckTokensBlock({
  entries,
  tokens: storedTokens = [],
  onSaveToken,
  onPreviewToken,
}: {
  entries: readonly DeckEntry[];
  tokens?: readonly DeckTokenCard[];
  /** Saved deck or Build draft: choosing a printing edits the active document. */
  onSaveToken?: SaveTokenPrinting;
  /** The saved deck's list preview rail, shown on hover and keyboard focus. */
  onPreviewToken?: (token: DeckTokenCard | null) => void;
}) {
  const ready = useContext(DeckTokensReadyContext);
  const derived = useDeckTokens(entries, ready);
  const tokens: readonly DeckTokenCard[] | "error" | undefined =
    derived === "error"
      ? storedTokens.length
        ? storedTokens
        : "error"
      : derived
        ? mergeDeckTokens(storedTokens, derived)
        : storedTokens.length
          ? storedTokens
          : undefined;
  return <TokensAndExtrasBlock tokens={tokens} onSaveToken={onSaveToken} onPreviewToken={onPreviewToken} />;
}

/** The collapsed-by-default display shared by saved decks, Build and Explore. */
export function TokensAndExtrasBlock({
  tokens,
  onSaveToken,
  onPreviewToken,
}: {
  tokens: readonly DeckTokenCard[] | "error" | undefined;
  onSaveToken?: SaveTokenPrinting;
  onPreviewToken?: (token: DeckTokenCard | null) => void;
}) {
  const onOpenCard = useContext(TokenCardOpenContext);
  const [open, setOpen] = useState(false);
  if (tokens === "error") return <p role="status">Could not load tokens and extras</p>;
  if (!tokens?.length) return null;
  return (
    <section className="deck-tokens-block">
      <h2>
        <button
          className="secondary-button deck-tokens-toggle"
          type="button"
          aria-expanded={open}
          aria-controls="deck-tokens-block-body"
          onClick={() => setOpen((current) => !current)}
        >
          Tokens and extras ({tokens.length})
        </button>
      </h2>
      {open && (
        <div id="deck-tokens-block-body">
          <TokenGrid
            title="Tokens"
            tokens={tokens.filter(isTokenRelation)}
            onOpenCard={onOpenCard && ((token) => openTokenCard(token, tokens, onOpenCard, Boolean(onSaveToken)))}
            onSaveToken={onSaveToken}
            onPreviewToken={onPreviewToken}
          />
          <TokenGrid
            title="Extras"
            tokens={tokens.filter((token) => !isTokenRelation(token))}
            onOpenCard={onOpenCard && ((token) => openTokenCard(token, tokens, onOpenCard, Boolean(onSaveToken)))}
            onSaveToken={onSaveToken}
            onPreviewToken={onPreviewToken}
          />
        </div>
      )}
    </section>
  );
}
