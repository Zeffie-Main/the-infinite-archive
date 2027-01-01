// @vitest-environment happy-dom
import { type DeckEntry, deckEntryIdSchema, oracleIdSchema } from "@mtg-tool/shared";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Variant } from "../shared/types.js";
import { CardStack, cardStackPin } from "./card-stack.js";

const first: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  board: "mainboard",
  name: "First Card",
  quantity: 2,
  identity: { state: "known", oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000001") },
  printing: { state: "unlocked" },
};
const second: DeckEntry = {
  ...first,
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000002"),
  name: "Missing Art",
  quantity: 1,
};
const props = {
  entries: [first, second],
  imageSource: (entry, size) => (entry === first ? `/fixture-${size}.png` : undefined),
  onOpenCard: () => {},
  actionsForEntry: () => undefined,
} satisfies ComponentProps<typeof CardStack>;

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

test("each card has a name and quantity, with a visible badge only for multiple copies", async () => {
  await act(async () => root.render(<CardStack {...props} />));
  const [withArt, withoutArt] = container.querySelectorAll("button");
  expect(withArt?.getAttribute("aria-label")).toBe("View First Card card details, quantity 2");
  expect(withArt?.querySelector("img")?.getAttribute("src")).toBe("/fixture-normal.png");
  expect(withArt?.querySelector(".card-stack-quantity")?.textContent).toBe("2");
  expect(withoutArt?.getAttribute("aria-label")).toBe("View Missing Art card details, quantity 1");
  expect(withoutArt?.querySelector(".card-stack-quantity")).toBeNull();
  expect(withoutArt?.querySelector(".card-stack-placeholder")?.textContent).toBe("Missing Art");
});

test("both context menu keys open actions for the focused card", async () => {
  const openMenu = vi.fn();
  await act(async () =>
    root.render(<CardStack {...props} actionsForEntry={(entry) => (trigger) => openMenu(entry, trigger)} />),
  );
  const card = container.querySelector("button");
  card?.focus();
  expect(document.activeElement).toBe(card);
  for (const keys of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
    const event = new KeyboardEvent("keydown", { ...keys, bubbles: true, cancelable: true });
    card?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(openMenu.mock.calls).toEqual([
    [first, card],
    [first, card],
  ]);
});

test("a failed normal scan tries the smaller scan before showing the placeholder", async () => {
  await act(async () => root.render(<CardStack {...props} />));
  const image = container.querySelector("img");
  await act(async () => image?.dispatchEvent(new Event("error")));
  expect(image?.getAttribute("src")).toBe("/fixture-small.png");
  await act(async () => image?.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector(".card-stack-placeholder")?.textContent).toBe("First Card");
});

test("in-place stacks open the hovered or focused card, ignore touch, and close shortly after the pointer leaves", async () => {
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<CardStack {...props} openInPlace />));
    const [firstItem, secondItem] = container.querySelectorAll("li");
    const point = (target: Element, type: string, pointerType: string, related: Element | null = null) =>
      act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: related, pointerType }));
      });
    await point(firstItem!, "pointerover", "touch");
    expect(container.querySelector("[data-open]")).toBeNull();
    await point(firstItem!, "pointerover", "mouse");
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    // Moving to another card moves the opening; two cards are never open.
    // React derives enter/leave between its own nodes from the pointerout side.
    await point(firstItem!, "pointerout", "mouse", secondItem!);
    expect(container.querySelectorAll("[data-open]")).toHaveLength(1);
    expect(secondItem?.hasAttribute("data-open")).toBe(true);
    await point(secondItem!, "pointerout", "mouse", document.body);
    expect(secondItem?.hasAttribute("data-open")).toBe(true);
    await act(async () => vi.advanceTimersByTime(200));
    expect(container.querySelector("[data-open]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("pointing at a card's quantity boxes does not open the card behind them", async () => {
  await act(async () => root.render(<CardStack {...props} openInPlace onQuantity={() => {}} />));
  const item = container.querySelector("li")!;
  const add = container.querySelector('[aria-label="Add one First Card"]')!;
  await act(async () => add.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  expect(item.hasAttribute("data-open")).toBe(false);
});

test("in-place stacks fix each card's z-index to its stack order", async () => {
  await act(async () => root.render(<CardStack {...props} openInPlace />));
  expect([...container.querySelectorAll("li")].map((item) => (item as HTMLElement).style.zIndex)).toEqual(["1", "2"]);
  await act(async () => root.render(<CardStack {...props} />));
  expect([...container.querySelectorAll("li")].map((item) => (item as HTMLElement).style.zIndex)).toEqual(["", ""]);
});

test("rapid hover across ten cards leaves exactly one open, then none after the pointer leaves", async () => {
  vi.useFakeTimers();
  try {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      ...first,
      entryId: deckEntryIdSchema.parse(`10000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`),
    }));
    await act(async () => root.render(<CardStack {...props} entries={entries} openInPlace />));
    const items = [...container.querySelectorAll("li")];
    const point = (target: Element, type: string, related: Element | null) =>
      act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: related, pointerType: "mouse" }));
      });
    await point(items[0]!, "pointerover", document.body);
    for (let i = 1; i < items.length; i++) {
      await point(items[i - 1]!, "pointerout", items[i]!);
      expect(container.querySelectorAll("[data-open]")).toHaveLength(1);
    }
    expect(items[9]?.hasAttribute("data-open")).toBe(true);
    await point(items[9]!, "pointerout", document.body);
    await act(async () => vi.advanceTimersByTime(200));
    expect(container.querySelector("[data-open]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("stacks without openInPlace never open a card on hover", async () => {
  await act(async () => root.render(<CardStack {...props} />));
  const item = container.querySelector("li")!;
  await act(async () => {
    item.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  });
  expect(container.querySelector("[data-open]")).toBeNull();
});

