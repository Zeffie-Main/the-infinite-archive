import type { CSSProperties } from "react";
import { useState } from "react";
import { recordSetSymbol, setSymbolStatus, setSymbolUrl } from "../set-symbols.js";
import { Icon } from "../shared/icons.js";
import type { Variant } from "../shared/types.js";
import { type DeckFact } from "./deck-organization.js";

export function DeckSetIcon({
  setCode,
  rarity,
}: {
  setCode?: string;
  rarity: DeckFact | Variant["rarity"] | undefined;
}) {
  const [, refresh] = useState(0);
  const settle = (status: "loaded" | "failed") => {
    if (!setCode) return;
    recordSetSymbol(setCode, status);
    refresh((value) => value + 1);
  };
  const status = setCode ? setSymbolStatus(setCode) : undefined;
  if (!setCode || status === "failed")
    return (
      <span
        className="set-icon set-icon--fallback deck-set-icon-fallback"
        role="img"
        aria-label={setCode ? `${setCode.toUpperCase()} set symbol unavailable` : "Set symbol unavailable"}
      >
        {setCode ? setCode.slice(0, 3).toUpperCase() : <Icon name="card" />}
      </span>
    );
  const knownRarity = rarity?.state === "known" && typeof rarity.value === "string" ? rarity.value : "unknown";
  const url = setSymbolUrl(setCode);
  const style = { "--set-icon-uri": `url(${url})` } as CSSProperties;
  return (
    <span
      className="deck-set-icon-wrap"
      role="img"
      aria-label={`${setCode.toUpperCase()} set symbol, ${knownRarity} rarity`}
    >
      {status === "loaded" ? (
        <span className={`set-icon set-icon--${knownRarity}`} style={style} aria-hidden="true" />
      ) : (
        <img
          className="deck-set-icon-loader"
          src={url}
          alt=""
          loading="lazy"
          onLoad={(event) => settle(event.currentTarget.naturalWidth > 0 ? "loaded" : "failed")}
          onError={() => settle("failed")}
        />
      )}
    </span>
  );
}
