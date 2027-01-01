import { SheetActions, SheetDialog } from "../../shared/sheet.js";

export type CardKeyCommand = "increase" | "decrease" | "remove" | "help";

const commands: Record<string, CardKeyCommand> = {
  "+": "increase",
  "-": "decrease",
  r: "remove",
  R: "remove",
  "?": "help",
};

/** The command a Build-mode key press asks for, or undefined when the press belongs to something else. */
export function cardKeyCommand(event: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
  target: EventTarget | null;
}): { command: CardKeyCommand; entryId: string } | undefined {
  const command = commands[event.key];
  if (!command || event.ctrlKey || event.altKey || event.metaKey || event.repeat || event.isComposing) return;
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  if (event.target.closest("input, select, textarea, [contenteditable]:not([contenteditable='false'])")) return;
  // An open dialog or menu owns the keyboard.
  if (document.querySelector("dialog:modal, [role='dialog'][aria-modal='true'], [role='menu']")) return;
  const entryId = event.target.closest<HTMLElement>("[data-entry-id]")?.dataset.entryId;
  return entryId ? { command, entryId } : undefined;
}

const keys: readonly (readonly [string, string])[] = [
  ["Ctrl+Shift+,", "Turn Build mode on or off"],
  ["Tab / Shift+Tab", "Move between controls, card menus and panels"],
  ["Enter or Space", "Open card details, or press the focused button"],
  ["Shift+F10", "Open the focused card's actions menu"],
  ["+", "Add one copy of the focused card"],
  ["-", "Remove one copy of the focused card (does nothing at 1 copy)"],
  ["R", "Remove the focused card from the deck"],
  ["Up / Down", "Move through search results or card menu actions"],
  ["Enter in search", "Add the selected printing to the deck"],
  ["Ctrl+Z / Ctrl+Shift+Z", "Undo or redo the last deck change"],
  ["Escape", "Close a menu or dialog; clear chart focus, then leave selection"],
  ["?", "Show this list (with a card focused)"],
];

export function BuildKeyHelp({ onClose }: { onClose: () => void }) {
  return (
    <SheetDialog title="Keyboard shortcuts" className="build-key-help" onClose={onClose}>
      <p className="sheet-subtitle">+, - and R act on the focused card, and never while typing in a field.</p>
      <dl className="build-key-list">
        {keys.map(([key, action]) => (
          <div key={key}>
            <dt>
              <kbd>{key}</kbd>
            </dt>
            <dd>{action}</dd>
          </div>
        ))}
      </dl>
      <SheetActions>
        <button type="button" className="secondary-button" onClick={onClose}>
          Close
        </button>
      </SheetActions>
    </SheetDialog>
  );
}