test("keyboard focus opens a card the same way and blur closes it", async () => {
  await act(async () => root.render(<CardStack {...props} openInPlace />));
  const [firstCard] = container.querySelectorAll("button");
  const item = container.querySelector("li");
  // happy-dom has no focus-visible heuristic; stand in for a keyboard focus.
  const matches = vi.spyOn(firstCard!, "matches").mockReturnValue(true);
  await act(async () => firstCard?.focus());
  expect(item?.hasAttribute("data-open")).toBe(true);
  await act(async () => firstCard?.blur());
  expect(item?.hasAttribute("data-open")).toBe(false);
  matches.mockRestore();
});

test("a pinned card stays open over another hover and after leaving the stack, then closes when released", async () => {
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<CardStack {...props} openInPlace pinnedEntryId={first.entryId} />));
    const [firstItem, secondItem] = container.querySelectorAll("li");
    const point = (target: Element, type: string, related: Element | null) =>
      act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: related, pointerType: "mouse" }));
      });
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    // Another card's hover does not take the open face from the pinned card.
    await point(firstItem!, "pointerout", secondItem!);
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    expect(secondItem?.hasAttribute("data-open")).toBe(false);
    // Moving to the fixed menu leaves the stack; the pin holds the card open past the close delay.
    await point(secondItem!, "pointerout", document.body);
    await act(async () => vi.advanceTimersByTime(500));
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    // Releasing the pin with the pointer away closes the card.
    await act(async () => root.render(<CardStack {...props} openInPlace />));
    expect(container.querySelector("[data-open]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("releasing the pin while the pointer is still on the card leaves it open", async () => {
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<CardStack {...props} openInPlace pinnedEntryId={first.entryId} />));
    const [firstItem, secondItem] = container.querySelectorAll("li");
    const point = (target: Element, type: string, related: Element | null) =>
      act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: related, pointerType: "mouse" }));
      });
    await point(firstItem!, "pointerover", document.body);
    await act(async () => root.render(<CardStack {...props} openInPlace />));
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    await point(firstItem!, "pointerout", document.body);
    await act(async () => vi.advanceTimersByTime(200));
    expect(container.querySelector("[data-open]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("the menu pin holds a keyboard-opened card through blur and releases it with focus restored", async () => {
  await act(async () => root.render(<CardStack {...props} openInPlace />));
  const [firstCard] = container.querySelectorAll("button");
  const item = container.querySelector("li");
  const matches = vi.spyOn(firstCard!, "matches").mockReturnValue(true);
  await act(async () => firstCard?.focus());
  expect(item?.hasAttribute("data-open")).toBe(true);
  // The menu takes focus, but its card stays open while Shift+F10's menu is pinned.
  await act(async () => root.render(<CardStack {...props} openInPlace pinnedEntryId={first.entryId} />));
  await act(async () => firstCard?.blur());
  expect(item?.hasAttribute("data-open")).toBe(true);
  // Escape returns focus to the card; releasing the pin keeps the focused card open.
  await act(async () => firstCard?.focus());
  await act(async () => root.render(<CardStack {...props} openInPlace />));
  expect(item?.hasAttribute("data-open")).toBe(true);
  await act(async () => firstCard?.blur());
  expect(item?.hasAttribute("data-open")).toBe(false);
  matches.mockRestore();
});

