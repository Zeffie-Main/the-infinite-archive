import {
  type DeckEntry,
  type DeckTokenCard,
  type DeckTokenRelation,
  type DeckTokensResponse,
  normalizeCatalogName,
} from "@mtg-tool/shared";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { readApiJson } from "../../api/client.js";
import { localImageSource } from "../../image-source.js";
import { DeckContextMenu } from "../deck-context-menu.js";
import { deckTokenNavigationEntries } from "../deck-navigation.js";
import type { DecksScreenProps } from "../deck-screen-types.js";
import { isDeckStatsEntry } from "../deck-stats.js";
import { type SaveTokenPrinting, TokenPrintingDialog } from "../token-printing-picker.js";
import "./build-tokens-section.css";

const TOKENS_SECTION_ID = "build-tokens-section";

export type TokenCardOpen = NonNullable<DecksScreenProps["onOpenCard"]>;
/** DeckEditorView provides the deck's card-open callback so both token surfaces use one expanded view. */
export const TokenCardOpenContext = createContext<TokenCardOpen | undefined>(undefined);

/** Opens the token's own printing through the read-only card reference the expanded view already understands. */
export function openTokenCard(
  token: DeckTokenCard,
  tokens: readonly DeckTokenCard[],
  onOpenCard: TokenCardOpen,
  editable = false,
) {
  if (!token.image) return;
  const sequence = deckTokenNavigationEntries(tokens, editable);
  const index = sequence.findIndex((item) => item.entryId === token.relatedScryfallId);
  if (index < 0) return;
  onOpenCard({ oracleId: token.relatedScryfallId, printingId: token.image.printingId }, sequence, index);
}

/** Reads the tokens the draft's mainboard and commander cards create; a card with an unknown identity contributes nothing (D127). */
export function useDeckTokens(entries: readonly DeckEntry[], enabled = true) {
  const oracleIds = useMemo(
    () =>
      [
        ...new Set(
          entries.flatMap((entry) =>
            isDeckStatsEntry(entry) && entry.identity.state === "known" ? [entry.identity.oracleId] : [],
          ),
        ),
      ]
        .sort()
        .join(","),
    [entries],
  );
  const [result, setResult] = useState<DeckTokenRelation[] | "error">();
  useEffect(() => {
    if (!enabled) return;
    if (!oracleIds) return setResult([]);
    const controller = new AbortController();
    const { signal } = controller;
    // The previous list stays on screen while a draft change reloads.
    void readApiJson<DeckTokensResponse>("/api/cards/deck-tokens", { params: { oracleIds }, signal }).then(
      (response) => {
        if (!signal.aborted) setResult(response.tokens);
      },
      () => {
        if (!signal.aborted) setResult("error");
      },
    );
    return () => controller.abort();
  }, [oracleIds, enabled]);
  return result;
}

/** A Scryfall `token` relation whose type line is not a "Token ..." card is an emblem or game piece. */
export function isTokenRelation(token: DeckTokenCard) {
  return !token.typeLine || /^Token\b/.test(token.typeLine);
}

