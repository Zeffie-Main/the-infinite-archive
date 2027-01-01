import { expect, it } from "vitest";
import {
  defaultRng,
  initialState,
  reducePlaytest,
  stackOf,
  type Action,
  type DeckEntry,
  type PlaytestState,
} from "./playtest-state.js";

const deck: DeckEntry[] = [
  { key: "c", name: "Commander", quantity: 1, isCommander: true, card: { image: "c" } },
  { key: "a", name: "Card", quantity: 25, isCommander: false, card: { image: "a" } },
];
const rng = () => 0.42;
const act = (state: PlaytestState, action: Action) => reducePlaytest(state, action, rng);
const game = () => act(initialState(), { type: "newGame", deck }).state;
const move = (state: PlaytestState, cardId: string, toZone: "battlefield" | "graveyard" | "library") =>
  act(state, { type: "move", cardId, toZone });

it("conserves every card across a fixed random sequence", () => {
  let state = game();
  let seed = 7;
  for (let i = 0; i < 500; i++) {
    seed = (seed * 16807) % 2147483647;
    const cards = Object.values(state.zones).flat();
    const card = cards[seed % cards.length]!;
    const other = cards[(seed * 7 + 3) % cards.length]!;
    const actions: Action[] = [
      {
        type: "move",
        cardId: card.id,
        toZone: ["library", "hand", "battlefield", "graveyard", "exile", "command"][seed % 6] as "library",
      },
      { type: "draw" },
      { type: "shuffleLibrary" },
      { type: "undo" },
      { type: "mulligan" },
      { type: "attach", cardId: card.id, hostId: other.id },
      { type: "detach", cardId: card.id, position: { x: 0.5, y: 0.5 } },
      {
        type: "batch",
        actions: [
          { type: "move", cardId: card.id, toZone: "battlefield" },
          { type: "move", cardId: other.id, toZone: "graveyard" },
          { type: "toggleTap", cardId: card.id },
        ],
      },
      { type: "copyCard", cardId: card.id },
      { type: "createToken", name: "Soldier", face: { power: "1", toughness: "1", color: "white" } },
    ];
    state = act(state, actions[seed % actions.length]!).state;
    const all = Object.values(state.zones).flat();
    const deckCards = all.filter((card) => !card.isToken);
    expect(deckCards).toHaveLength(26);
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    expect(
      Object.entries(state.zones).every(([zone, cards]) => zone === "battlefield" || cards.every((c) => !c.isToken)),
    ).toBe(true);
  }
});

it("applies the free mulligan and ordered bottom cards and rejects invalid keeps", () => {
  for (const count of [0, 1, 2, 3]) {
    let state = game();
    for (let i = 0; i < count; i++) state = act(state, { type: "mulligan" }).state;
    const ids = state.zones.hand
      .slice(0, Math.max(0, count - 1))
      .map((c) => c.id)
      .reverse();
    const bad = act(state, { type: "keep", bottomIds: [...ids, "missing"] });
    expect(bad.notice).toBeTruthy();
    expect(bad.state).toBe(state);
    const result = act(state, { type: "keep", bottomIds: ids });
    expect(result.notice).toBeNull();
    expect(result.state.phase).toBe("playing");
    if (ids.length) expect(result.state.zones.library.slice(-ids.length).map((c) => c.id)).toEqual(ids);
  }
});

it("reports failures without changing state and permits no commander", () => {
  const empty = initialState();
  for (const action of [
    { type: "draw" },
    { type: "undo" },
    { type: "newGame", deck: [] },
    { type: "move", cardId: "missing", toZone: "hand" },
  ] as Action[]) {
    const result = act(empty, action);
    expect(result.notice).toBeTruthy();
    expect(result.state).toBe(empty);
  }
  const state = game();
  const id = state.zones.hand[0]!.id;
  const field = move(state, id, "battlefield").state;
  const result = act(field, { type: "addCounter", cardId: id, kind: "+1", delta: -1 });
  expect(result.notice).toBeTruthy();
  expect(result.state).toBe(field);
  expect(act(initialState(), { type: "newGame", deck: [deck[1]!] }).state.zones.command).toEqual([]);
});

