// @vitest-environment happy-dom
import { type DeckEntry, deckEntryIdSchema, oracleIdSchema } from "@mtg-tool/shared";
import { act, type ComponentProps, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DeckContextMenu } from "../deck-context-menu.js";
import type { DeckEntryFacts } from "../deck-facts.js";
import { DeckCanvas } from "./deck-canvas.js";

const main: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  name: "Example One",
  board: "mainboard",
  quantity: 2,
  identity: { state: "known", oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000001") },
  printing: { state: "unlocked" },
};
const side: DeckEntry = {
  ...main,
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000002"),
  name: "Example Two",
  board: "sideboard",
  quantity: 1,
};
const unknown = { state: "unknown", reason: "not-provided" } as const;
const fact: DeckEntryFacts = {
  entryId: main.entryId,
  art: unknown,
  colors: unknown,
  manaCost: unknown,
  rarity: unknown,
  set: unknown,
  manaValue: { state: "known", value: 3 },
  type: { state: "known", value: "Artifact" },
};
const props = {
  entries: [main, side],
  facts: new Map([[main.entryId, fact]]),
  view: "stacks",
  group: "type",
  sort: "name",
  direction: "asc",
  imageSource: () => undefined,
  onImageError: () => {},
  onOpenCard: () => {},
} satisfies ComponentProps<typeof DeckCanvas>;

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("read-only stacks regroup by known type and mana value without edit controls", async () => {
  await act(async () => root.render(<DeckCanvas {...props} />));
  const mainboard = container.querySelector('[aria-label="Mainboard"]');
  expect(mainboard?.querySelector("h4")?.textContent).toBe("Artifact");
  expect(container.querySelectorAll('[aria-haspopup="menu"], [draggable="true"]')).toHaveLength(0);
  await act(async () => root.render(<DeckCanvas {...props} group="manaValue" />));
  expect(mainboard?.querySelector("h4")?.textContent).toBe("3");
});

test("editable stacks add and remove one copy without opening the card or its menu", async () => {
  const quantity = vi.fn();
  const open = vi.fn();
  const actions = vi.fn();
  await act(async () =>
    root.render(<DeckCanvas {...props} onOpenCard={open} onQuantity={quantity} edits={{ onActions: actions }} />),
  );
  expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(0);
  const add = container.querySelector<HTMLButtonElement>('[aria-label="Add one Example One"]')!;
  const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove one Example One"]')!;
  expect([
    add.querySelector(".ui-icon")?.getAttribute("data-icon"),
    remove.querySelector(".ui-icon")?.getAttribute("data-icon"),
  ]).toEqual(["plus", "minus"]);
  expect([add.textContent, remove.textContent]).toEqual(["", ""]);
  expect(add.className).toContain("card-flip-button");
  expect(add.getAttribute("draggable")).toBe("false");
  await act(async () => add.click());
  expect(quantity).toHaveBeenLastCalledWith(main, 1);
  await act(async () => remove.click());
  expect(quantity).toHaveBeenLastCalledWith(main, -1);
  expect(open).not.toHaveBeenCalled();
  const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(async () => add.dispatchEvent(menu));
  expect(menu.defaultPrevented).toBe(true);
  expect(actions).not.toHaveBeenCalled();
});

test("read-only stacks and commanders show no quantity controls", async () => {
  await act(async () => root.render(<DeckCanvas {...props} />));
  expect(container.querySelectorAll(".card-stack-quantity-controls")).toHaveLength(0);
  await act(async () =>
    root.render(
      <DeckCanvas {...props} entries={[{ ...main, board: "commander" }]} onQuantity={() => {}} group="none" />,
    ),
  );
  expect(container.querySelectorAll(".card-stack-quantity-controls")).toHaveLength(0);
});

test("the card actions menu moves the entry to the chosen board", async () => {
  const move = vi.fn();
  function EditableCanvas() {
    const [entry, setEntry] = useState<DeckEntry>();
    return (
      <>
        <DeckCanvas {...props} edits={{ onActions: setEntry }} />
        {entry && (
          <DeckContextMenu
            entry={entry}
            x={0}
            y={0}
            onClose={() => setEntry(undefined)}
            onMove={(board) => {
              move(entry.entryId, board);
              setEntry(undefined);
            }}
          />
        )}
      </>
    );
  }
  await act(async () => root.render(<EditableCanvas />));
  const action = container.querySelector<HTMLButtonElement>('[aria-label="View Example One card details, quantity 2"]');
  await act(async () => action?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  const moveMenu = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent === "Move to…",
  );
  expect(moveMenu).toBeDefined();
  await act(async () => moveMenu?.click());
  const moveItem = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Move to"] [role="menuitem"]')].find(
    (item) => item.textContent === "Sideboard",
  );
  expect(moveItem).toBeDefined();
  await act(async () => moveItem?.click());
  expect(move.mock.calls).toEqual([[main.entryId, "sideboard"]]);
});

test("considering entries appear under Maybeboard with their quantity", async () => {
  await act(async () => root.render(<DeckCanvas {...props} entries={[{ ...main, board: "considering" }]} />));
  const board = container.querySelector('[aria-label="Maybeboard"]');
  expect(board?.querySelector("h3")?.textContent).toContain("2");
  expect(board?.textContent).toContain("Example One");
  expect(container.textContent).not.toContain("Considering");
});

