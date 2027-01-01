import type { DeckEntry as BuildEntry, DeckTokenCard } from "@mtg-tool/shared";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ContextMenu } from "../../../shared/context-menu.js";
import { Icon } from "../../../shared/icons.js";
import { containFocus, lockPageScroll } from "../../../shared/modal-focus.js";
import { SheetActions, SheetDialog } from "../../../shared/sheet.js";
import type { StackImageSource } from "../../card-stack.js";
import type { DeckEntryFacts } from "../../deck-facts.js";
import { mergeDeckTokens, useDeckTokens } from "../build-tokens-section.js";
import {
  type CardDrag,
  type DropPoint,
  PlaytestCard,
  PlaytestCardBack,
  PlaytestTokenFace,
  playtestDropZone,
} from "./playtest-card.js";
import { PlaytestCardMenu, PlaytestCounterDialog, type PlaytestMenu, zoneLabels } from "./playtest-card-menu.js";
import {
  type CountAction,
  type LibraryCardMove,
  type LibraryViewMode,
  PlaytestCountDialog,
  PlaytestLibraryView,
} from "./playtest-library.js";
import {
  type Action,
  type BatchAction,
  type DeckEntry,
  initialState,
  type PlayCard,
  reducePlaytest,
  stackOf,
  type TokenFace,
  type Zone,
} from "./playtest-state.js";
import { PlaytestTokenDialog, type TokenDialogStatus } from "./playtest-tokens.js";
import "./playtest.css";

const shortcuts = {
  n: { type: "nextTurn", label: "Next turn" },
  d: { type: "draw", label: "Draw a card" },
  u: { type: "untapAll", label: "Untap all" },
  s: { type: "shuffleLibrary", label: "Shuffle library" },
  z: { type: "undo", label: "Undo" },
} as const;

const moveKeys: Record<string, { zone: Zone; where?: "top" | "bottom" }> = {
  h: { zone: "hand" },
  g: { zone: "graveyard" },
  e: { zone: "exile" },
  a: { zone: "battlefield" },
  l: { zone: "library", where: "top" },
  b: { zone: "library", where: "bottom" },
};

const shortcutGroups: { title: string; items: [string, string][] }[] = [
  {
    title: "Game",
    items: [
      ["N", "Next turn"],
      ["D", "Draw a card"],
      ["U", "Untap all"],
      ["C", "Create a token"],
      ["S", "Shuffle library"],
      ["Z", "Undo"],
      ["M", "Mulligan (opening hand)"],
      ["Esc", "Clear the selection, cancel stacking or exit"],
    ],
  },
  {
    title: "Card or selection",
    items: [
      ["T", "Tap or untap (battlefield only)"],
      ["F", "Flip (battlefield only)"],
      ["X", "Make a token copy (battlefield only)"],
      ["H", "Move to hand"],
      ["G", "Move to graveyard"],
      ["E", "Move to exile"],
      ["A", "Move to battlefield"],
      ["L", "Move to library top"],
      ["B", "Move to library bottom"],
      ["Enter", "Play a focused hand card"],
      ["Shift-click / Ctrl-click", "Select or deselect a hand or battlefield card"],
      ["Shift+Enter", "Select or deselect the focused card"],
      ["Drag a box", "Select the cards the box touches"],
      ["Ctrl+A", "Select the whole battlefield"],
      ["Shift+F10 / Menu / Space", "Open the focused card’s actions"],
    ],
  },
  {
    title: "Library",
    items: [
      ["R", "Shuffle while the library is hovered or focused"],
      ["V", "Search library"],
      ["P", "Look at the top cards"],
      ["Shift+P", "Look at the bottom cards"],
      ["Enter", "Draw a card from the library"],
      ["Shift+F10 / Menu / Space", "Open the library actions"],
    ],
  },
];

const piles = ["library", "graveyard", "exile", "command"] as const;

type Selection = { zone: "hand" | "battlefield"; ids: ReadonlySet<string> };
type DragGroup = { id: string; zone: Zone; x: number; y: number };
type Preview = { id: string; zone: Zone };

function boardPosition(board: DOMRect, width: number, cx: number, cy: number, stackCount: number, snapToGrid: boolean) {
  let x = cx - board.left;
  let y = cy - board.top;
  if (snapToGrid) {
    // A tight grid of half a card wide: cards sit side by side with room to overlap by one step.
    const cell = width / 2;
    x = Math.round(x / cell) * cell;
    y = Math.round(y / (cell * 1.4)) * cell * 1.4;
  }
  const halfWidth = width / 2;
  const halfHeight = halfWidth * 1.4;
  const topLimit = halfHeight + stackCount * 0.17 * width;
  return {
    x: Math.min(board.width - halfWidth, Math.max(halfWidth, x)) / board.width,
    y: Math.min(board.height - halfHeight, Math.max(topLimit, y)) / board.height,
  };
}

function playtestDeck(entries: readonly BuildEntry[]): DeckEntry[] {
  return entries.flatMap((entry) => {
    if (entry.board !== "mainboard" && entry.board !== "commander") return [];
    return [
      {
        key: entry.entryId,
        name: entry.name,
        quantity: entry.quantity,
        isCommander: entry.board === "commander",
        card: entry,
      },
    ];
  });
}

function deckSignature(entries: readonly BuildEntry[]) {
  return JSON.stringify(
    entries
      .map(({ entryId, name, board, quantity, identity, printing }) => [
        entryId,
        name,
        board,
        quantity,
        identity,
        printing,
      ])
      .sort(([left], [right]) => String(left).localeCompare(String(right))),
  );
}

const CARD_SIZE_KEY = "playtest-card-size";
const SNAP_KEY = "playtest-snap";

function storedCardSize() {
  const value = Number(globalThis.localStorage?.getItem(CARD_SIZE_KEY));
  return value >= 60 && value <= 160 ? value : 100;
}

// Opening the playtest deals straight away; a deck under seven mainboard cards deals nothing.
function deal(entries: readonly BuildEntry[]) {
  const deck = playtestDeck(entries);
  const mainboard = deck.reduce((total, { isCommander, quantity }) => total + (isCommander ? 0 : quantity), 0);
  const state = mainboard >= 7 ? reducePlaytest(initialState(), { type: "newGame", deck }).state : initialState();
  return { state, notice: "", draft: deckSignature(entries) };
}

type PlaytestDeck = {
  deckName: string;
  entries: readonly BuildEntry[];
  imageSource: StackImageSource;
  /** The deck's stored tokens, merged with the derived ones for the Create token dialog. */
  tokens?: readonly DeckTokenCard[];
  /** The catalog's mana cost fact for an entry; hand cards draw it as pips. */
  manaCost?: (entry: BuildEntry) => { state: string; value?: unknown } | undefined;
  /** Deck facts by entry ID for the library inspection filters. */
  factsByEntry?: ReadonlyMap<string, DeckEntryFacts>;
};

export function DeckPlaytest(props: PlaytestDeck) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="secondary-button deck-playtest-trigger"
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        Playtest
      </button>
      {/* Unmounting on Exit means every entry starts a fresh game. */}
      {open && <Playtest {...props} visible onExit={() => setOpen(false)} />}
    </>
  );
}