it("advances turn one, untaps and draws", () => {
  let state = game();
  const id = state.zones.hand[0]!.id;
  state = move(state, id, "battlefield").state;
  state = act(state, { type: "toggleTap", cardId: id }).state;
  const result = act(state, { type: "nextTurn" }).state;
  expect(result.turn).toBe(2);
  expect(result.zones.hand).toHaveLength(state.zones.hand.length + 1);
  expect(result.zones.battlefield[0]!.tapped).toBe(false);
});

it("undoes every action and restores draw order", () => {
  let state = game();
  const id = state.zones.hand[0]!.id;
  const steps: Action[] = [
    { type: "mulligan" },
    { type: "keep", bottomIds: [] },
    { type: "draw" },
    { type: "move", cardId: id, toZone: "battlefield" },
  ];
  // Use the current hand after the mulligan, since the old hand may change.
  for (const action of steps.slice(0, 3)) {
    const result = act(state, action);
    expect(result.notice).toBeNull();
    expect(act(result.state, { type: "undo" }).state).toEqual(state);
    state = result.state;
  }
  const first = act(state, { type: "draw" });
  const undone = act(first.state, { type: "undo" }).state;
  expect(act(undone, { type: "draw" }).state.zones.hand.at(-1)).toEqual(first.state.zones.hand.at(-1));
  const fieldId = state.zones.hand[0]!.id;
  const actions: Action[] = [
    { type: "move", cardId: fieldId, toZone: "battlefield" },
    { type: "toggleTap", cardId: fieldId },
    { type: "untapAll" },
    { type: "nextTurn" },
    { type: "shuffleLibrary" },
    { type: "adjustLife", delta: -3 },
    { type: "addCounter", cardId: fieldId, kind: "charge", delta: 1 },
    { type: "toggleFaceDown", cardId: fieldId },
    { type: "adjustCommanderCasts", delta: 1 },
    { type: "restart" },
    { type: "newGame", deck },
  ];
  for (const action of actions) {
    const result = act(state, action);
    expect(result.notice, action.type).toBeNull();
    expect(act(result.state, { type: "undo" }).state).toEqual(state);
    state = result.state;
  }
});

it("produces identical games with identical random sequences", () => {
  expect(game()).toEqual(game());
});

it("default RNG produces a value in range", () => {
  expect(defaultRng()).toBeGreaterThanOrEqual(0);
  expect(defaultRng()).toBeLessThan(1);
});

it("keeps a dropped battlefield card where it was put, clamped to the board, and raises the touched card", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const [a, b] = state.zones.hand.slice(0, 2).map((c) => c.id) as [string, string];
  state = act(state, { type: "move", cardId: a, toZone: "battlefield", where: { x: 0.9, y: 0.1 } }).state;
  state = act(state, { type: "move", cardId: b, toZone: "battlefield", where: { x: 2, y: -1 } }).state;
  const onField = (id: string) => state.zones.battlefield.find((c) => c.id === id)!;
  expect(onField(a).position).toEqual({ x: 0.9, y: 0.1 });
  expect(onField(b).position).toEqual({ x: 1, y: 0 });
  expect(onField(b).z).toBeGreaterThan(onField(a).z);
  const placed = act(state, { type: "place", cardId: a, position: { x: 0.25, y: 0.75 } });
  state = placed.state;
  expect(onField(a).position).toEqual({ x: 0.25, y: 0.75 });
  expect(onField(a).z).toBeGreaterThan(onField(b).z);
  state = act(state, { type: "toggleTap", cardId: b }).state;
  expect(onField(b).z).toBeGreaterThan(onField(a).z);
  expect(onField(b).position).toEqual({ x: 1, y: 0 });
  expect(act(placed.state, { type: "undo" }).state.zones.battlefield.find((c) => c.id === a)!.position).toEqual({
    x: 0.9,
    y: 0.1,
  });
  expect(act(state, { type: "move", cardId: a, toZone: "graveyard" }).state.zones.graveyard[0]).toMatchObject({
    position: null,
    z: 0,
  });
});

