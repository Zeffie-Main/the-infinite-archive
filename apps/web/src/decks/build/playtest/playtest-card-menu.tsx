import { useState } from "react";
import { ContextMenu, type ContextMenuAction } from "../../../shared/context-menu.js";
import { SheetActions, SheetDialog } from "../../../shared/sheet.js";
import type { Action, BatchAction, PlayCard, Zone } from "./playtest-state.js";

export const zoneLabels: Record<Zone, string> = {
  hand: "Hand",
  battlefield: "Battlefield",
  library: "Library",
  graveyard: "Graveyard",
  exile: "Exile",
  command: "Command zone",
};

const destinations = ["hand", "graveyard", "exile", "command"] as const;
const destinationHints: Partial<Record<Zone, string>> = { hand: "H", graveyard: "G", exile: "E" };

export interface PlaytestMenu {
  card: PlayCard;
  zone: Zone;
  at: { x: number; y: number };
}

function once(actions: BatchAction[]): Action {
  return actions.length === 1 ? actions[0]! : { type: "batch", actions };
}

export function PlaytestCardMenu({
  card,
  zone,
  at,
  targets,
  inStack,
  onAction,
  onNameCounter,
  onDetach,
  onStackBehind,
  onMakeTokenCopy,
  onClose,
}: PlaytestMenu & {
  targets: PlayCard[];
  inStack: boolean;
  onAction: (action: Action) => void;
  onNameCounter: () => void;
  onDetach: () => void;
  onStackBehind: () => void;
  onMakeTokenCopy: () => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const item = (label: string, action: Action, hint?: string): ContextMenuAction => ({
    label,
    hint,
    onSelect: () => onAction(action),
  });
  const moveTo = (toZone: Zone, where?: "top" | "bottom"): BatchAction[] => {
    const ordered = toZone === "library" && where === "top" ? [...targets].reverse() : targets;
    return ordered.map((target) => ({ type: "move", cardId: target.id, toZone, where }));
  };
  const anyUntapped = targets.some((target) => !target.tapped);
  const tapTargets = anyUntapped ? targets.filter((target) => !target.tapped) : targets;
  const allTokens = targets.length > 0 && targets.every((target) => target.isToken);
  const removeTokens = targets.map((target) => ({
    type: "move" as const,
    cardId: target.id,
    toZone: "graveyard" as const,
  }));
  const label =
    targets.length > 1
      ? `${targets.length} selected cards actions`
      : card.faceDown
        ? "Face-down card actions"
        : `${card.name} actions`;
  return (
    <ContextMenu
      label={label}
      {...at}
      onClose={onClose}
      actions={[
        ...(zone === "battlefield"
          ? [
              item(
                anyUntapped ? "Tap" : "Untap",
                once(tapTargets.map((target) => ({ type: "toggleTap", cardId: target.id }))),
                "T",
              ),
              item("Flip", once(targets.map((target) => ({ type: "toggleFaceDown", cardId: target.id }))), "F"),
              ...(card.attachedTo ? [{ label: "Detach", onSelect: onDetach }] : []),
              ...(!inStack ? [{ label: "Stack behind…", onSelect: onStackBehind }] : []),
              { label: "Make token copy", hint: "X", onSelect: onMakeTokenCopy },
              item(
                "Add +1/+1 counter",
                once(targets.map((target) => ({ type: "addCounter", cardId: target.id, kind: "+1/+1", delta: 1 }))),
              ),
              { label: "Add another counter…", onSelect: onNameCounter },
            ]
          : [item("Play", once(moveTo("battlefield")), "A")]),
        ...(allTokens
          ? [
              item(
                targets.length > 1 ? "Remove tokens" : "Remove token",
                once(removeTokens),
                targets.length === 1 ? "G" : undefined,
              ),
            ]
          : [
              ...destinations
                .filter((to) => to !== zone)
                .map((to) => item(`Move to ${zoneLabels[to].toLowerCase()}`, once(moveTo(to)), destinationHints[to])),
              item("Move to library top", once(moveTo("library", "top")), "L"),
              item("Move to library bottom", once(moveTo("library", "bottom")), "B"),
            ]),
      ]}
    />
  );
}

export function PlaytestCounterDialog({ onAdd, onClose }: { onAdd: (kind: string) => void; onClose: () => void }) {
  const [kind, setKind] = useState("");
  return (
    <SheetDialog title="Add a counter" onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!kind.trim()) return;
          onAdd(kind.trim());
          onClose();
        }}
      >
        <label className="sheet-field">
          <span>Counter name</span>
          <input type="text" value={kind} onChange={(event) => setKind(event.currentTarget.value)} />
        </label>
        <SheetActions>
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={!kind.trim()}>
            Add counter
          </button>
        </SheetActions>
      </form>
    </SheetDialog>
  );
}