test("the printing picker pin holds the stack card after its menu closes", async () => {
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({ printing: first.entryId })} />),
    );
    const [firstItem, secondItem] = container.querySelectorAll("li");
    const point = (target: Element, type: string, related: Element | null) =>
      act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: related, pointerType: "mouse" }));
      });
    // The printing dialog opens after the menu closes and the pointer leaves for it.
    await point(firstItem!, "pointerout", document.body);
    await act(async () => vi.advanceTimersByTime(500));
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    expect(secondItem?.hasAttribute("data-open")).toBe(false);
    // Closing the picker releases the pin.
    await act(async () => root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({})} />));
    expect(container.querySelector("[data-open]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("the expanded card view pin holds its stack card and moves to the card the view navigates to", async () => {
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({ expanded: first.entryId })} />),
    );
    const [firstItem, secondItem] = container.querySelectorAll("li");
    const point = (target: Element, type: string, related: Element | null) =>
      act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: related, pointerType: "mouse" }));
      });
    // The pointer leaves for the overlay; the expanded view pin holds the card open.
    await point(firstItem!, "pointerout", document.body);
    await act(async () => vi.advanceTimersByTime(500));
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
    // The view's next arrow moves the pin with it.
    await act(async () =>
      root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({ expanded: second.entryId })} />),
    );
    expect(firstItem?.hasAttribute("data-open")).toBe(false);
    expect(secondItem?.hasAttribute("data-open")).toBe(true);
    // Closing the view releases the pin; the pointer is away, so nothing stays open.
    await act(async () => root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({})} />));
    expect(container.querySelector("[data-open]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("one shared pin prefers the open menu, then its printing picker, then the expanded view", () => {
  expect(cardStackPin({ menu: "menu", printing: "printing", expanded: "expanded" })).toBe("menu");
  expect(cardStackPin({ printing: "printing", expanded: "expanded" })).toBe("printing");
  expect(cardStackPin({ expanded: "expanded" })).toBe("expanded");
  expect(cardStackPin({})).toBeUndefined();
});