it("plays a card without a drop point into the first free grid cell and rejects placing off the battlefield", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const [a, b] = state.zones.hand.slice(0, 2).map((c) => c.id) as [string, string];
  state = move(state, a, "battlefield").state;
  state = move(state, b, "battlefield").state;
  const [first, second] = state.zones.battlefield.map((c) => c.position);
  expect(first).not.toBeNull();
  expect(second).not.toEqual(first);
  const rest = state.zones.hand[0]!.id;
  const rejected = act(state, { type: "place", cardId: rest, position: { x: 0.5, y: 0.5 } });
  expect(rejected.notice).toBe("Card is not on battlefield");
  expect(rejected.state).toBe(state);
});

it("flips a battlefield card face down and up, and turns it face up when it leaves", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const id = state.zones.hand[0]!.id;
  state = move(state, id, "battlefield").state;
  state = act(state, { type: "toggleFaceDown", cardId: id }).state;
  expect(state.zones.battlefield[0]!.faceDown).toBe(true);
  state = act(state, { type: "toggleFaceDown", cardId: id }).state;
  expect(state.zones.battlefield[0]!.faceDown).toBe(false);
  state = act(state, { type: "toggleFaceDown", cardId: id }).state;
  expect(move(state, id, "graveyard").state.zones.graveyard[0]!.faceDown).toBe(false);
});

it("counts commander tax up and down and never below zero", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  expect(act(state, { type: "adjustCommanderCasts", delta: -1 }).notice).toBe("Invalid cast count");
  state = act(state, { type: "adjustCommanderCasts", delta: 1 }).state;
  state = act(state, { type: "adjustCommanderCasts", delta: 1 }).state;
  expect(state.commanderCasts).toBe(2);
  expect(act(state, { type: "adjustCommanderCasts", delta: -1 }).state.commanderCasts).toBe(1);
});

it("applies a batch as one undo step, skips failed actions and keeps every card", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const [a, b] = state.zones.hand.slice(0, 2).map((card) => card.id) as [string, string];
  const before = state;
  state = act(state, {
    type: "batch",
    actions: [
      { type: "move", cardId: a, toZone: "battlefield" },
      { type: "move", cardId: "missing", toZone: "hand" },
      { type: "move", cardId: b, toZone: "graveyard" },
      { type: "toggleTap", cardId: a },
    ],
  }).state;
  expect(state.history).toHaveLength(before.history.length + 1);
  expect(state.zones.battlefield.find((card) => card.id === a)?.tapped).toBe(true);
  expect(state.zones.graveyard.some((card) => card.id === b)).toBe(true);
  expect(Object.values(state.zones).flat()).toHaveLength(26);
  expect(
    new Set(
      Object.values(state.zones)
        .flat()
        .map((card) => card.id),
    ).size,
  ).toBe(26);
  const undone = act(state, { type: "undo" }).state;
  expect(undone.zones).toEqual(before.zones);
  const failed = act(state, {
    type: "batch",
    actions: [
      { type: "move", cardId: "missing", toZone: "hand" },
      { type: "toggleTap", cardId: "missing2" },
    ],
  });
  expect(failed.state).toBe(state);
  expect(failed.notice).toBe("Unknown card");
  const partial = act(state, {
    type: "batch",
    actions: [{ type: "move", cardId: "missing", toZone: "hand" }, { type: "untapAll" }],
  });
  expect(partial.notice).toBe("Unknown card");
  expect(partial.state.history).toHaveLength(state.history.length + 1);
});