export function Playtest({
  visible,
  entries,
  imageSource,
  tokens,
  manaCost,
  factsByEntry,
  deckName,
  onExit,
}: PlaytestDeck & { visible: boolean; onExit: () => void }) {
  const [game, setGame] = useState(() => deal(entries));
  const { state, notice } = game;
  const [bottom, setBottom] = useState<string[]>([]);
  const [peek, setPeek] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [previewSide, setPreviewSide] = useState<"left" | "right">("right");
  const [menu, setMenu] = useState<PlaytestMenu>();
  const [counterFor, setCounterFor] = useState<string[]>();
  const [tableMenu, setTableMenu] = useState<{ x: number; y: number; point: { x: number; y: number } }>();
  const [tokenDialog, setTokenDialog] = useState<{ point?: { x: number; y: number } }>();
  const [overlay, setOverlay] = useState<"menu" | "shortcuts" | "preferences">();
  const [cardSize, setCardSize] = useState(storedCardSize);
  const [snap, setSnap] = useState(() => globalThis.localStorage?.getItem(SNAP_KEY) !== "false");
  const [pile, setPile] = useState<Zone>();
  const [pulling, setPulling] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // The hand or battlefield selection, and the live drag of one of its cards (the rest follow it).
  const [marked, setMarked] = useState<Selection>(() => ({ zone: "battlefield", ids: new Set() }));
  const [group, setGroup] = useState<DragGroup>();
  const [stackTarget, setStackTarget] = useState<string>();
  const [stacking, setStacking] = useState<{ ids: string[] }>();
  const [libraryMenu, setLibraryMenu] = useState<{ x: number; y: number }>();
  const [libraryDialog, setLibraryDialog] = useState<
    { kind: "count"; action: CountAction } | { kind: "view"; mode: LibraryViewMode }
  >();
  const [libraryHot, setLibraryHot] = useState(false);
  const [marquee, setMarquee] = useState<{ x: number; y: number; width: number; height: number }>();
  const sweep = useRef<{ x: number; y: number; add: boolean }>(undefined);
  const field = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDialogElement>(null);
  const focus = useRef<string | undefined>(undefined);
  const tokenFocus = useRef<string | undefined>(undefined);

  const started = state.deck.length > 0;
  const playing = state.phase === "playing";
  const bottomCount = Math.max(0, state.mulligans - 1);
  const changed = started && deckSignature(entries) !== game.draft;
  const libraryEmpty = state.zones.library.length === 0;
  const derivedTokens = useDeckTokens(entries);
  const tokenStatus: TokenDialogStatus =
    derivedTokens === undefined ? "loading" : derivedTokens === "error" ? "error" : "ready";
  const tokenList = derivedTokens && derivedTokens !== "error" ? mergeDeckTokens(tokens ?? [], derivedTokens) : [];

  useLayoutEffect(() => {
    const dialog = panel.current;
    if (!visible || !dialog) return;
    const previousFocus = document.activeElement;
    const unlock = lockPageScroll();
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      unlock();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [visible]);

  function focusCard(id: string) {
    const card = panel.current?.querySelector<HTMLElement>(`[data-playtest-card="${CSS.escape(id)}"]`);
    card?.focus({ preventScroll: true });
    return Boolean(card);
  }

  function focusLibraryTarget() {
    const card = panel.current?.querySelector<HTMLElement>('[data-zone="library"] [data-playtest-card]');
    if (card) card.focus({ preventScroll: true });
    else panel.current?.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (focus.current === undefined) return;
    if (focus.current === "@library") focusLibraryTarget();
    else if (!focus.current || !focusCard(focus.current))
      panel.current?.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
    focus.current = undefined;
  });

  useEffect(() => {
    const id = tokenFocus.current;
    if (!id) return;
    tokenFocus.current = undefined;
    if (!focusCard(id))
      panel.current?.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
  });

  const tokenDialogWasOpen = useRef(false);
  useLayoutEffect(() => {
    if (tokenDialog) {
      tokenDialogWasOpen.current = true;
      return;
    }
    if (!tokenDialogWasOpen.current) return;
    tokenDialogWasOpen.current = false;
    const active = document.activeElement;
    if (
      !(active instanceof HTMLElement) ||
      active === document.body ||
      active === panel.current ||
      !panel.current?.contains(active)
    )
      panel.current?.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
  });

  // A selected card that leaves its zone (or a new game, an undo) drops out of the selection.
  useEffect(() => {
    setMarked((current) => {
      if (!current.ids.size) return current;
      const kept = [...current.ids].filter((id) => state.zones[current.zone].some((card) => card.id === id));
      return kept.length === current.ids.size ? current : { zone: current.zone, ids: new Set(kept) };
    });
  }, [state.zones]);

  // The hovered card's preview disappears if the card leaves its zone.
  useEffect(() => {
    setPreview((current) =>
      current && !state.zones[current.zone].some((card) => card.id === current.id) ? undefined : current,
    );
  }, [state.zones]);

  useEffect(() => {
    if (leaving) onExit();
  }, [leaving, onExit]);

  function dispatch(action: Action, refocus = true) {
    if (!playing && action.type !== "mulligan" && action.type !== "keep") return;
    if (action.type === "undo" && !state.history.length) return;
    const result = reducePlaytest(state, action);
    const actions: Action[] = action.type === "batch" ? action.actions : [action];
    const drawnCount = actions.filter((item) => item.type === "draw" || item.type === "nextTurn").length;
    const drew = drawnCount > 0 && result.state.zones.hand.length > state.zones.hand.length;
    const shuffled = actions.some((item) => item.type === "shuffleLibrary");
    const moved = actions.filter((item): item is Extract<Action, { type: "move" }> => item.type === "move");
    const movesCards = actions.some((item) => item.type === "move" || item.type === "detach");
    const createdToken = actions.find(
      (item): item is Extract<Action, { type: "createToken" }> => item.type === "createToken",
    );
    const copied = actions.filter((item): item is Extract<Action, { type: "copyCard" }> => item.type === "copyCard");
    const removedTokens = actions.filter(
      (item) =>
        item.type === "move" &&
        item.toZone !== "battlefield" &&
        state.zones.battlefield.some((card) => card.id === item.cardId && card.isToken),
    ).length;
    if (action.type === "undo" && result.state.phase !== state.phase) {
      setBottom([]);
      setPeek(false);
      focus.current = "";
    }
    if (movesCards) {
      // The old card unmounts without a blur or pointerleave, so its preview would stay up.
      setPreview(undefined);
    }
    if (moved.length) {
      // A pointer drop leaves focus on the table heading: a refocused card would stay lifted and previewed.
      const last = moved.at(-1)!;
      focus.current = !refocus || last.toZone === "library" ? "" : last.cardId;
    }
    const copiedName = copied.length
      ? state.zones.battlefield.find((card) => card.id === copied[0]!.cardId)?.name
      : undefined;
    const nextNotice =
      result.notice ??
      (createdToken
        ? `Created a ${createdToken.name.trim()} token.`
        : copied.length
          ? copied.length > 1
            ? `Created ${copied.length} token copies.`
            : `Created a token copy of ${copiedName}.`
          : removedTokens
            ? removedTokens > 1
              ? `${removedTokens} tokens removed.`
              : "Token removed."
            : shuffled
              ? "Library shuffled."
              : drew
                ? drawnCount > 1
                  ? `Drew ${drawnCount} cards.`
                  : "Drew a card."
                : "");
    setGame({ state: result.state, notice: nextNotice, draft: game.draft });
  }

  function dispatchActions(actions: BatchAction[], refocus = true) {
    if (!actions.length) return;
    if (actions.length === 1) dispatch(actions[0]!, refocus);
    else dispatch({ type: "batch", actions }, refocus);
  }

  function moveActions(cards: PlayCard[], toZone: Zone, where?: "top" | "bottom"): BatchAction[] {
    const ordered = toZone === "library" && where === "top" ? [...cards].reverse() : cards;
    return ordered.map((card) => ({ type: "move", cardId: card.id, toZone, where }));
  }

  function tapActions(cards: PlayCard[]): BatchAction[] {
    const anyUntapped = cards.some((card) => !card.tapped);
    const toggled = anyUntapped ? cards.filter((card) => !card.tapped) : cards;
    return toggled.map((card) => ({ type: "toggleTap", cardId: card.id }));
  }

  function copyTargets(targets: PlayCard[], refocus: boolean) {
    if (!targets.length) return;
    const board = field.current?.getBoundingClientRect();
    const battlefield = state.zones.battlefield;
    const occupied = new Set(
      battlefield
        .filter((card) => !card.attachedTo && card.position)
        .map((card) => `${card.position!.x.toFixed(6)},${card.position!.y.toFixed(6)}`),
    );
    const sample = panel.current?.querySelector<HTMLElement>(".playtest-card");
    const width = sample?.offsetWidth || (board?.width ? board.width * 0.1 : 0);
    const actions: BatchAction[] = targets.map((card) => {
      let position: { x: number; y: number } | undefined;
      if (board?.width && board.height && width > 0) {
        const host = card.attachedTo ? battlefield.find((item) => item.id === card.attachedTo) : undefined;
        const anchor = host?.position ?? card.position;
        if (anchor) {
          const cx = board.left + anchor.x * board.width;
          const cy = board.top + anchor.y * board.height;
          for (let step = 1; step <= 12; step++) {
            const candidate = boardPosition(board, width, cx + (width / 2) * step, cy, 0, snap);
            const key = `${candidate.x.toFixed(6)},${candidate.y.toFixed(6)}`;
            if (occupied.has(key)) continue;
            position = candidate;
            occupied.add(key);
            break;
          }
        }
      }
      return { type: "copyCard", cardId: card.id, ...(position ? { position } : {}) };
    });
    const lastId = `token#${state.tokensMade + actions.length}`;
    dispatchActions(actions, refocus);
    if (refocus) focus.current = lastId;
  }

  function openTokenDialog(point?: { x: number; y: number }) {
    const active = document.activeElement;
    if (
      !(active instanceof HTMLElement) ||
      active === document.body ||
      !panel.current?.contains(active) ||
      active.closest(".sheet, [role='menu']")
    )
      panel.current?.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
    setTableMenu(undefined);
    setTokenDialog(point ? { point } : {});
  }

  function createToken(name: string, face: TokenFace) {
    const point = tokenDialog?.point;
    const board = field.current?.getBoundingClientRect();
    let position: { x: number; y: number } | undefined;
    if (point && board?.width && board.height) {
      const sample = panel.current?.querySelector<HTMLElement>(".playtest-card");
      const width = sample?.offsetWidth || board.width * 0.1;
      position = boardPosition(board, width, point.x, point.y, 0, snap);
    }
    const id = `token#${state.tokensMade + 1}`;
    setTokenDialog(undefined);
    dispatch({ type: "createToken", name, face, ...(position ? { position } : {}) });
    tokenFocus.current = id;
  }

  function selectionTargets(card: PlayCard, zone: Zone): PlayCard[] {
    if (marked.zone === zone && marked.ids.has(card.id)) {
      const targets = state.zones[zone].filter((item) => marked.ids.has(item.id));
      if (targets.length) return targets;
    }
    return [card];
  }

  function toggleMarked(cardId: string, zone: "hand" | "battlefield") {
    setMarked((current) => {
      if (current.zone !== zone) return { zone, ids: new Set([cardId]) };
      const ids = new Set(current.ids);
      if (ids.has(cardId)) ids.delete(cardId);
      else ids.add(cardId);
      return { zone, ids };
    });
  }

  function draggedCardIds(drag: DragGroup | undefined, selection: Selection) {
    const ids = new Set<string>();
    if (!drag) return ids;
    const base = selection.zone === drag.zone && selection.ids.has(drag.id) ? [...selection.ids] : [drag.id];
    for (const id of base) {
      ids.add(id);
      if (drag.zone !== "battlefield") continue;
      const card = state.zones.battlefield.find((item) => item.id === id);
      if (card && !card.attachedTo) for (const child of stackOf(state.zones.battlefield, card.id)) ids.add(child.id);
    }
    return ids;
  }

  function expandedDragged(ids: ReadonlySet<string>) {
    const cards = state.zones.battlefield;
    const expanded = new Set<string>();
    for (const id of ids) {
      const card = cards.find((item) => item.id === id);
      if (!card) {
        expanded.add(id);
        continue;
      }
      const hostId = card.attachedTo ?? card.id;
      expanded.add(hostId);
      for (const child of stackOf(cards, hostId)) expanded.add(child.id);
    }
    return expanded;
  }

  /** The battlefield host whose centre is nearest the dragged card, within 0.3 card widths and heights. */
  function findStackTarget(point: DropPoint, zone: Zone, dragged: ReadonlySet<string>): string | undefined {
    if (zone !== "battlefield") return undefined;
    const board = field.current?.getBoundingClientRect();
    if (!board?.width || !board.height) return undefined;
    const excluded = expandedDragged(dragged);
    const height = point.width * 1.4;
    let best: string | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of state.zones.battlefield) {
      // An attached card counts as its host.
      if (candidate.attachedTo || excluded.has(candidate.id) || !candidate.position) continue;
      const cx = board.left + candidate.position.x * board.width;
      const cy = board.top + candidate.position.y * board.height;
      const dx = cx - point.x;
      const dy = cy - point.y;
      if (Math.abs(dx) >= 0.3 * point.width || Math.abs(dy) >= 0.3 * height) continue;
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate.id;
      }
    }
    return best;
  }

  function handleDragMove(card: PlayCard, zone: Zone, drag?: CardDrag) {
    if (!drag) {
      setGroup(undefined);
      setStackTarget(undefined);
      return;
    }
    const selectedHere = marked.zone === zone && marked.ids.has(card.id);
    if ((zone === "hand" || zone === "battlefield") && !selectedHere && marked.zone === zone && marked.ids.size) {
      setMarked({ zone, ids: new Set() });
    }
    const nextGroup: DragGroup = { id: card.id, zone, x: drag.offset.x, y: drag.offset.y };
    setGroup(nextGroup);
    const dragged = selectedHere ? new Set(marked.ids) : new Set([card.id]);
    setStackTarget(findStackTarget(drag.point, playtestDropZone(drag.client.x, drag.client.y), dragged));
  }

  function stackTargetForDrop(card: PlayCard, from: Zone, to: Zone, point: DropPoint) {
    const targets = selectionTargets(card, from);
    return findStackTarget(point, to, new Set(targets.map((item) => item.id)));
  }

  function drop(card: PlayCard, from: Zone, to: Zone, point: DropPoint) {
    const draggedTargets = selectionTargets(card, from);
    if (to !== "battlefield") {
      if (to !== from) dispatchActions(moveActions(draggedTargets, to, to === "library" ? "top" : undefined), false);
      if (marked.ids.size) setMarked((current) => ({ zone: current.zone, ids: new Set() }));
      return;
    }
    const board = field.current?.getBoundingClientRect();
    if (!board?.width || !board.height) return;
    const place = (cx: number, cy: number, stackCount = 0) =>
      boardPosition(board, point.width, cx, cy, stackCount, snap);
    const targetId = stackTargetForDrop(card, from, to, point);
    const actionTargets =
      from === "battlefield"
        ? (() => {
            const ids = new Set(draggedTargets.map((item) => item.id));
            return draggedTargets.filter((item) => !(item.attachedTo && ids.has(item.attachedTo)));
          })()
        : draggedTargets;
    if (targetId) {
      const host = state.zones.battlefield.find((item) => item.id === targetId);
      if (host) {
        const actions: BatchAction[] = [];
        if (from !== "battlefield") {
          const position = host.position ?? place(point.x, point.y);
          for (const item of actionTargets)
            actions.push({ type: "move", cardId: item.id, toZone: "battlefield", where: position });
        }
        for (const item of actionTargets) actions.push({ type: "attach", cardId: item.id, hostId: host.id });
        dispatchActions(actions, false);
        return;
      }
    }
    if (from === "battlefield") {
      if (draggedTargets.length === 1) {
        const position = place(point.x, point.y, stackOf(state.zones.battlefield, card.id).length);
        dispatch({ type: "place", cardId: card.id, position }, false);
        return;
      }
      const anchor = (card.attachedTo && state.zones.battlefield.find((item) => item.id === card.attachedTo)) || card;
      if (!anchor.position) return;
      const dx = point.x - (board.left + anchor.position.x * board.width);
      const dy = point.y - (board.top + anchor.position.y * board.height);
      const positions = actionTargets.flatMap((item) =>
        item.position
          ? [
              {
                cardId: item.id,
                position: place(
                  board.left + item.position.x * board.width + dx,
                  board.top + item.position.y * board.height + dy,
                  stackOf(state.zones.battlefield, item.id).length,
                ),
              },
            ]
          : [],
      );
      dispatch({ type: "placeMany", positions }, false);
      return;
    }
    if (from === "hand") {
      const count = actionTargets.length;
      const actions: BatchAction[] = actionTargets.map((item, index) => ({
        type: "move",
        cardId: item.id,
        toZone: "battlefield",
        where: place(point.x + (index - (count - 1) / 2) * point.width, point.y),
      }));
      dispatchActions(actions, false);
      return;
    }
    dispatch({ type: "move", cardId: card.id, toZone: "battlefield", where: place(point.x, point.y) }, false);
  }

  function reset() {
    setGame(deal(entries));
    setBottom([]);
    setPeek(false);
    setPreview(undefined);
    setMarked({ zone: "battlefield", ids: new Set() });
    setGroup(undefined);
    setStackTarget(undefined);
    setStacking(undefined);
    setLibraryMenu(undefined);
    setLibraryDialog(undefined);
    setTableMenu(undefined);
    setTokenDialog(undefined);
    focus.current = "";
  }

  function sweepStart(event: ReactPointerEvent<HTMLDivElement>) {
    // Only the bare table starts a marquee, never a card, zone, button or the hand.
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      (event.target !== event.currentTarget && event.target !== field.current)
    )
      return;
    event.currentTarget.setPointerCapture(event.pointerId);
    sweep.current = { x: event.clientX, y: event.clientY, add: event.shiftKey || event.ctrlKey };
  }

  function sweepMove(event: ReactPointerEvent<HTMLDivElement>) {
    const from = sweep.current;
    const board = event.currentTarget.getBoundingClientRect();
    if (!from || Math.hypot(event.clientX - from.x, event.clientY - from.y) < 4) return;
    setMarquee({
      x: Math.min(from.x, event.clientX) - board.left,
      y: Math.min(from.y, event.clientY) - board.top,
      width: Math.abs(event.clientX - from.x),
      height: Math.abs(event.clientY - from.y),
    });
  }

  function sweepEnd(event: ReactPointerEvent<HTMLDivElement>, finish: boolean) {
    const from = sweep.current;
    sweep.current = undefined;
    setMarquee(undefined);
    if (!from || !finish) return;
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < 4) {
      if (!from.add) setMarked((current) => ({ zone: current.zone, ids: new Set() }));
      return;
    }
    const left = Math.min(from.x, event.clientX);
    const right = Math.max(from.x, event.clientX);
    const top = Math.min(from.y, event.clientY);
    const bottom = Math.max(from.y, event.clientY);
    const touched = (selector: string) =>
      [...(panel.current?.querySelectorAll<HTMLElement>(selector) ?? [])]
        .filter((element) => {
          const box = element.getBoundingClientRect();
          return box.right >= left && box.left <= right && box.bottom >= top && box.top <= bottom;
        })
        .map((element) => element.dataset.playtestCard!);
    const fieldHits = touched(".playtest-battlefield [data-playtest-card]");
    const surfaceHits = fieldHits.length ? fieldHits : touched(".playtest-hand [data-playtest-card]");
    const zone: "hand" | "battlefield" = fieldHits.length ? "battlefield" : "hand";
    if (!surfaceHits.length) {
      if (!from.add) setMarked((current) => ({ zone: current.zone, ids: new Set() }));
      return;
    }
    setMarked((current) => {
      if (from.add && current.zone === zone) {
        const ids = new Set(current.ids);
        for (const id of surfaceHits) ids.add(id);
        return { zone, ids };
      }
      return { zone, ids: new Set(surfaceHits) };
    });
  }

  function pickStackHost(host: PlayCard) {
    if (!stacking) return;
    const actions: BatchAction[] = stacking.ids.map((cardId) => ({
      type: "attach",
      cardId,
      hostId: host.id,
    }));
    dispatchActions(actions, false);
    setStacking(undefined);
  }

  function detachCard() {
    if (!menu) return;
    const measured = field.current?.getBoundingClientRect();
    const board =
      measured?.width && measured.height ? measured : ({ left: 0, top: 0, width: 1000, height: 1000 } as DOMRect);
    const targets = (
      marked.zone === "battlefield" && marked.ids.has(menu.card.id)
        ? state.zones.battlefield.filter((card) => marked.ids.has(card.id))
        : [menu.card]
    ).filter((card) => card.attachedTo);
    const actions: BatchAction[] = [];
    for (const target of targets) {
      const host = state.zones.battlefield.find((card) => card.id === target.attachedTo);
      if (!host?.position) continue;
      const element = panel.current?.querySelector<HTMLElement>(`[data-playtest-card="${CSS.escape(target.id)}"]`);
      const width = element?.offsetWidth || board.width * 0.1;
      const position = boardPosition(
        board,
        width,
        board.left + host.position.x * board.width + width / 2,
        board.top + host.position.y * board.height + width / 2,
        0,
        false,
      );
      actions.push({ type: "detach", cardId: target.id, position });
    }
    dispatchActions(actions, false);
  }

  function closeLibraryDialog() {
    focus.current = "@library";
    setLibraryDialog(undefined);
  }

  function confirmCount(action: CountAction, count: number) {
    if (action === "draw") {
      const actions: BatchAction[] = Array.from({ length: count }, () => ({ type: "draw" }));
      dispatchActions(actions, false);
      closeLibraryDialog();
    } else if (action === "look") {
      const ids = state.zones.library.slice(0, count).map((card) => card.id);
      setLibraryDialog({ kind: "view", mode: { kind: "top", count, ids } });
    } else if (action === "lookBottom") {
      const ids = state.zones.library.slice(-count).map((card) => card.id);
      setLibraryDialog({ kind: "view", mode: { kind: "bottom", count, ids } });
    } else {
      const toZone = action === "graveyard" ? "graveyard" : "exile";
      const actions: BatchAction[] = state.zones.library.slice(0, count).map((card) => ({
        type: "move",
        cardId: card.id,
        toZone,
      }));
      dispatchActions(actions, false);
      closeLibraryDialog();
    }
  }

  function libraryMove(cardId: string, move: LibraryCardMove) {
    const action: BatchAction =
      move === "hand"
        ? { type: "move", cardId, toZone: "hand" }
        : move === "play"
          ? { type: "move", cardId, toZone: "battlefield" }
          : move === "graveyard"
            ? { type: "move", cardId, toZone: "graveyard" }
            : move === "exile"
              ? { type: "move", cardId, toZone: "exile" }
              : move === "top"
                ? { type: "move", cardId, toZone: "library", where: "top" }
                : { type: "move", cardId, toZone: "library", where: "bottom" };
    dispatch(action, false);
    focus.current = undefined;
  }

  function renderCard(card: PlayCard, zone: Zone, selectingBottom = false) {
    const host =
      zone === "battlefield" && card.attachedTo
        ? state.zones.battlefield.find((item) => item.id === card.attachedTo)
        : undefined;
    const following =
      group && group.id !== card.id && zone === group.zone && draggedCardIds(group, marked).has(card.id)
        ? { x: group.x, y: group.y }
        : undefined;
    return (
      <PlaytestCard
        card={card}
        zone={zone}
        imageSource={imageSource}
        cost={zone === "hand" && playing ? knownCost(manaCost?.(card.card as BuildEntry)) : undefined}
        onDrag={zone === "library" ? setPulling : undefined}
        marked={zone !== "library" && marked.zone === zone && marked.ids.has(card.id)}
        follow={following}
        stackedBehind={host?.name}
        stackTarget={zone === "battlefield" && stackTarget === card.id}
        stackHint={Boolean(stackTarget) && group?.id === card.id}
        onDragMove={handleDragMove.bind(undefined, card, zone)}
        onPreview={
          (playing || peek) && zone !== "library"
            ? (hovered, side) => {
                setPreview(hovered ? { id: hovered.id, zone } : undefined);
                if (side) setPreviewSide(side);
              }
            : undefined
        }
        disabled={!playing && !selectingBottom}
        selected={selectingBottom ? bottom.includes(card.id) : undefined}
        onSelect={
          selectingBottom
            ? () => {
                setBottom((ids) =>
                  ids.includes(card.id)
                    ? ids.filter((id) => id !== card.id)
                    : ids.length < bottomCount
                      ? [...ids, card.id]
                      : ids,
                );
              }
            : undefined
        }
        onToggleSelect={zone === "hand" || zone === "battlefield" ? () => toggleMarked(card.id, zone) : undefined}
        onPick={zone === "battlefield" && stacking ? () => pickStackHost(card) : undefined}
        onMenu={(at) => {
          if (zone === "library") {
            if (playing) setLibraryMenu(at);
          } else setMenu({ card, zone, at });
        }}
        onMove={(toZone) => {
          const targets = selectionTargets(card, zone);
          dispatchActions(moveActions(targets, toZone), true);
        }}
        onDrop={(toZone, point) => drop(card, zone, toZone, point)}
        onTap={() => {
          if (zone === "library") dispatch({ type: "draw" });
          else if (zone === "battlefield") {
            const targets = selectionTargets(card, zone);
            dispatchActions(tapActions(targets));
          }
        }}
      />
    );
  }

  function renderCards(zone: Zone, selectingBottom = false) {
    const cards = state.zones[zone];
    return cards.map((card, index) => {
      let style: CSSProperties | undefined;
      if (zone === "hand") style = fanPosition(index, cards.length);
      else if (zone === "battlefield" && card.position) {
        const host = card.attachedTo ? state.zones.battlefield.find((item) => item.id === card.attachedTo) : undefined;
        if (host?.position) {
          const stackIndex = Math.max(
            1,
            stackOf(state.zones.battlefield, host.id).findIndex((item) => item.id === card.id) + 1,
          );
          style = {
            left: `${host.position.x * 100}%`,
            top: `calc(${host.position.y * 100}% - var(--playtest-card-width) * ${(stackIndex * 0.17).toFixed(2)})`,
            "--card-z": host.z * 100 - stackIndex,
          } as CSSProperties;
        } else {
          style = {
            left: `${card.position.x * 100}%`,
            top: `${card.position.y * 100}%`,
            "--card-z": card.z * 100,
          } as CSSProperties;
        }
      }
      return (
        // Intentional: a card id in both the old and the new hand stays mounted after a
        // mulligan, so it visibly moves to its new slot while the others fade out and in.
        <div key={card.id} className="playtest-card-slot" style={style} data-zone={zone}>
          {renderCard(card, zone, selectingBottom)}
        </div>
      );
    });
  }

  const newGame = (
    <button type="button" className="secondary-button" title="Deals a new opening hand" onClick={reset}>
      New game
    </button>
  );
  const mulligan = () => {
    if (bottomCount >= state.zones.hand.length) return;
    setBottom([]);
    dispatch({ type: "mulligan" });
  };
  const keep = () => {
    if (bottom.length !== bottomCount) return;
    focus.current = "";
    dispatch({ type: "keep", bottomIds: bottom });
  };
  // Leave one render later so the game menu closes first and focus returns to the Playtest button, not the menu.
  const exit = () => {
    setOverlay(undefined);
    setMenu(undefined);
    setLibraryMenu(undefined);
    setLibraryDialog(undefined);
    setLeaving(true);
  };
  const shown = preview ? state.zones[preview.zone].find((card) => card.id === preview.id) : undefined;
  const hasCommander = state.deck.some((entry) => entry.isCommander);
  const menuTargets = menu ? selectionTargets(menu.card, menu.zone) : [];
  const menuInStack = menu
    ? menu.card.attachedTo !== null || stackOf(state.zones.battlefield, menu.card.id).length > 0
    : false;
  const stackHostCard = stackTarget ? state.zones.battlefield.find((card) => card.id === stackTarget) : undefined;
  const menuItem = (label: string, action: () => void, disabled = false) => (
    <button
      type="button"
      className="sheet-option playtest-menu-item"
      disabled={disabled}
      onClick={() => {
        setOverlay(undefined);
        action();
      }}
    >
      {label}
    </button>
  );

  return (
    <dialog
      id="build-playtest"
      ref={panel}
      aria-label="Playtest"
      className="playtest"
      style={{ "--playtest-size": cardSize / 100 } as CSSProperties}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (menu || tableMenu || tokenDialog || overlay || libraryMenu || libraryDialog) return;
        if (stacking) {
          setStacking(undefined);
          return;
        }
        if (marked.ids.size) setMarked((current) => ({ zone: current.zone, ids: new Set() }));
        else exit();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (!(event.target instanceof Element) || event.target.closest("dialog") !== event.currentTarget) return;
        containFocus(event.currentTarget, event);
        if (
          overlay ||
          menu ||
          tableMenu ||
          tokenDialog ||
          libraryMenu ||
          libraryDialog ||
          event.defaultPrevented ||
          event.repeat ||
          event.nativeEvent.isComposing ||
          event.target.closest("input, select, textarea, [contenteditable]:not([contenteditable='false'])")
        )
          return;
        const key = event.key.toLowerCase();
        if (event.ctrlKey || event.metaKey || event.altKey) {
          if (playing && (event.ctrlKey || event.metaKey) && !event.altKey && key === "a") {
            event.preventDefault();
            setMarked({ zone: "battlefield", ids: new Set(state.zones.battlefield.map((card) => card.id)) });
          }
          return;
        }
        if (event.shiftKey) {
          if (playing && key === "p" && !libraryEmpty) {
            event.preventDefault();
            setLibraryDialog({ kind: "count", action: "lookBottom" });
          }
          return;
        }
        if (event.key === "Escape") {
          if (stacking) {
            event.preventDefault();
            setStacking(undefined);
          } else if (marked.ids.size) {
            event.preventDefault();
            setMarked((current) => ({ zone: current.zone, ids: new Set() }));
          }
          return;
        }
        if (started && !playing && !peek) {
          if (key === "m") {
            event.preventDefault();
            mulligan();
          } else if (event.key === "Enter" && !event.target.closest("button")) {
            event.preventDefault();
            keep();
          }
          return;
        }
        if (!playing) return;
        const focusedElement = event.target.closest<HTMLElement>("[data-playtest-card]");
        const focusedId = focusedElement?.dataset.playtestCard;
        const focusedZone = focusedElement?.closest<HTMLElement>("[data-zone]")?.dataset.zone as Zone | undefined;
        const previewRef = preview;
        const previewCard = previewRef
          ? state.zones[previewRef.zone].find((card) => card.id === previewRef.id)
          : undefined;
        const focusedCard =
          focusedId && focusedZone ? state.zones[focusedZone]?.find((card) => card.id === focusedId) : undefined;
        let targets: PlayCard[] | undefined;
        let targetZone: Zone | undefined;
        if (previewCard && previewRef) {
          targets = selectionTargets(previewCard, previewRef.zone);
          targetZone = previewRef.zone;
        } else if (focusedCard) {
          targets = selectionTargets(focusedCard, focusedZone!);
          targetZone = focusedZone;
        } else if (marked.ids.size) {
          const selected = state.zones[marked.zone].filter((card) => marked.ids.has(card.id));
          if (selected.length) {
            targets = selected;
            targetZone = marked.zone;
          }
        }
        if (targets && targetZone) {
          if (key === "t" && targetZone === "battlefield") {
            event.preventDefault();
            dispatchActions(tapActions(targets));
            return;
          }
          if (key === "f" && targetZone === "battlefield") {
            event.preventDefault();
            dispatchActions(targets.map((card) => ({ type: "toggleFaceDown", cardId: card.id })));
            return;
          }
          if (key === "x" && targetZone === "battlefield") {
            event.preventDefault();
            copyTargets(targets, true);
            return;
          }
          const move = moveKeys[key];
          if (move && !(move.zone === targetZone && !move.where)) {
            event.preventDefault();
            dispatchActions(moveActions(targets, move.zone, move.where), true);
            return;
          }
        }
        const libraryFocused =
          Boolean(event.target.closest('[data-zone="library"]')) ||
          Boolean(document.activeElement instanceof Element && document.activeElement.closest('[data-zone="library"]'));
        if (key === "r") {
          if (libraryHot || libraryFocused) {
            event.preventDefault();
            dispatch({ type: "shuffleLibrary" });
          }
          return;
        }
        if (key === "v") {
          if (libraryEmpty) return;
          event.preventDefault();
          setLibraryDialog({ kind: "view", mode: { kind: "search" } });
          return;
        }
        if (key === "p") {
          if (libraryEmpty) return;
          event.preventDefault();
          setLibraryDialog({ kind: "count", action: "look" });
          return;
        }
        if (key === "c") {
          event.preventDefault();
          openTokenDialog();
          return;
        }
        const command = shortcuts[key as keyof typeof shortcuts];
        if (!command) return;
        event.preventDefault();
        dispatch({ type: command.type });
      }}
    >
      {visible && (
        <>
          <button
            type="button"
            className="playtest-icon-button playtest-menu-button"
            aria-label="Game menu"
            aria-haspopup="dialog"
            onClick={() => setOverlay("menu")}
          >
            <Icon name="list" className="ui-icon--button" />
          </button>
          {changed && (
            <div className="playtest-controls playtest-changed">
              <span>The deck changed since this game started</span>
              {newGame}
            </div>
          )}
          <p
            key={stacking ? "stacking" : notice}
            className={`playtest-notice${stacking ? " playtest-notice--pick" : ""}`}
            role="status"
          >
            {stacking ? "Choose the card to stack behind. Esc cancels." : notice}
          </p>
          {!started ? (
            <div className="playtest-opening">
              <h2 data-playtest-heading tabIndex={-1}>
                {deckName}
              </h2>
              <p>Add at least 7 mainboard cards to start a playtest.</p>
            </div>
          ) : !playing && !peek ? (
            <div className="playtest-opening playtest-mulligan">
              <h2 data-playtest-heading tabIndex={-1}>
                {deckName}
              </h2>
              <div className="playtest-fan" role="group" aria-label="Opening hand">
                {renderCards("hand", bottomCount > 0)}
              </div>
              {bottomCount > 0 && (
                <p role="status">
                  Select {bottom.length} / {bottomCount} cards to put at the bottom
                </p>
              )}
              <div className="playtest-controls playtest-opening-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    focus.current = "";
                    setPeek(true);
                  }}
                >
                  View Battlefield
                </button>
                <button
                  type="button"
                  className="secondary-button playtest-mulligan-button"
                  aria-label="Mulligan"
                  aria-keyshortcuts="M"
                  disabled={bottomCount >= state.zones.hand.length}
                  onClick={mulligan}
                >
                  Mulligan <kbd>M</kbd>
                </button>
                <button
                  type="button"
                  className="primary-button"
                  aria-label="Keep Hand"
                  aria-keyshortcuts="Enter"
                  disabled={bottom.length !== bottomCount}
                  onClick={keep}
                >
                  Keep Hand <kbd>Enter</kbd>
                </button>
              </div>
            </div>
          ) : (
            <div
              className="playtest-board"
              onPointerDown={sweepStart}
              onPointerMove={sweepMove}
              onPointerUp={(event) => sweepEnd(event, true)}
              onPointerCancel={(event) => sweepEnd(event, false)}
              onLostPointerCapture={(event) => sweepEnd(event, false)}
              onContextMenu={(event) => {
                if (!playing || event.defaultPrevented) return;
                if (event.target !== event.currentTarget && event.target !== field.current) return;
                event.preventDefault();
                setTableMenu({
                  x: event.clientX,
                  y: event.clientY,
                  point: { x: event.clientX, y: event.clientY },
                });
              }}
            >
              <h2 className="playtest-name" data-playtest-heading tabIndex={-1}>
                {deckName}
              </h2>
              <section
                aria-label="Battlefield"
                className="playtest-battlefield"
                data-playtest-drop="battlefield"
                ref={field}
              >
                {renderCards("battlefield")}
                {stackHostCard?.position && (
                  <div
                    className="playtest-stack-hint"
                    style={
                      {
                        left: `${stackHostCard.position.x * 100}%`,
                        top: `calc(${stackHostCard.position.y * 100}% - var(--playtest-card-width) * ${(
                          (stackOf(state.zones.battlefield, stackHostCard.id).length + 1) * 0.17
                        ).toFixed(2)})`,
                        zIndex: stackHostCard.z * 100 - (stackOf(state.zones.battlefield, stackHostCard.id).length + 1),
                      } as CSSProperties
                    }
                  >
                    <span>Stack behind</span>
                  </div>
                )}
              </section>
              {marquee && (
                <div
                  className="playtest-marquee"
                  style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }}
                />
              )}
              <div className="playtest-life">
                <button
                  type="button"
                  aria-label="Decrease life"
                  className="playtest-icon-button"
                  disabled={!playing}
                  onClick={() => dispatch({ type: "adjustLife", delta: -1 })}
                >
                  <Icon name="minus" className="ui-icon--button" />
                </button>
                <span aria-label="Life total">{state.life}</span>
                <button
                  type="button"
                  aria-label="Increase life"
                  className="playtest-icon-button"
                  disabled={!playing}
                  onClick={() => dispatch({ type: "adjustLife", delta: 1 })}
                >
                  <Icon name="plus" className="ui-icon--button" />
                </button>
              </div>
              <button
                type="button"
                className="playtest-icon-button playtest-turn-button"
                aria-label={`Turn ${state.turn}, next turn`}
                title="Next turn (N)"
                disabled={!playing}
                onClick={() => dispatch({ type: "nextTurn" })}
              >
                {state.turn}
              </button>
              {!playing && (
                <button
                  type="button"
                  className="primary-button playtest-return"
                  onClick={() => {
                    focus.current = "";
                    setPeek(false);
                  }}
                >
                  Return to mulligan
                </button>
              )}
              <section aria-label="Hand" className="playtest-hand" data-playtest-drop="hand">
                <h3 className="playtest-sr">Hand ({state.zones.hand.length})</h3>
                <div className="playtest-fan">{renderCards("hand")}</div>
              </section>
              {pile && state.zones[pile].length > 0 && (
                <div className="playtest-pile" role="group" aria-label={`${zoneLabels[pile]} cards`}>
                  {renderCards(pile)}
                </div>
              )}
              <div className="playtest-zones">
                {piles.map((zone) => {
                  const cards = state.zones[zone];
                  return (
                    <section
                      key={zone}
                      className="playtest-zone"
                      aria-label={zoneLabels[zone]}
                      data-playtest-drop={zone}
                      data-zone={zone}
                      onPointerEnter={zone === "library" ? () => setLibraryHot(true) : undefined}
                      onPointerLeave={zone === "library" ? () => setLibraryHot(false) : undefined}
                      onContextMenu={
                        zone === "library"
                          ? (event) => {
                              if (!playing || event.defaultPrevented) return;
                              event.preventDefault();
                              setLibraryMenu({ x: event.clientX, y: event.clientY });
                            }
                          : undefined
                      }
                    >
                      {zone === "command" && hasCommander && (
                        <button
                          type="button"
                          className="playtest-tax"
                          aria-label={`Commander tax ${state.commanderCasts}`}
                          title="Left click adds one, right click removes one"
                          disabled={!playing}
                          onClick={() => dispatch({ type: "adjustCommanderCasts", delta: 1 })}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            if (state.commanderCasts > 0) dispatch({ type: "adjustCommanderCasts", delta: -1 });
                          }}
                        >
                          <svg viewBox="0 0 32 32" aria-hidden="true" className="playtest-coin">
                            <g transform="rotate(-20 16 16)">
                              <ellipse className="coin-edge" cx="16" cy="18.2" rx="14" ry="10.5" />
                              <ellipse className="coin-reeding" cx="16" cy="18.2" rx="14" ry="10.5" />
                              <ellipse className="coin-face" cx="16" cy="15.2" rx="14" ry="10.5" />
                              <ellipse className="coin-inner" cx="16" cy="15.2" rx="11" ry="7.9" />
                              <path
                                className="coin-rook"
                                transform="translate(16 15.2) scale(0.62 0.52) translate(-12 -12)"
                                d="M7.5 18h9v-1.5h-9zM8.5 15.5h7l-.6-5h-5.8zM7.5 9.5V6h2v1h1.5V6h2v1h1.5V6h2v3.5z"
                              />
                              <path className="coin-shine" d="M7.5 13.5C9 9.8 12.4 8.2 16 8.2" />
                            </g>
                          </svg>
                          <span>{state.commanderCasts}</span>
                        </button>
                      )}
                      <h3>
                        {zone === "library" || !cards.length ? (
                          zoneLabel(zone, cards.length - (zone === "library" && pulling ? 1 : 0))
                        ) : (
                          <button
                            type="button"
                            className="playtest-pile-toggle"
                            aria-expanded={pile === zone}
                            onClick={() => setPile(pile === zone ? undefined : zone)}
                          >
                            {zoneLabel(zone, cards.length)}
                          </button>
                        )}
                      </h3>
                      <div className="playtest-zone-slot">
                        {zone === "library"
                          ? cards.length > 0 && (
                              <>
                                {/* The top card is out with the pointer: the zone shows the next card's back. */}
                                {pulling && cards.length > 1 && <PlaytestCardBack className="playtest-library-next" />}
                                <div className="playtest-card-slot" key={cards[0]!.id}>
                                  {renderCard(cards[0]!, zone)}
                                </div>
                              </>
                            )
                          : cards.length > 0 && (
                              <div className="playtest-card-slot" key={cards.at(-1)!.id}>
                                {renderCard(cards.at(-1)!, zone)}
                              </div>
                            )}
                      </div>
                    </section>
                  );
                })}
              </div>
            </div>
          )}
          {shown && !menu && !overlay && !libraryDialog && !libraryMenu && (
            <div className="playtest-preview" data-side={previewSide} aria-hidden="true">
              {shown.faceDown ? (
                <PlaytestCardBack />
              ) : shown.token ? (
                shown.token.image ? (
                  <img src={shown.token.image} alt="" />
                ) : (
                  <PlaytestTokenFace name={shown.name} face={shown.token} />
                )
              ) : (
                <img src={imageSource(shown.card as BuildEntry, "normal")} alt="" />
              )}
            </div>
          )}
          {tableMenu && (
            <ContextMenu
              label="Table actions"
              x={tableMenu.x}
              y={tableMenu.y}
              onClose={(restoreFocus) => {
                setTableMenu(undefined);
                if (restoreFocus)
                  panel.current?.querySelector<HTMLElement>("[data-playtest-heading]")?.focus({ preventScroll: true });
              }}
              actions={[
                {
                  label: "Next turn",
                  hint: "N",
                  onSelect: () => dispatch({ type: "nextTurn" }),
                },
                {
                  label: "Untap all",
                  hint: "U",
                  onSelect: () => dispatch({ type: "untapAll" }),
                },
                {
                  label: "Create token…",
                  hint: "C",
                  onSelect: () => openTokenDialog(tableMenu.point),
                },
              ]}
            />
          )}
          {menu && (
            <PlaytestCardMenu
              {...menu}
              targets={menuTargets}
              inStack={menuInStack}
              onAction={dispatch}
              onNameCounter={() => setCounterFor(menuTargets.map((card) => card.id))}
              onDetach={detachCard}
              onStackBehind={() => setStacking({ ids: menuTargets.map((card) => card.id) })}
              onMakeTokenCopy={() => copyTargets(menuTargets, true)}
              onClose={(restoreFocus) => {
                setMenu(undefined);
                if (restoreFocus) focusCard(menu.card.id);
              }}
            />
          )}
          {libraryMenu && (
            <ContextMenu
              label="Library actions"
              x={libraryMenu.x}
              y={libraryMenu.y}
              onClose={(restoreFocus) => {
                setLibraryMenu(undefined);
                if (restoreFocus) focusLibraryTarget();
              }}
              actions={[
                {
                  label: "Draw a card",
                  hint: "D",
                  disabled: libraryEmpty,
                  onSelect: () => {
                    focus.current = "@library";
                    dispatch({ type: "draw" });
                  },
                },
                {
                  label: "Draw several…",
                  disabled: libraryEmpty,
                  onSelect: () => setLibraryDialog({ kind: "count", action: "draw" }),
                },
                {
                  label: "Look at the top cards…",
                  hint: "P",
                  disabled: libraryEmpty,
                  onSelect: () => setLibraryDialog({ kind: "count", action: "look" }),
                },
                {
                  label: "Look at the bottom cards…",
                  hint: "Shift+P",
                  disabled: libraryEmpty,
                  onSelect: () => setLibraryDialog({ kind: "count", action: "lookBottom" }),
                },
                {
                  label: "Search library",
                  hint: "V",
                  disabled: libraryEmpty,
                  onSelect: () => setLibraryDialog({ kind: "view", mode: { kind: "search" } }),
                },
                {
                  label: "Shuffle",
                  hint: "S",
                  onSelect: () => {
                    focus.current = "@library";
                    dispatch({ type: "shuffleLibrary" });
                  },
                },
                {
                  label: "Put top cards into graveyard…",
                  disabled: libraryEmpty,
                  onSelect: () => setLibraryDialog({ kind: "count", action: "graveyard" }),
                },
                {
                  label: "Put top cards into exile…",
                  disabled: libraryEmpty,
                  onSelect: () => setLibraryDialog({ kind: "count", action: "exile" }),
                },
              ]}
            />
          )}
          {libraryDialog?.kind === "count" && (
            <PlaytestCountDialog
              action={libraryDialog.action}
              max={state.zones.library.length}
              onConfirm={(count) => confirmCount(libraryDialog.action, count)}
              onClose={closeLibraryDialog}
            />
          )}
          {libraryDialog?.kind === "view" && (
            <PlaytestLibraryView
              mode={libraryDialog.mode}
              library={state.zones.library}
              imageSource={imageSource}
              factsByEntry={factsByEntry}
              onMove={libraryMove}
              onClose={closeLibraryDialog}
              onCloseShuffle={() => {
                dispatch({ type: "shuffleLibrary" });
                closeLibraryDialog();
              }}
            />
          )}
          {counterFor && (
            <PlaytestCounterDialog
              onAdd={(kind) =>
                dispatchActions(counterFor.map((cardId) => ({ type: "addCounter", cardId, kind, delta: 1 })))
              }
              onClose={() => setCounterFor(undefined)}
            />
          )}
          {tokenDialog && (
            <PlaytestTokenDialog
              status={tokenStatus}
              tokens={tokenList}
              onCreate={createToken}
              onClose={() => setTokenDialog(undefined)}
            />
          )}
          {overlay === "menu" && (
            <SheetDialog title="Game menu" className="playtest-game-menu" onClose={() => setOverlay(undefined)}>
              <div className="playtest-menu-options">
                {playing && menuItem("Draw a card", () => dispatch({ type: "draw" }))}
                {playing && menuItem("Untap all", () => dispatch({ type: "untapAll" }))}
                {playing && menuItem("Shuffle library", () => dispatch({ type: "shuffleLibrary" }))}
                {playing &&
                  menuItem("Create token…", () => {
                    panel.current
                      ?.querySelector<HTMLElement>("[data-playtest-heading]")
                      ?.focus({ preventScroll: true });
                    openTokenDialog();
                  })}
                {playing && menuItem("Undo", () => dispatch({ type: "undo" }), !state.history.length)}
                <button
                  type="button"
                  className="sheet-option playtest-menu-item"
                  onClick={() => setOverlay("shortcuts")}
                >
                  Shortcuts
                </button>
                <button
                  type="button"
                  className="sheet-option playtest-menu-item"
                  onClick={() => setOverlay("preferences")}
                >
                  Preferences
                </button>
                <button
                  type="button"
                  className="sheet-option playtest-menu-item"
                  title="Deals a new opening hand"
                  onClick={() => {
                    setOverlay(undefined);
                    reset();
                  }}
                >
                  New game
                </button>
                <button type="button" className="sheet-option sheet-option--danger playtest-menu-item" onClick={exit}>
                  Exit
                </button>
              </div>
            </SheetDialog>
          )}
          {overlay === "preferences" && (
            <SheetDialog title="Preferences" onClose={() => setOverlay(undefined)}>
              <div className="playtest-preferences">
                <label>
                  <span>Card size</span>
                  <input
                    type="range"
                    min="60"
                    max="160"
                    value={cardSize}
                    onChange={(event) => {
                      const size = event.currentTarget.valueAsNumber;
                      setCardSize(size);
                      localStorage.setItem(CARD_SIZE_KEY, String(size));
                    }}
                  />
                  <span aria-hidden="true">{cardSize}%</span>
                </label>
                <label className="playtest-snap">
                  <input
                    type="checkbox"
                    checked={snap}
                    onChange={(event) => {
                      setSnap(event.currentTarget.checked);
                      localStorage.setItem(SNAP_KEY, String(event.currentTarget.checked));
                    }}
                  />
                  <span>Snap to grid</span>
                </label>
              </div>
              <SheetActions>
                <button type="button" className="secondary-button" onClick={() => setOverlay(undefined)}>
                  Close
                </button>
              </SheetActions>
            </SheetDialog>
          )}
          {overlay === "shortcuts" && (
            <SheetDialog
              title="Playtest shortcuts"
              className="playtest-shortcuts"
              onClose={() => setOverlay(undefined)}
            >
              {shortcutGroups.map((group) => (
                <section key={group.title} className="playtest-shortcut-group">
                  <h3>{group.title}</h3>
                  <dl className="build-key-list">
                    {group.items.map(([key, label]) => (
                      <div key={key}>
                        <dt>
                          <kbd>{key}</kbd>
                        </dt>
                        <dd>{label}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
              <SheetActions>
                <button type="button" className="secondary-button" onClick={() => setOverlay(undefined)}>
                  Close
                </button>
              </SheetActions>
            </SheetDialog>
          )}
        </>
      )}
    </dialog>
  );
}

// The commander tax coin is the command zone's count, so its label has none.
function zoneLabel(zone: Zone, count: number) {
  return zone === "command" ? zoneLabels[zone] : `${zoneLabels[zone]} (${count})`;
}

// A known mana cost fact as its string; anything else draws no pips.
function knownCost(fact: { state: string; value?: unknown } | undefined) {
  return fact?.state === "known" && typeof fact.value === "string" ? fact.value : undefined;
}

// One formula per card from its distance to the middle: an even turn per step on a gentle circle, never above 14 degrees at the ends.
const FAN_STEP = 3;
const FAN_MAX = 14;
const FAN_CURVE = 0.012;

function fanPosition(index: number, count: number): CSSProperties {
  const offset = index - (count - 1) / 2;
  const step = Math.min(FAN_STEP, FAN_MAX / Math.max(1, (count - 1) / 2));
  return {
    "--fan-angle": `${offset * step}deg`,
    "--fan-curve": (offset * step * offset * step * FAN_CURVE) / (FAN_STEP * FAN_STEP),
    "--count": count,
    zIndex: index,
  } as CSSProperties;
}
