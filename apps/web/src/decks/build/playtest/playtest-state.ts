export type Zone = "library" | "hand" | "battlefield" | "graveyard" | "exile" | "command";
type Position = { x: number; y: number };
export type TokenColor = "white" | "blue" | "black" | "red" | "green" | "multicolor" | "colorless";
export type TokenFace = {
  image?: string;
  typeLine?: string;
  power?: string;
  toughness?: string;
  color?: TokenColor;
};
export type DeckEntry = { key: string; name: string; quantity: number; isCommander: boolean; card: unknown };
export type PlayCard = {
  id: string;
  key: string;
  name: string;
  isCommander: boolean;
  isToken: boolean;
  // A made token's own face; null for deck cards and for token copies of deck cards.
  token: TokenFace | null;
  card: unknown;
  tapped: boolean;
  faceDown: boolean;
  counters: Record<string, number>;
  // Battlefield only: the card centre as a fraction of the board (0..1), so it survives a resize; z is the stacking order.
  position: Position | null;
  z: number;
  // Battlefield only: the top-level host this card is stacked behind, or null.
  attachedTo: string | null;
};
type Snapshot = {
  zones: Record<Zone, PlayCard[]>;
  phase: "mulligan" | "playing";
  mulligans: number;
  turn: number;
  life: number;
  commanderCasts: number;
  tokensMade: number;
  deck: DeckEntry[];
};
export type PlaytestState = Snapshot & { history: Snapshot[] };
type BaseAction =
  | { type: "newGame"; deck: DeckEntry[] }
  | { [K in "restart" | "mulligan" | "draw" | "untapAll" | "nextTurn" | "shuffleLibrary" | "undo"]: { type: K } }[
      | "restart"
      | "mulligan"
      | "draw"
      | "untapAll"
      | "nextTurn"
      | "shuffleLibrary"
      | "undo"]
  | { type: "keep"; bottomIds: string[] }
  | { type: "move"; cardId: string; toZone: Zone; where?: "top" | "bottom" | Position }
  | { type: "place"; cardId: string; position: Position }
  | { type: "placeMany"; positions: { cardId: string; position: Position }[] }
  | { [K in "toggleTap" | "toggleFaceDown"]: { type: K; cardId: string } }["toggleTap" | "toggleFaceDown"]
  | { type: "addCounter"; cardId: string; kind: string; delta: number }
  | { type: "attach"; cardId: string; hostId: string }
  | { type: "detach"; cardId: string; position: Position }
  | { type: "createToken"; name: string; face: TokenFace; position?: Position }
  | { type: "copyCard"; cardId: string; position?: Position }
  | { [K in "adjustLife" | "adjustCommanderCasts"]: { type: K; delta: number } }["adjustLife" | "adjustCommanderCasts"];
export type BatchAction = Exclude<BaseAction, { type: "undo" | "newGame" | "restart" | "mulligan" | "keep" }>;
export type Action = BaseAction | { type: "batch"; actions: BatchAction[] };
export type Result = { state: PlaytestState; notice: string | null };
const zoneNames: Zone[] = ["library", "hand", "battlefield", "graveyard", "exile", "command"];
const emptyZones = (): Record<Zone, PlayCard[]> => ({
  library: [],
  hand: [],
  battlefield: [],
  graveyard: [],
  exile: [],
  command: [],
});
export const initialState = (): PlaytestState => ({
  zones: emptyZones(),
  phase: "mulligan",
  mulligans: 0,
  turn: 1,
  life: 40,
  commanderCasts: 0,
  tokensMade: 0,
  history: [],
  deck: [],
});
export function defaultRng(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! / 0x100000000;
}
function shuffle(cards: PlayCard[], rng: () => number): PlayCard[] {
  const result = [...cards];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}