/** Stored printings win matching identities; explicit replacements retain their creators too. */
export function mergeDeckTokens(stored: readonly DeckTokenCard[], derived: readonly DeckTokenRelation[]) {
  const name = (token: DeckTokenCard) => normalizeCatalogName(token.name.split(" // ")[0] ?? "");
  const typeLine = (token: DeckTokenCard) =>
    (token.typeLine?.split(" // ")[0] ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const derivedByName = new Map<string, DeckTokenCard[]>();
  for (const token of derived) {
    const key = name(token);
    const list = derivedByName.get(key);
    if (list) list.push(token);
    else derivedByName.set(key, [token]);
  }
  const matches = (choice: DeckTokenCard, candidate: DeckTokenCard) => {
    if (choice.relatedScryfallId === candidate.relatedScryfallId || choice.replaces === candidate.relatedScryfallId)
      return true;
    const choiceName = name(choice);
    if (choiceName !== name(candidate)) return false;
    const choiceType = typeLine(choice);
    const candidateType = typeLine(candidate);
    return choiceType && candidateType
      ? choiceType === candidateType
      : (derivedByName.get(choiceName)?.length ?? 0) === 1;
  };
  const derivedById = new Map(derived.map((token) => [token.relatedScryfallId, token]));
  return [
    ...stored.map((token) => {
      const original =
        (token.replaces && derivedById.get(token.replaces)) ||
        derivedById.get(token.relatedScryfallId) ||
        derived.find((candidate) => matches(token, candidate));
      return original?.creators ? { ...token, creators: original.creators } : token;
    }),
    ...derived.filter((token) => !stored.some((choice) => matches(choice, token))),
  ];
}
export function TokenGrid({
  title,
  tokens,
  onOpenCard,
  onSaveToken,
  onPreviewToken,
}: {
  title: string;
  tokens: readonly (DeckTokenCard & { creators?: DeckTokenRelation["creators"] })[];
  onOpenCard?: (token: DeckTokenCard) => void;
  /** Editable decks open the shared printing menu from the tile's context menu. */
  onSaveToken?: SaveTokenPrinting;
  /** The saved deck's list preview rail, shown on hover and keyboard focus. */
  onPreviewToken?: (token: DeckTokenCard | null) => void;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<{ token: DeckTokenCard; x: number; y: number } | null>(null);
  const [picking, setPicking] = useState<DeckTokenCard | null>(null);
  if (!tokens.length) return null;
  const openMenu = (token: DeckTokenCard, x: number, y: number) => {
    // Keep the token at the point where its context menu was requested.
    window.scrollTo({ left: window.scrollX, top: window.scrollY, behavior: "instant" });
    setMenu({ token, x, y });
  };
  return (
    <>
      <h3>{title}</h3>
      <ul className="build-tokens-grid">
        {tokens.map((token) => {
          const imageKey = token.image ? `${token.image.printingId}:${token.image.faceIndex}` : "";
          const source =
            token.image && !failed.has(imageKey)
              ? localImageSource(token.image.printingId, token.image.faceIndex, "normal")
              : undefined;
          const face = source ? (
            <img
              className="build-token-face"
              src={source}
              alt={token.name}
              loading="lazy"
              draggable={false}
              onError={() => setFailed((current) => new Set(current).add(imageKey))}
            />
          ) : (
            <span className="build-token-face build-token-placeholder">{token.name}</span>
          );
          return (
            <li
              key={token.relatedScryfallId}
              className="build-token"
              data-token-id={token.relatedScryfallId}
              onMouseEnter={onPreviewToken ? () => onPreviewToken(token) : undefined}
              onMouseLeave={onPreviewToken ? () => onPreviewToken(null) : undefined}
              onContextMenu={
                onSaveToken
                  ? (event) => {
                      event.preventDefault();
                      openMenu(token, event.clientX, event.clientY);
                    }
                  : undefined
              }
            >
              {token.image && onOpenCard ? (
                <button
                  type="button"
                  className="build-token-open"
                  aria-label={`View ${token.name} card details`}
                  onClick={() => onOpenCard(token)}
                  onFocus={onPreviewToken ? () => onPreviewToken(token) : undefined}
                  onKeyDown={
                    onSaveToken
                      ? (event) => {
                          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                          event.preventDefault();
                          const rect = event.currentTarget.getBoundingClientRect();
                          openMenu(token, rect.left + 12, rect.top + 12);
                        }
                      : undefined
                  }
                >
                  {face}
                </button>
              ) : (
                face
              )}
              {token.typeLine && <small>{token.typeLine}</small>}
              {token.creators && (
                <details>
                  <summary>
                    Made by {token.creators.length} {token.creators.length === 1 ? "card" : "cards"}
                  </summary>
                  <ul>
                    {token.creators.map((creator) => (
                      <li key={creator.oracleId}>{creator.name}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      {menu && (
        <DeckContextMenu
          entry={{ entryId: menu.token.relatedScryfallId, name: menu.token.name }}
          x={menu.x}
          y={menu.y}
          rowSelector={`[data-token-id="${menu.token.relatedScryfallId}"] button`}
          onChangePrinting={() => {
            const token = menu.token;
            setMenu(null);
            setPicking(token);
          }}
          onClose={() => setMenu(null)}
        />
      )}
      {picking && onSaveToken && (
        <TokenPrintingDialog
          token={picking}
          currentPrintingId={picking.image?.printingId}
          onSave={onSaveToken}
          onClose={() => setPicking(null)}
        />
      )}
    </>
  );
}

export function BuildTokensSection({
  entries,
  tokens: storedTokens = [],
  onSaveToken,
}: {
  entries: readonly DeckEntry[];
  tokens?: readonly DeckTokenCard[];
  onSaveToken?: SaveTokenPrinting;
}) {
  const result = useDeckTokens(entries);
  const onOpenCard = useContext(TokenCardOpenContext);
  const hasCards = entries.some(isDeckStatsEntry);
  const list =
    result === "error"
      ? storedTokens.length
        ? [...storedTokens]
        : undefined
      : result
        ? mergeDeckTokens(storedTokens, result)
        : storedTokens.length
          ? [...storedTokens]
          : undefined;
  const openToken =
    onOpenCard && list
      ? (token: DeckTokenCard) => openTokenCard(token, list, onOpenCard, Boolean(onSaveToken))
      : undefined;
  return (
    <section id={TOKENS_SECTION_ID} className="build-tokens-section" aria-labelledby="build-tokens-title">
      <h2 id="build-tokens-title">Tokens and extras</h2>
      {result === "error" && !storedTokens.length ? (
        <p role="status">Could not load tokens and extras</p>
      ) : !list ? (
        <p role="status">Loading tokens and extras…</p>
      ) : !list.length ? (
        <p className="build-tokens-empty">
          {hasCards ? "No tokens or extras for these cards." : "No cards yet. Tokens and extras show as you add cards."}
        </p>
      ) : (
        <>
          <TokenGrid
            title="Tokens"
            tokens={list.filter(isTokenRelation)}
            onOpenCard={openToken}
            onSaveToken={onSaveToken}
          />
          <TokenGrid
            title="Extras"
            tokens={list.filter((token) => !isTokenRelation(token))}
            onOpenCard={openToken}
            onSaveToken={onSaveToken}
          />
        </>
      )}
    </section>
  );
}
