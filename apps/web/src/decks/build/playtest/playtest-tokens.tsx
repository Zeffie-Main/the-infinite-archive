import type { DeckTokenCard } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { localImageSource } from "../../../image-source.js";
import { SheetActions, SheetDialog } from "../../../shared/sheet.js";
import { isTokenRelation } from "../build-tokens-section.js";
import { PlaytestTokenFace } from "./playtest-card.js";
import type { TokenColor, TokenFace } from "./playtest-state.js";

const colorOptions: { value: TokenColor; label: string }[] = [
  { value: "colorless", label: "Colorless" },
  { value: "white", label: "White" },
  { value: "blue", label: "Blue" },
  { value: "black", label: "Black" },
  { value: "red", label: "Red" },
  { value: "green", label: "Green" },
  { value: "multicolor", label: "Multicolor" },
];

export type TokenDialogStatus = "loading" | "error" | "ready";

function deckTokenFace(token: DeckTokenCard): TokenFace {
  return {
    image: token.image ? localImageSource(token.image.printingId, token.image.faceIndex, "normal") : undefined,
    typeLine: token.typeLine,
  };
}

export function PlaytestTokenDialog({
  status,
  tokens,
  onCreate,
  onClose,
}: {
  status: TokenDialogStatus;
  tokens: readonly DeckTokenCard[];
  onCreate: (name: string, face: TokenFace) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [power, setPower] = useState("");
  const [toughness, setToughness] = useState("");
  const [color, setColor] = useState<TokenColor>("colorless");
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const nameInput = useRef<HTMLInputElement>(null);
  const firstToken = useRef<HTMLButtonElement>(null);
  const focused = useRef(false);

  const sorted = [...tokens].sort(
    (left, right) =>
      Number(isTokenRelation(right)) - Number(isTokenRelation(left)) ||
      left.name.localeCompare(right.name) ||
      (left.typeLine ?? "").localeCompare(right.typeLine ?? ""),
  );
  const nameCounts = new Map<string, number>();
  for (const token of sorted) nameCounts.set(token.name, (nameCounts.get(token.name) ?? 0) + 1);
  const tokenCount = sorted.length;

  useEffect(() => {
    if (focused.current || status === "loading") return;
    focused.current = true;
    if (status === "ready" && tokenCount > 0) firstToken.current?.focus();
    else nameInput.current?.focus();
  }, [status, tokenCount]);

  const trimmedName = name.trim();
  const hasPower = power.trim() !== "";
  const hasToughness = toughness.trim() !== "";
  const partialStats = hasPower !== hasToughness;
  const canCreate = trimmedName !== "" && !partialStats;

  const create = () => {
    if (!canCreate) return;
    onCreate(trimmedName, {
      power: hasPower ? power.trim() : undefined,
      toughness: hasToughness ? toughness.trim() : undefined,
      color,
    });
  };

  return (
    <SheetDialog title="Create token" className="playtest-token-dialog" onClose={onClose}>
      <section className="playtest-token-section">
        <h3>This deck's tokens</h3>
        {status === "loading" ? (
          <p role="status">Loading tokens…</p>
        ) : status === "error" ? (
          <p role="status">This deck's tokens could not be loaded. You can still make a custom token.</p>
        ) : !sorted.length ? (
          <p role="status">The cards in this deck make no tokens.</p>
        ) : (
          <div className="playtest-token-grid">
            {sorted.map((token, index) => {
              const duplicate = (nameCounts.get(token.name) ?? 0) > 1;
              const label = duplicate && token.typeLine ? `${token.name}, ${token.typeLine}` : token.name;
              const showImage = token.image && !failed.has(token.relatedScryfallId);
              return (
                <button
                  key={token.relatedScryfallId}
                  ref={index === 0 ? firstToken : undefined}
                  type="button"
                  className="playtest-token-pick"
                  aria-label={label}
                  onClick={() => onCreate(token.name, deckTokenFace(token))}
                >
                  {showImage ? (
                    <img
                      src={localImageSource(token.image!.printingId, token.image!.faceIndex, "normal")}
                      alt=""
                      draggable={false}
                      onError={() => setFailed((current) => new Set(current).add(token.relatedScryfallId))}
                    />
                  ) : (
                    <PlaytestTokenFace name={token.name} face={{ typeLine: token.typeLine }} />
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>
      <section className="playtest-token-section">
        <h3>Custom token</h3>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <label className="sheet-field">
            <span>Name</span>
            <input
              ref={nameInput}
              type="text"
              maxLength={60}
              value={name}
              onChange={(event) => setName(event.currentTarget.value.slice(0, 60))}
            />
          </label>
          <div className="playtest-token-pair">
            <label className="sheet-field">
              <span>Power</span>
              <input
                type="text"
                maxLength={4}
                value={power}
                onChange={(event) => setPower(event.currentTarget.value.slice(0, 4))}
              />
            </label>
            <label className="sheet-field">
              <span>Toughness</span>
              <input
                type="text"
                maxLength={4}
                value={toughness}
                onChange={(event) => setToughness(event.currentTarget.value.slice(0, 4))}
              />
            </label>
          </div>
          {partialStats && (
            <p className="playtest-token-hint">Fill in both power and toughness, or leave both empty.</p>
          )}
          <label className="sheet-field">
            <span>Color</span>
            <select value={color} onChange={(event) => setColor(event.currentTarget.value as TokenColor)}>
              {colorOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <SheetActions>
            <button type="button" className="secondary-button" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={!canCreate}>
              Create token
            </button>
          </SheetActions>
        </form>
      </section>
    </SheetDialog>
  );
}
