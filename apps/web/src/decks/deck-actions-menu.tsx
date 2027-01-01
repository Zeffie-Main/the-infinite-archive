import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "../shared/icons.js";

export type DeckAction = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
};

type PendingFocus = "first" | "last";

export function DeckActionsMenu({
  editAction,
  importAction,
  duplicateAction,
  exportAction,
  deleteAction,
}: {
  editAction?: DeckAction;
  importAction: DeckAction;
  duplicateAction?: DeckAction;
  exportAction?: DeckAction;
  deleteAction?: DeckAction;
}) {
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const menuId = `${baseId}-menu`;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocus = useRef<PendingFocus | null>(null);

  const actions = [
    ...(editAction ? [{ ...editAction, id: "edit" }] : []),
    { ...importAction, id: "import" },
    ...(duplicateAction ? [{ ...duplicateAction, id: "duplicate" }] : []),
    ...(exportAction ? [{ ...exportAction, id: "export" }] : []),
    ...(deleteAction ? [{ ...deleteAction, id: "delete" }] : []),
  ];

  const closeMenu = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) trigger.current?.focus();
    setOpen(false);
  }, []);

  const focusItem = (index: number) => {
    setActiveIndex(index);
    itemRefs.current[index]?.focus();
  };

  const showMenu = (focus: PendingFocus) => {
    pendingFocus.current = focus;
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open || !pendingFocus.current) return;
    const index = pendingFocus.current === "last" ? actions.length - 1 : 0;
    pendingFocus.current = null;
    focusItem(index);
  }, [actions.length, open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (wrapper.current?.contains(event.target)) return;
      closeMenu(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [closeMenu, open]);

  const activate = (action: DeckAction) => {
    if (action.disabled) return;
    // Dialogs capture the opener on mount; land on the trigger, not the doomed item.
    trigger.current?.focus();
    setOpen(false);
    action.onSelect();
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const lastIndex = actions.length - 1;
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
    } else if (event.key === "Tab") {
      setOpen(false);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (lastIndex < 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      focusItem((activeIndex + delta + actions.length) % actions.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusItem(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusItem(lastIndex);
    }
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!open) {
      showMenu(event.key === "ArrowUp" ? "last" : "first");
    } else {
      focusItem(event.key === "ArrowUp" ? actions.length - 1 : 0);
    }
  };

  return (
    <div className="deck-actions-menu" ref={wrapper}>
      <button
        ref={trigger}
        id={triggerId}
        type="button"
        className="secondary-button deck-actions-trigger"
        aria-label="Deck actions"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => (open ? closeMenu(true) : showMenu("first"))}
        onKeyDown={onTriggerKeyDown}
      >
        <Icon name="dots" className="ui-icon--button" />
      </button>
      {open && (
        <div
          className="deck-actions-menu__list"
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          onKeyDown={onMenuKeyDown}
        >
          {actions.map((action, index) => (
            <Fragment key={action.id}>
              {action.danger && <div role="separator" className="deck-actions-menu__separator" />}
              <button
                ref={(element) => {
                  itemRefs.current[index] = element;
                }}
                type="button"
                role="menuitem"
                className={`deck-actions-menu__item${action.danger ? " deck-actions-menu__item--danger" : ""}`}
                tabIndex={index === activeIndex ? 0 : -1}
                aria-disabled={action.disabled || undefined}
                title={action.title}
                onFocus={() => setActiveIndex(index)}
                onClick={() => activate(action)}
              >
                {action.label}
              </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