const clamp = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
// The first free cell of a tight grid, left to right then down, for a card played without a drop point.
function freeCell(cards: PlayCard[]): Position {
  for (let i = 0; ; i++) {
    const cell = { x: 0.1 + (i % 10) * 0.08, y: 0.2 + Math.floor(i / 10) * 0.22 };
    if (!cards.some((c) => c.position?.x === cell.x && c.position?.y === cell.y)) return cell;
  }
}
const topZ = (cards: PlayCard[]) => cards.reduce((top, c) => Math.max(top, c.z), 0) + 1;
/** The cards attached to a host, in their stack order (battlefield array order). */
export function stackOf(cards: PlayCard[], hostId: string): PlayCard[] {
  return cards.filter((card) => card.attachedTo === hostId);
}
function snapshot(state: PlaytestState): Snapshot {
  const { zones, phase, mulligans, turn, life, commanderCasts, tokensMade, deck } = state;
  return { zones, phase, mulligans, turn, life, commanderCasts, tokensMade, deck };
}
function fresh(deck: DeckEntry[], rng: () => number): Snapshot | null {
  if (
    !deck.length ||
    deck.some((e) => !Number.isSafeInteger(e.quantity) || e.quantity < 0) ||
    !deck.some((e) => e.quantity > 0) ||
    new Set(deck.map((e) => e.key)).size !== deck.length
  )
    return null;
  const zones = emptyZones();
  for (const entry of deck)
    for (let n = 1; n <= entry.quantity; n++) {
      const card: PlayCard = {
        id: `${entry.key}#${n}`,
        key: entry.key,
        name: entry.name,
        isCommander: entry.isCommander,
        isToken: false,
        token: null,
        card: entry.card,
        tapped: false,
        faceDown: false,
        counters: {},
        position: null,
        z: 0,
        attachedTo: null,
      };
      zones[entry.isCommander ? "command" : "library"].push(card);
    }
  zones.library = shuffle(zones.library, rng);
  zones.hand = zones.library.slice(0, 7);
  zones.library = zones.library.slice(7);
  return { zones, phase: "mulligan", mulligans: 0, turn: 1, life: 40, commanderCasts: 0, tokensMade: 0, deck };
}
export function reducePlaytest(state: PlaytestState, action: Action, rng: () => number = defaultRng): Result {
  const fail = (notice: string): Result => ({ state, notice });
  if (action.type === "batch") {
    let current = state;
    let succeeded = 0;
    let firstFailure: string | null = null;
    for (const inner of action.actions) {
      const result = reducePlaytest(current, inner, rng);
      if (result.notice) {
        firstFailure ??= result.notice;
        continue;
      }
      current = result.state;
      succeeded++;
    }
    if (!succeeded) return { state, notice: firstFailure };
    return {
      state: { ...current, history: [...state.history, snapshot(state)].slice(-100) },
      notice: firstFailure,
    };
  }
  if (action.type === "undo") {
    const previous = state.history.at(-1);
    return previous
      ? { state: { ...state, ...previous, history: state.history.slice(0, -1) }, notice: null }
      : fail("Nothing to undo");
  }
  let next: Snapshot = { ...snapshot(state), zones: { ...state.zones } };
  let deck = state.deck;
  if (action.type === "newGame" || action.type === "restart") {
    deck = action.type === "newGame" ? action.deck : state.deck;
    const game = fresh(deck, rng);
    if (!game) return fail("Deck is empty or invalid");
    next = game;
  } else if (action.type === "mulligan") {
    if (state.phase !== "mulligan") return fail("Already kept");
    const library = shuffle([...state.zones.library, ...state.zones.hand], rng);
    next.zones.library = library.slice(7);
    next.zones.hand = library.slice(0, 7);
    next.mulligans++;
  } else if (action.type === "keep") {
    if (
      state.phase !== "mulligan" ||
      action.bottomIds.length !== Math.max(0, state.mulligans - 1) ||
      new Set(action.bottomIds).size !== action.bottomIds.length ||
      action.bottomIds.some((id) => !state.zones.hand.some((c) => c.id === id))
    )
      return fail("Invalid bottom cards");
    next.zones.hand = state.zones.hand.filter((c) => !action.bottomIds.includes(c.id));
    next.zones.library = [
      ...state.zones.library,
      ...action.bottomIds.map((id) => state.zones.hand.find((c) => c.id === id)!),
    ];
    next.phase = "playing";
  } else if (action.type === "draw" || action.type === "nextTurn") {
    const card = state.zones.library[0];
    if (!card) return fail("Library is empty");
    next.zones.library = state.zones.library.slice(1);
    next.zones.hand = [...state.zones.hand, card];
    if (action.type === "nextTurn") {
      next.turn++;
      next.zones.battlefield = state.zones.battlefield.map((c) => ({ ...c, tapped: false }));
    }
  } else if (action.type === "untapAll")
    next.zones.battlefield = state.zones.battlefield.map((c) => ({ ...c, tapped: false }));
  else if (action.type === "shuffleLibrary") next.zones.library = shuffle(state.zones.library, rng);
  else if (action.type === "adjustLife") {
    if (!Number.isFinite(action.delta)) return fail("Invalid life adjustment");
    next.life += action.delta;
  } else if (action.type === "adjustCommanderCasts") {
    if (!Number.isInteger(action.delta) || next.commanderCasts + action.delta < 0) return fail("Invalid cast count");
    next.commanderCasts += action.delta;
  } else if (action.type === "createToken") {
    const name = action.name.trim();
    if (!name) return fail("A token needs a name");
    const battlefield = state.zones.battlefield;
    const n = state.tokensMade + 1;
    const id = `token#${n}`;
    next.tokensMade = n;
    next.zones.battlefield = [
      ...battlefield,
      {
        id,
        key: id,
        name,
        isCommander: false,
        isToken: true,
        token: action.face,
        card: null,
        tapped: false,
        faceDown: false,
        counters: {},
        position: action.position
          ? { x: clamp(action.position.x), y: clamp(action.position.y) }
          : freeCell(battlefield),
        z: topZ(battlefield),
        attachedTo: null,
      },
    ];
  } else if (action.type === "copyCard") {
    const battlefield = state.zones.battlefield;
    const card = battlefield.find((c) => c.id === action.cardId);
    if (!card) return fail("Card is not on battlefield");
    const n = state.tokensMade + 1;
    const id = `token#${n}`;
    next.tokensMade = n;
    next.zones.battlefield = [
      ...battlefield,
      {
        ...card,
        id,
        key: id,
        isCommander: false,
        isToken: true,
        tapped: false,
        faceDown: false,
        counters: {},
        position: action.position
          ? { x: clamp(action.position.x), y: clamp(action.position.y) }
          : freeCell(battlefield),
        z: topZ(battlefield),
        attachedTo: null,
      },
    ];
  } else if (action.type === "placeMany") {
    // One history entry: the group keeps its stacking order, all above the cards left alone.
    const moves = new Map(action.positions.map((p) => [p.cardId, p.position]));
    const picked = state.zones.battlefield.filter((c) => moves.has(c.id)).sort((a, b) => a.z - b.z);
    if (!picked.length) return fail("Card is not on battlefield");
    const base = topZ(state.zones.battlefield.filter((c) => !moves.has(c.id)));
    const zs = new Map(picked.map((c, i) => [c.id, base + i]));
    next.zones.battlefield = state.zones.battlefield.map((c) => {
      const to = moves.get(c.id);
      return to ? { ...c, position: { x: clamp(to.x), y: clamp(to.y) }, z: zs.get(c.id)!, attachedTo: null } : c;
    });
  } else if (action.type === "attach") {
    const battlefield = state.zones.battlefield;
    const card = battlefield.find((c) => c.id === action.cardId);
    const hostCard = battlefield.find((c) => c.id === action.hostId);
    if (!card || !hostCard) return fail("Card is not on battlefield");
    if (card.id === hostCard.id) return fail("Card is already in this stack");
    // Never chains: attaching to an attached card uses its top-level host.
    let host = hostCard;
    const seen = new Set<string>([host.id]);
    while (host.attachedTo) {
      if (seen.has(host.attachedTo)) break;
      const parent = battlefield.find((c) => c.id === host.attachedTo);
      if (!parent) break;
      host = parent;
      seen.add(host.id);
    }
    if (host.id === card.id) return fail("Card is already in this stack");
    const moved = [card, ...stackOf(battlefield, card.id)];
    const movedIds = new Set(moved.map((c) => c.id));
    const hostZ = topZ(battlefield);
    next.zones.battlefield = [
      ...battlefield.filter((c) => !movedIds.has(c.id)).map((c) => (c.id === host.id ? { ...c, z: hostZ } : c)),
      ...moved.map((c) => ({ ...c, attachedTo: host.id })),
    ];
  } else if (action.type === "detach") {
    const battlefield = state.zones.battlefield;
    const card = battlefield.find((c) => c.id === action.cardId);
    if (!card) return fail("Card is not on battlefield");
    const z = topZ(battlefield);
    next.zones.battlefield = battlefield.map((c) =>
      c.id === card.id
        ? {
            ...c,
            attachedTo: null,
            position: { x: clamp(action.position.x), y: clamp(action.position.y) },
            z,
          }
        : c,
    );
  } else {
    const source = zoneNames.find((zone) => state.zones[zone].some((c) => c.id === action.cardId));
    if (!source) return fail("Unknown card");
    const card = state.zones[source].find((c) => c.id === action.cardId)!;
    if (action.type === "move") {
      if (!zoneNames.includes(action.toZone)) return fail("Unknown zone");
      const leavesBattlefield = source === "battlefield" && action.toZone !== "battlefield";
      const moved = leavesBattlefield
        ? { ...card, tapped: false, faceDown: false, counters: {}, position: null, z: 0, attachedTo: null }
        : card;
      if (source === "battlefield") {
        const stack = leavesBattlefield ? stackOf(state.zones.battlefield, card.id) : [];
        if (stack.length) {
          const [first, ...rest] = stack;
          const restIds = new Set(rest.map((c) => c.id));
          next.zones.battlefield = state.zones.battlefield
            .filter((c) => c.id !== card.id)
            .map((c) =>
              c.id === first!.id
                ? { ...c, attachedTo: null, position: card.position, z: card.z }
                : restIds.has(c.id)
                  ? { ...c, attachedTo: first!.id }
                  : c,
            );
        } else next.zones.battlefield = state.zones.battlefield.filter((c) => c.id !== card.id);
      } else next.zones[source] = state.zones[source].filter((c) => c.id !== card.id);
      const others = state.zones.battlefield.filter((c) => c.id !== card.id);
      const positioned =
        action.toZone === "battlefield"
          ? {
              ...moved,
              attachedTo: null,
              position:
                typeof action.where === "object"
                  ? { x: clamp(action.where.x), y: clamp(action.where.y) }
                  : source === "battlefield" && card.position
                    ? card.position
                    : freeCell(others),
              z: topZ(others),
            }
          : moved;
      // A token that would leave the battlefield for any zone ceases to exist instead.
      if (!card.isToken || action.toZone === "battlefield") {
        const target = next.zones[action.toZone];
        next.zones[action.toZone] =
          action.toZone === "library" && action.where === "top" ? [positioned, ...target] : [...target, positioned];
      }
      if (source === "command" && action.toZone !== "command" && card.isCommander) next.commanderCasts++;
    } else {
      if (source !== "battlefield") return fail("Card is not on battlefield");
      let updated: PlayCard;
      if (action.type === "place")
        updated = {
          ...card,
          attachedTo: null,
          position: { x: clamp(action.position.x), y: clamp(action.position.y) },
        };
      else if (action.type === "toggleTap") updated = { ...card, tapped: !card.tapped };
      else if (action.type === "toggleFaceDown") updated = { ...card, faceDown: !card.faceDown };
      else {
        const count = (card.counters[action.kind] ?? 0) + action.delta;
        if (!action.kind || !Number.isInteger(action.delta) || count < 0) return fail("Invalid counter");
        const counters = { ...card.counters };
        if (count === 0) delete counters[action.kind];
        else counters[action.kind] = count;
        updated = { ...card, counters };
      }
      // Touching a card raises it above the others.
      const raised = { ...updated, z: topZ(state.zones.battlefield) };
      next.zones.battlefield = state.zones.battlefield.map((c) => (c.id === card.id ? raised : c));
    }
  }
  return { state: { ...next, deck, history: [...state.history, snapshot(state)].slice(-100) }, notice: null };
}
