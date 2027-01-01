import { Icon } from "../shared/icons.js";
import "./deck-box-menu.css";

/** Small top-right ⋮ trigger on a deck box; it opens the same shared menu as the box's right-click. */
export function DeckBoxMenu({
  title,
  registered = false,
  registeredId,
  menuId,
  expanded,
  onOpen,
  onSurface = false,
}: {
  title: string;
  registered?: boolean;
  registeredId?: string;
  menuId: string;
  expanded: boolean;
  /** The deck library opens its one shared menu for this deck; `focusLast` lands ArrowUp on the last item. */
  onOpen: (trigger: HTMLButtonElement, focusLast: boolean) => void;
  /** On a plain panel rather than cover art, so the light theme keeps the page's dark icon tokens. */
  onSurface?: boolean;
}) {
  return (
    <div className={`deck-box-menu${onSurface ? " deck-box-menu--on-surface" : ""}`}>
      <button
        type="button"
        className="deck-box-menu__trigger"
        aria-label={`${title} options`}
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-controls={expanded ? menuId : undefined}
        onClick={(event) => onOpen(event.currentTarget, false)}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
            event.preventDefault();
            onOpen(event.currentTarget, false);
            return;
          }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          onOpen(event.currentTarget, event.key === "ArrowUp");
        }}
      >
        <Icon name="dots" className="ui-icon--button" />
      </button>
      {registered && (
        <span
          id={registeredId}
          className="deck-box-menu__registered"
          role="img"
          aria-label="Registered in the collection"
        >
          <Icon name="collection" />
        </span>
      )}
    </div>
  );
}
