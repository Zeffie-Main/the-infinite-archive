import { HoverTip } from "./hover-tip.js";
import type { ImageReference } from "./types.js";

/** The small gold "!" on a large card picture that has no sharp scan; an unknown status shows nothing. */
export function LowResMark({ status }: { status: ImageReference["status"] | undefined }) {
  if (status !== "lowres" && status !== "placeholder") return null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only keeps the mark's click from the card under it.
    // biome-ignore lint/a11y/useKeyWithClickEvents: the button inside owns the keys.
    <span className="low-res-mark" onClick={(event) => event.stopPropagation()}>
      <HoverTip
        trigger="!"
        label="Low-resolution picture"
        className="low-res-mark-tip"
        triggerClassName="low-res-mark-button"
        hoverTarget="self"
      >
        Low-resolution picture. Scryfall has no sharper scan of this printing yet.
      </HoverTip>
    </span>
  );
}