test("a pin for a card no longer in the stack opens nothing and releases cleanly", async () => {
  vi.useFakeTimers();
  try {
    const gone = deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000003");
    await act(async () =>
      root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({ expanded: gone })} />),
    );
    expect(container.querySelector("[data-open]")).toBeNull();
    await act(async () => root.render(<CardStack {...props} openInPlace pinnedEntryId={cardStackPin({})} />));
    const firstItem = container.querySelector("li");
    await act(async () => {
      firstItem?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
    expect(firstItem?.hasAttribute("data-open")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

function twoFacedVariant(printingId: string): Variant {
  const unknown = { state: "unknown", reason: "unresolved" } as const;
  const face = (faceIndex: number) => ({
    faceIndex,
    oracleText: unknown,
    printedText: unknown,
    flavorText: unknown,
    oracleSource: unknown,
    printingSource: unknown,
  });
  const image = (faceIndex: number) => ({
    faceIndex,
    status: "highres_scan" as const,
    smallUri: { state: "known" as const, value: `https://x/${faceIndex}-small.jpg` },
    normalUri: { state: "known" as const, value: `https://x/${faceIndex}-normal.jpg` },
    provider: "scryfall",
    sourceSnapshotId: "snapshot",
  });
  return {
    printingId,
    canonicalName: "First Card",
    printedName: "First Card",
    setCode: "tst",
    setName: null,
    collectorNumber: "1",
    language: "en",
    releasedAt: unknown,
    rarity: { state: "unknown", reason: "not-provided" },
    games: ["paper"],
    finish: "nonfoil",
    eligible: true,
    exclusionReasons: [],
    observations: [],
    images: [image(0), image(1)],
    textFaces: [face(0), face(1)],
    comparisonPrice: { state: "missing" },
    isResolvedPrinting: true,
  };
}

test("a stack card's flip arrow turns only that card and keeps clicks and the menu away from it", async () => {
  const openCard = vi.fn();
  const openMenu = vi.fn();
  const firstVariant = twoFacedVariant("20000000-0000-4000-8000-000000000001");
  const secondVariant = twoFacedVariant("20000000-0000-4000-8000-000000000002");
  const noMenu = () => undefined;
  await act(async () =>
    root.render(
      <CardStack
        {...props}
        imageSource={() => "/fixture-normal.png"}
        onOpenCard={openCard}
        actionsForEntry={() => openMenu}
        variantForEntry={(entry) => (entry === first ? firstVariant : secondVariant)}
      />,
    ),
  );
  const arrows = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Flip card"]');
  expect(arrows).toHaveLength(2);

  await act(async () => arrows[0]?.click());
  const images = container.querySelectorAll("img");
  expect(images[0]?.getAttribute("src")).toBe("/api/images/20000000-0000-4000-8000-000000000001/1/normal");
  expect(images[1]?.getAttribute("src")).toBe("/fixture-normal.png");
  expect(openCard).not.toHaveBeenCalled();
  expect(arrows[0]?.getAttribute("aria-pressed")).toBe("true");

  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(async () => arrows[0]?.dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(true);
  expect(openMenu).not.toHaveBeenCalled();

  // A drag started on the arrow never moves the card.
  const dragStart = new Event("dragstart", { bubbles: true, cancelable: true });
  await act(async () => arrows[0]?.dispatchEvent(dragStart));
  expect(dragStart.defaultPrevented).toBe(true);

  // A card with no second face has no arrow at all.
  await act(async () =>
    root.render(
      <CardStack
        {...props}
        imageSource={() => "/fixture-normal.png"}
        onOpenCard={openCard}
        actionsForEntry={() => noMenu}
        variantForEntry={(entry) => (entry === first ? firstVariant : undefined)}
      />,
    ),
  );
  expect(container.querySelectorAll('button[aria-label="Flip card"]')).toHaveLength(1);
});

test("a stack card turns on both flip directions", async () => {
  const variant = twoFacedVariant("20000000-0000-4000-8000-000000000001");
  await act(async () =>
    root.render(
      <CardStack
        {...props}
        entries={[first]}
        imageSource={() => "/fixture-normal.png"}
        variantForEntry={() => variant}
      />,
    ),
  );
  const arrow = container.querySelector<HTMLButtonElement>('button[aria-label="Flip card"]');
  const image = () => container.querySelector("img");
  expect(image()?.className).toBe("card-stack-face card-flip-surface");

  await act(async () => arrow?.click());
  expect(image()?.getAttribute("src")).toBe("/api/images/20000000-0000-4000-8000-000000000001/1/normal");
  expect(image()?.className).toContain("card-flip-surface--turn-back");
  expect(image()?.getAttribute("fetchpriority")).toBe("high");

  await act(async () => image()?.dispatchEvent(new Event("error")));
  expect(image()?.getAttribute("src")).toBe("/fixture-normal.png");

  await act(async () => arrow?.click());
  expect(image()?.getAttribute("src")).toBe("/fixture-normal.png");
  expect(image()?.className).toContain("card-flip-surface--turn-front");
});