test("long stacks continue in columns of twelve entries", async () => {
  const entries = Array.from({ length: 40 }, (_, index) => ({
    ...main,
    entryId: deckEntryIdSchema.parse(`10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`),
    name: `Card ${index}`,
  }));
  await act(async () => root.render(<DeckCanvas {...props} entries={entries} facts={new Map()} group="type" />));
  const cells = container.querySelectorAll('[aria-label="Mainboard"] .build-group');
  expect(cells).toHaveLength(4);
  expect(container.querySelectorAll('[aria-label="Mainboard"] .build-type')).toHaveLength(1);
  expect(Array.from(cells, (cell) => cell.querySelectorAll(".card-stack-item").length)).toEqual([12, 12, 12, 4]);
  expect(container.querySelectorAll('[aria-label="Mainboard"] .build-type > h4')).toHaveLength(1);
  expect(Array.from(cells, (cell) => cell.classList.contains("build-group--end"))).toEqual([false, false, false, true]);
});

test("stacks selection shows checkboxes and toggles instead of opening", async () => {
  const toggle = vi.fn();
  const open = vi.fn();
  await act(async () =>
    root.render(
      <DeckCanvas {...props} onOpenCard={open} selection={{ selected: new Set([main.entryId]), onToggle: toggle }} />,
    ),
  );
  const boxes = [...container.querySelectorAll<HTMLInputElement>("input.build-select-box")];
  expect(boxes.map((box) => [box.getAttribute("aria-label"), box.checked])).toEqual([
    ["Select Example One", true],
    ["Select Example Two", false],
  ]);
  await act(async () => boxes[1]?.click());
  expect(toggle).toHaveBeenLastCalledWith(side.entryId);
  await act(async () => container.querySelector<HTMLElement>(`[data-entry-id="${main.entryId}"] button`)?.click());
  expect(open).not.toHaveBeenCalled();
});

test("flowing boards: one list of groups, Sideboard and Maybeboard follow as titled groups, empty boards show nothing", async () => {
  const maybe = {
    ...main,
    entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000003"),
    name: "Example Three",
    board: "maybeboard" as const,
  };
  const flowProps = {
    ...props,
    entries: [main, side, maybe],
    flowBoards: true,
    edits: { onActions: () => {} },
  };
  await act(async () => root.render(<DeckCanvas {...flowProps} />));
  expect(container.querySelectorAll("section")).toHaveLength(1);
  expect(container.querySelectorAll("h4")).toHaveLength(0);
  expect([...container.querySelectorAll(".build-type > h3")].map((heading) => heading.textContent)).toEqual([
    "Artifact",
    "Sideboard 1",
    "Maybeboard 2",
  ]);
  const sideGroup = container.querySelector('[role="region"][aria-label="Sideboard"]')!;
  expect(sideGroup.textContent).toContain("Example Two");
  // Failure case: no sideboard or maybeboard cards, no empty group; the main cards stay reachable.
  await act(async () => root.render(<DeckCanvas {...flowProps} entries={[main]} />));
  expect(container.querySelectorAll('[role="region"]')).toHaveLength(0);
  expect(container.textContent).toContain("Example One");
});

test("flow stacks pin the card whose context menu is open", async () => {
  await act(async () =>
    root.render(<DeckCanvas {...props} flowBoards edits={{ onActions: () => {} }} pinnedEntryId={main.entryId} />),
  );
  const item = container.querySelector(`[data-entry-id="${main.entryId}"]`);
  expect(item?.hasAttribute("data-open")).toBe(true);
});

test("flow: the Commander group comes first and holds every partner; no commander and no slot means no Commander group", async () => {
  const commander = (id: string, name: string): DeckEntry => ({
    ...main,
    entryId: deckEntryIdSchema.parse(`10000000-0000-4000-8000-0000000001${id}`),
    name,
    board: "commander",
    quantity: 1,
  });
  const flowProps = { ...props, flowBoards: true, edits: { onActions: () => {} } };
  const headings = () => [...container.querySelectorAll(".build-groups > .build-type > h3")].map((h) => h.textContent);
  await act(async () => root.render(<DeckCanvas {...flowProps} entries={[main, commander("01", "Partner A")]} />));
  expect(headings()).toEqual(["Commander 1", "Artifact"]);
  await act(async () =>
    root.render(
      <DeckCanvas {...flowProps} entries={[main, commander("01", "Partner A"), commander("02", "Partner B")]} />,
    ),
  );
  expect(headings()).toEqual(["Commander 2", "Artifact"]);
  expect(container.querySelectorAll('[aria-label="Commander"] [data-entry-id]')).toHaveLength(2);
  // Failure case: nothing set, no slot supplied, no empty column.
  await act(async () => root.render(<DeckCanvas {...flowProps} entries={[main]} />));
  expect(headings()).toEqual(["Artifact"]);
  // The choose-commander slot stays when no commander is set.
  await act(async () =>
    root.render(
      <DeckCanvas {...flowProps} entries={[main]} edits={{ ...flowProps.edits, commanderSlot: <i>pick</i> }} />,
    ),
  );
  expect(headings()).toEqual(["Commander 0", "Artifact"]);
});
