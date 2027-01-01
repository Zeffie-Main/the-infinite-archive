import type { CSSProperties } from "react";
import { useState } from "react";
import { setSymbolUrl } from "../set-symbols.js";
import { Icon } from "../shared/icons.js";
import type { CollectionItem, Variant } from "../shared/types.js";

export function SetIcon({
  setCode,
  rarity,
}: {
  setCode?: string;
  rarity?: Variant["rarity"] | CollectionItem["rarity"];
}) {
  const [loadedUrl, setLoadedUrl] = useState("");
  const [failedUrl, setFailedUrl] = useState("");
  const url = setCode ? setSymbolUrl(setCode) : "";
  if (!setCode)
    return (
      <span className="set-icon set-icon--fallback" role="img" aria-label="Set icon unavailable">
        <Icon name="card" />
      </span>
    );
  const knownRarity =
    typeof rarity === "object" && rarity && "state" in rarity && rarity.state === "known" ? rarity.value : rarity;
  const rarityClass = knownRarity ? `set-icon--${knownRarity}` : `set-icon--unknown`;
  const style = { "--set-icon-uri": `url(${url})` } as CSSProperties;
  return (
    <span
      className="set-icon-wrap"
      role="img"
      aria-label={
        failedUrl === url
          ? `${setCode.toUpperCase()} set icon unavailable`
          : `${setCode.toUpperCase()} set icon${knownRarity ? `, ${knownRarity} rarity` : ", rarity unknown"}`
      }
    >
      {loadedUrl === url && failedUrl !== url ? (
        <span className={`set-icon ${rarityClass}`} style={style} aria-hidden="true" />
      ) : (
        <span className="set-icon set-icon--fallback" aria-hidden="true">
          <Icon name="card" />
        </span>
      )}
      <img
        className="set-icon-loader"
        src={url}
        alt=""
        loading="eager"
        onLoad={() => setLoadedUrl(url)}
        onError={() => setFailedUrl(url)}
      />
    </span>
  );
}