it("attaches cards into one flat stack, carries a host's stack, detaches and rehosts on leave", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const [a, b, c, d] = state.zones.hand.slice(0, 4).map((card) => card.id) as [string, string, string, string];
  for (const id of [a, b, c, d])
    state = act(state, { type: "move", cardId: id, toZone: "battlefield", where: { x: 0.5, y: 0.5 } }).state;
  state = act(state, { type: "place", cardId: a, position: { x: 0.2, y: 0.3 } }).state;
  const at = (current: PlaytestState, id: string) => current.zones.battlefield.find((card) => card.id === id)!;
  // Attach b behind a.
  let before = state;
  state = act(state, { type: "attach", cardId: b, hostId: a }).state;
  expect(at(state, b).attachedTo).toBe(a);
  expect(at(state, a).z).toBeGreaterThan(at(state, d).z);
  expect(act(state, { type: "undo" }).state.zones).toEqual(before.zones);
  // Attaching to an attached card joins its host, behind the existing stack.
  before = state;
  state = act(state, { type: "attach", cardId: c, hostId: b }).state;
  expect(at(state, c).attachedTo).toBe(a);
  expect(stackOf(state.zones.battlefield, a).map((card) => card.id)).toEqual([b, c]);
  expect(act(state, { type: "undo" }).state.zones).toEqual(before.zones);
  // Attaching a host with its own stack carries the whole stack, after it.
  state = act(state, { type: "attach", cardId: c, hostId: a }).state;
  before = state;
  state = act(state, { type: "attach", cardId: a, hostId: d }).state;
  expect(at(state, a).attachedTo).toBe(d);
  expect(at(state, b).attachedTo).toBe(d);
  expect(at(state, c).attachedTo).toBe(d);
  expect(stackOf(state.zones.battlefield, d).map((card) => card.id)).toEqual([a, b, c]);
  expect(at(state, d).z).toBeGreaterThan(at(state, a).z);
  expect(act(state, { type: "undo" }).state.zones).toEqual(before.zones);
  // A host cannot be stacked behind its own stack card.
  const cycle = act(state, { type: "attach", cardId: d, hostId: a });
  expect(cycle.notice).toBe("Card is already in this stack");
  expect(cycle.state).toBe(state);
  // Detach puts the card at the given place on top.
  const afterDetach = act(state, { type: "detach", cardId: b, position: { x: 0.3, y: 0.4 } }).state;
  expect(at(afterDetach, b).attachedTo).toBeNull();
  expect(at(afterDetach, b).position).toEqual({ x: 0.3, y: 0.4 });
  expect(at(afterDetach, b).z).toBeGreaterThan(Math.max(...afterDetach.zones.battlefield.map((card) => card.z)) - 1);
  expect(at(afterDetach, b).z).toBeGreaterThan(at(afterDetach, a).z);
  expect(act(afterDetach, { type: "undo" }).state.zones).toEqual(state.zones);
  // A host that leaves the battlefield gives its place and z to the first card of its stack.
  before = state;
  const hostBefore = at(state, d);
  const afterLeave = act(state, { type: "move", cardId: d, toZone: "graveyard" }).state;
  const first = at(afterLeave, a);
  expect(afterLeave.zones.graveyard.find((card) => card.id === d)!.attachedTo).toBeNull();
  expect(first.attachedTo).toBeNull();
  expect(first.position).toEqual(hostBefore.position);
  expect(first.z).toBe(hostBefore.z);
  expect(at(afterLeave, b).attachedTo).toBe(a);
  expect(at(afterLeave, c).attachedTo).toBe(a);
  expect(stackOf(afterLeave.zones.battlefield, a).map((card) => card.id)).toEqual([b, c]);
  expect(act(afterLeave, { type: "undo" }).state.zones).toEqual(before.zones);
  // Place detaches a card that is moved alone.
  const movedAlone = act(state, { type: "place", cardId: b, position: { x: 0.6, y: 0.6 } }).state;
  expect(at(movedAlone, b).attachedTo).toBeNull();
});

it("creates a trimmed token on top of the battlefield and rejects an empty name", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const face = { power: "1", toughness: "1", color: "white" as const };
  const result = act(state, { type: "createToken", name: "  Soldier  ", face });
  expect(result.notice).toBeNull();
  expect(result.state.tokensMade).toBe(1);
  const token = result.state.zones.battlefield.at(-1)!;
  expect(token).toMatchObject({
    id: "token#1",
    key: "token#1",
    name: "Soldier",
    isToken: true,
    token: face,
    isCommander: false,
    tapped: false,
    faceDown: false,
    counters: {},
    attachedTo: null,
    position: { x: 0.1, y: 0.2 },
  });
  expect(token.z).toBeGreaterThan(0);
  expect(act(result.state, { type: "undo" }).state.tokensMade).toBe(0);
  expect(act(result.state, { type: "undo" }).state.zones.battlefield.some((card) => card.isToken)).toBe(false);
  const clamped = act(result.state, { type: "createToken", name: "Goblin", face, position: { x: 2, y: -1 } });
  expect(clamped.state.zones.battlefield.at(-1)).toMatchObject({ id: "token#2", position: { x: 1, y: 0 } });
  expect(clamped.state.tokensMade).toBe(2);
  const empty = act(result.state, { type: "createToken", name: "   ", face });
  expect(empty.notice).toBe("A token needs a name");
  expect(empty.state).toBe(result.state);
});

