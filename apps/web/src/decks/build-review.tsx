import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { localImageSource } from "../image-source.js";
import { CopyCardListButton } from "../shared/copy-card-list.js";
import { Icon } from "../shared/icons.js";

/** `smallImage` is true only when that exact face has a cached small scan; otherwise request normal. */
export type ReviewArt = { printingId: string; faceIndex: number; smallImage?: boolean };
export type ReviewLine = {
  key: string;
  name: string;
  detail: string;
  quantity: number;
  art?: ReviewArt;
};
export type ReviewGroup = {
  key: string;
  title: string;
  /** Small tag after the title, like ManaBox's "Binder". */
  badge?: string;
  kind: "source" | "missing";
  lines: ReviewLine[];
  note?: string;
};

const count = (lines: ReviewLine[]) => lines.reduce((sum, line) => sum + line.quantity, 0);
export const cardsLabel = (value: number) => `${value} ${value === 1 ? "card" : "cards"}`;

/** Build and Update share the deck-screen takeover and keyboard entry point. */
export function BuildReviewScreen({
  title = "Build",
  busy,
  onClose,
  children,
}: {
  title?: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const backSlot = document.getElementById("build-review-back-slot");
  useEffect(() => {
    back.current?.focus();
  }, [backSlot]);
  const backButton = (
    <button
      ref={back}
      type="button"
      className="back-to-directory"
      aria-label="Back to the decklist"
      title="Back to the decklist"
      disabled={busy}
      onClick={onClose}
    >
      <Icon name="back" className="back-arrow-icon" />
    </button>
  );
  return (
    <section
      tabIndex={-1}
      className="build-review-screen"
      aria-label={title}
      aria-busy={busy || undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) onClose();
      }}
    >
      {backSlot ? createPortal(backButton, backSlot) : backButton}
      {children}
    </section>
  );
}

/** A small card picture from the local image cache; a quiet placeholder when none is known or it fails to load. */
function Thumbnail({ art }: { art?: ReviewArt }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="deck-entry-thumbnail build-review-thumb" aria-hidden="true">
      {art && !failed && (
        <img
          src={localImageSource(art.printingId, art.faceIndex, art.smallImage ? "small" : "normal")}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

/** Expandable source and missing groups with each card's quantity. */
export function BuildReview({ groups }: { groups: ReviewGroup[] }) {
  return (
    <div className="build-review deck-content--list">
      {groups.map((group) => (
        <details key={group.key} className={`build-review-group build-review-group--${group.kind}`} open>
          <summary>
            <span className="build-review-title">
              <strong>
                {group.kind === "missing" && <Icon name="warning" className="ui-icon--label" />} {group.title}
              </strong>
              {group.badge && <span className="build-review-badge">{group.badge}</span>}
            </span>
            <span className="build-review-count">{cardsLabel(count(group.lines))}</span>
          </summary>
          {group.note && <p className="build-review-note">{group.note}</p>}
          {group.kind === "missing" && (
            <CopyCardListButton
              lines={group.lines.map(({ name, quantity }) => ({ name, quantity }))}
              label="Copy missing cards"
            />
          )}
          <ul>
            {group.lines.map((line) => (
              <li key={line.key}>
                <Thumbnail art={line.art} />
                <span className="build-review-card">
                  <strong>{line.name}</strong>
                  <span>{line.detail}</span>
                </span>
                <span className="build-review-quantity">{line.quantity}</span>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}