it("copies a battlefield card as a token copy and rejects a card not on the battlefield", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const cardId = state.zones.hand[0]!.id;
  state = act(state, { type: "move", cardId, toZone: "battlefield", where: { x: 0.3, y: 0.4 } }).state;
  state = act(state, { type: "addCounter", cardId, kind: "+1/+1", delta: 2 }).state;
  const original = state.zones.battlefield.find((card) => card.id === cardId)!;
  const result = act(state, { type: "copyCard", cardId });
  expect(result.notice).toBeNull();
  const copy = result.state.zones.battlefield.find((card) => card.id === "token#1")!;
  expect(copy).toMatchObject({
    id: "token#1",
    key: "token#1",
    name: original.name,
    card: original.card,
    token: null,
    isToken: true,
    isCommander: false,
    tapped: false,
    faceDown: false,
    counters: {},
    attachedTo: null,
    position: { x: 0.1, y: 0.2 },
  });
  expect(copy.z).toBeGreaterThan(original.z);
  expect(act(result.state, { type: "undo" }).state.tokensMade).toBe(0);
  expect(act(result.state, { type: "undo" }).state.zones.battlefield.some((card) => card.id === "token#1")).toBe(false);
  expect(act(state, { type: "copyCard", cardId: "missing" }).notice).toBe("Card is not on battlefield");
  expect(act(state, { type: "copyCard", cardId: state.zones.hand[1]!.id }).notice).toBe("Card is not on battlefield");
  const tokenState = act(state, {
    type: "createToken",
    name: "Soldier",
    face: { typeLine: "Token Creature — Soldier", power: "1", toughness: "1", color: "white" },
  }).state;
  const copyOfToken = act(tokenState, { type: "copyCard", cardId: "token#1" }).state.zones.battlefield.find(
    (card) => card.id === "token#2",
  )!;
  expect(copyOfToken).toMatchObject({
    name: "Soldier",
    isToken: true,
    isCommander: false,
    token: { typeLine: "Token Creature — Soldier", power: "1", toughness: "1", color: "white" },
  });
});

it("makes a token cease to exist in every non-battlefield zone and undo restores it with its counters", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  state = act(state, {
    type: "createToken",
    name: "Soldier",
    face: { typeLine: "Token Creature — Soldier", power: "1", toughness: "1", color: "white" },
  }).state;
  const tokenId = state.zones.battlefield.find((card) => card.isToken)!.id;
  state = act(state, { type: "addCounter", cardId: tokenId, kind: "+1/+1", delta: 1 }).state;
  for (const zone of ["library", "hand", "graveyard", "exile", "command"] as const) {
    const result = act(state, { type: "move", cardId: tokenId, toZone: zone });
    expect(result.notice).toBeNull();
    expect(result.state.zones.battlefield.some((card) => card.id === tokenId)).toBe(false);
    for (const other of ["library", "hand", "battlefield", "graveyard", "exile", "command"] as const)
      expect(
        result.state.zones[other].some((card) => card.id === tokenId),
        zone,
      ).toBe(false);
    const undone = act(result.state, { type: "undo" }).state;
    const restored = undone.zones.battlefield.find((card) => card.id === tokenId)!;
    expect(restored.counters).toEqual({ "+1/+1": 1 });
    expect(undone.tokensMade).toBe(state.tokensMade);
  }
});

it("re-hosts a card stacked behind a token when the token leaves", () => {
  let state = act(game(), { type: "keep", bottomIds: [] }).state;
  const cardId = state.zones.hand[0]!.id;
  state = act(state, { type: "move", cardId, toZone: "battlefield", where: { x: 0.4, y: 0.5 } }).state;
  state = act(state, { type: "createToken", name: "Soldier", face: {} }).state;
  const tokenId = state.zones.battlefield.find((card) => card.isToken)!.id;
  state = act(state, { type: "attach", cardId, hostId: tokenId }).state;
  const tokenBefore = state.zones.battlefield.find((card) => card.id === tokenId)!;
  expect(state.zones.battlefield.find((card) => card.id === cardId)!.attachedTo).toBe(tokenId);
  const result = act(state, { type: "move", cardId: tokenId, toZone: "graveyard" });
  expect(result.notice).toBeNull();
  expect(result.state.zones.battlefield.some((card) => card.id === tokenBefore.id)).toBe(false);
  expect(result.state.zones.graveyard.some((card) => card.id === tokenBefore.id)).toBe(false);
  const host = result.state.zones.battlefield.find((card) => card.id === cardId)!;
  expect(host.attachedTo).toBeNull();
  expect(host.position).toEqual(tokenBefore.position);
  expect(host.z).toBe(tokenBefore.z);
  expect(
    act(result.state, { type: "undo" }).state.zones.battlefield.find((card) => card.id === cardId)!.attachedTo,
  ).toBe(tokenBefore.id);
});

it("keeps a copied commander out of commander casts and token ids unique after undo", () => {
  let state = game();
  const commanderId = state.zones.command[0]!.id;
  state = act(state, { type: "move", cardId: commanderId, toZone: "battlefield" }).state;
  state = act(state, { type: "copyCard", cardId: commanderId }).state;
  const copy = state.zones.battlefield.find((card) => card.isToken)!;
  expect(copy.isCommander).toBe(false);
  const casts = state.commanderCasts;
  const moved = act(state, { type: "move", cardId: copy.id, toZone: "command" });
  expect(moved.notice).toBeNull();
  expect(moved.state.commanderCasts).toBe(casts);
  let tokens = act(game(), { type: "keep", bottomIds: [] }).state;
  tokens = act(tokens, { type: "createToken", name: "A", face: {} }).state;
  tokens = act(tokens, { type: "createToken", name: "B", face: {} }).state;
  tokens = act(tokens, { type: "undo" }).state;
  tokens = act(tokens, { type: "createToken", name: "C", face: {} }).state;
  const ids = tokens.zones.battlefield.map((card) => card.id);
  expect(ids).toEqual(["token#1", "token#2"]);
  expect(new Set(ids).size).toBe(ids.length);
});

it("starts a new game with no tokens and no tokens made", () => {
  const state = game();
  expect(state.tokensMade).toBe(0);
  expect(
    Object.values(state.zones)
      .flat()
      .some((card) => card.isToken),
  ).toBe(false);
  expect(
    Object.values(state.zones)
      .flat()
      .every((card) => card.token === null),
  ).toBe(true);
});

it("placeMany moves a group above the rest in its own order as one undo step", () => {
  let state = game();
  const [a, b, c] = state.zones.library.slice(0, 3).map((card) => card.id);
  const [d] = state.zones.hand.map((card) => card.id);
  for (const id of [a!, b!, c!]) state = move(state, id, "battlefield").state;
  state = act(state, { type: "place", cardId: a!, position: { x: 0.1, y: 0.1 } }).state; // a is now above b and c
  const before = state;
  state = act(state, {
    type: "placeMany",
    positions: [
      { cardId: b!, position: { x: 0.5, y: 0.5 } },
      { cardId: a!, position: { x: 0.6, y: 2 } },
      { cardId: d!, position: { x: 0.9, y: 0.9 } }, // in hand: ignored
    ],
  }).state;
  const field = state.zones.battlefield;
  const at = (id: string) => field.find((card) => card.id === id)!;
  expect(at(a!).position).toEqual({ x: 0.6, y: 1 });
  expect(at(b!).position).toEqual({ x: 0.5, y: 0.5 });
  expect(at(c!).position).toEqual(before.zones.battlefield.find((card) => card.id === c!)!.position);
  expect(at(b!).z).toBeGreaterThan(at(c!).z);
  expect(at(a!).z).toBeGreaterThan(at(b!).z);
  expect(state.zones.hand.some((card) => card.id === d!)).toBe(true);
  expect(act(state, { type: "placeMany", positions: [{ cardId: d!, position: { x: 0, y: 0 } }] }).notice).toBe(
    "Card is not on battlefield",
  );
  expect(act(state, { type: "undo" }).state.zones).toEqual(before.zones);
});
