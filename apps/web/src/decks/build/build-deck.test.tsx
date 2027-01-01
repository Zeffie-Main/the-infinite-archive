// @vitest-environment happy-dom
import type { DeckKitBuildRequest } from "@mtg-tool/shared";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDeck } from "./build-deck.js";
import { clearPendingDeckBuild, requestDeckBuild } from "./build-request.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  readApiJson: vi.fn(async (..._args: unknown[]) => ({
    destinations: [] as { collectionId: string; displayName: string }[],
  })),
  writeApiJson: vi.fn(),
}));
vi.mock("../../api/client.js", () => ({
  readApiJson: (...args: unknown[]) => api.readApiJson(...args),
  writeApiJson: (...args: unknown[]) => api.writeApiJson(...args),
}));

const oracleId = "40000000-0000-4000-8000-000000000002";
const entryId = "50000000-0000-4000-8000-000000000001";
const entry = (board: string, quantity: number) => ({
  entryId,
  name: "Fixture Art 02",
  board,
  quantity,
  identity: { state: "known", oracleId },
  printing: { state: "unlocked" },
});
const unknown = { state: "unknown", reason: "not-provided" };
const fact = {
  entryId,
  manaValue: unknown,
  type: unknown,
  colors: unknown,
  rarity: unknown,
  set: unknown,
  manaCost: unknown,
  art: {
    state: "known",
    printingId: "40000000-0000-4000-8000-000000000009",
    faceIndex: -1,
    setCode: "tst",
    collectorNumber: "1",
    rarity: unknown,
    previewKind: "assigned",
    smallImage: false,
  },
};
const response = (
  status: "complete" | "provisional",
  cards: number,
  total: number,
  newCards: {
    cards: { name: string; quantity: number; priceUsd: number | null }[];
    totalUsd: number | null;
  } | null = null,
) => ({
  status: "ok",
  takes: [
    {
      id: "A",
      profile: "Balanced",
      status,
      open: ["Not enough lands."],
      cards: cards ? [{ name: "Fixture Art 02", quantity: cards, oracleId, owned: cards }] : [],
      bracket: { requested: null, status: "unknown", reason: null },
      newCards,
    },
  ],
  pins: {},
  entries: total ? [entry("mainboard", total)] : [],
  facts: total ? [fact] : [],
});

let container: HTMLDivElement;
let root: Root;
const onResult = vi.fn(async () => {});
const text = () => container.textContent ?? "";
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
const setValue = async (element: HTMLInputElement | HTMLSelectElement, value: string) => {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  await act(async () => {
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};
const openPanel = async (destinations: { collectionId: string; displayName: string }[] = []) => {
  api.readApiJson.mockResolvedValueOnce({ destinations });
  await act(async () => button("Fill deck")?.click());
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};
const buildRequest = (overrides: Partial<DeckKitBuildRequest> = {}): DeckKitBuildRequest => ({
  deck: "new",
  commanders: [{ name: "Atraxa, Grand Unifier", oracleId: "00000000-0000-4000-8000-000000000004" }],
  pool: "any",
  bracket: 2,
  maxTotal: 50,
  maxPerCard: 2,
  themes: ["dragons"],
  avoid: [],
  keep: [],
  exclude: [],
  noGos: [],
  minLands: null,
  maxLands: null,
  maxAverageManaValue: null,
  onlyTypes: [],
  leaveOutTypes: [],
  rarities: [],
  amounts: [],
  ...overrides,
});
const withNewCards = () =>
  response("complete", 99, 100, {
    cards: [{ name: "New Card", quantity: 1, priceUsd: 1 }],
    totalUsd: 1,
  });
const buildCalls = () => api.writeApiJson.mock.calls.filter(([path]) => path === "/api/decks/d/build");

const generate = async (reply: unknown) => {
  api.writeApiJson.mockResolvedValueOnce(reply);
  await openPanel();
  await act(async () => button("Generate deck")?.click());
};

beforeEach(async () => {
  clearPendingDeckBuild("d");
  api.writeApiJson.mockReset();
  api.readApiJson.mockReset();
  api.readApiJson.mockResolvedValue({ destinations: [] });
  onResult.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(<BuildDeck deckId="d" versionId="v" writeToken="t" fill ready onResult={onResult} />),
  );
});
afterEach(() => {
  clearPendingDeckBuild("d");
  act(() => root.unmount());
  container.remove();
});

describe("BuildDeck pool shortage (#1675)", () => {
  it("never applies an empty take and keeps a persistent explanation", async () => {
    await generate(response("provisional", 0, 0));
    expect(onResult).not.toHaveBeenCalled();
    expect(text()).toContain("The build pool could not supply the deck. Nothing was changed.");
    expect(text()).toContain("Pick a binder with more cards");
    expect(container.querySelector("form")?.hidden).toBe(false);
  });

  it("holds a partial take until the user applies it, and a retry drops it", async () => {
    await generate(response("provisional", 69, 69));
    expect(onResult).not.toHaveBeenCalled();
    expect(text()).toContain("69 of 100 cards");
    await act(async () => button("Generate deck")?.click());
    expect(button("Apply partial deck")).toBeUndefined();
    api.writeApiJson.mockResolvedValueOnce(response("provisional", 69, 69));
    await act(async () => button("Generate deck")?.click());
    await act(async () => button("Apply partial deck")?.click());
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it("applies a fully populated provisional take directly", async () => {
    await generate(response("provisional", 100, 100));
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it("applies a complete take directly", async () => {
    await generate(response("complete", 99, 100));
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("could not supply");
  });

  it("keeps the trigger inert while unsaved and keeps focus after a build closes the panel", async () => {
    await act(async () =>
      root.render(<BuildDeck deckId="d" versionId="v" writeToken="t" fill ready={false} onResult={onResult} />),
    );
    const trigger = button("Fill deck")!;
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    await act(async () => trigger.click());
    expect(container.querySelector("form")?.hidden).toBe(true);

    await act(async () =>
      root.render(<BuildDeck deckId="d" versionId="v" writeToken="t" fill ready onResult={onResult} />),
    );
    await generate(response("complete", 99, 100));
    expect(container.querySelector("form")?.hidden).toBe(true);
    await act(async () =>
      root.render(<BuildDeck deckId="d" versionId="v" writeToken="t" fill ready={false} onResult={onResult} />),
    );
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(trigger);
    trigger.blur();
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("BuildDeck new cards budget (#1912)", () => {
  it("hides the field for Any card, shows it for a binder and clears it when switching back", async () => {
    await openPanel([{ collectionId: "binder-1", displayName: "My binder" }]);
    expect(container.querySelector('input[name="newCardsBudget"]')).toBeNull();
    const select = container.querySelector<HTMLSelectElement>('select[name="pool"]')!;
    await setValue(select, "binder-1");
    const input = container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')!;
    expect(input).toBeTruthy();
    expect(text()).toContain("Spend on new cards ($)");
    expect(input.placeholder).toBe("Only cards I own");
    expect(input.min).toBe("0.01");
    // A mistyped amount must stop the form, not build as if no amount was given.
    expect(input.form?.noValidate).toBe(false);
    await setValue(input, "0");
    expect(input.checkValidity()).toBe(false);
    await setValue(input, "50");
    expect(text()).toContain("New cards: up to $50");
    await setValue(select, "none");
    expect(container.querySelector('input[name="newCardsBudget"]')).toBeNull();
    expect(text()).not.toContain("New cards: up to");
    await setValue(select, "all");
    expect(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')?.value).toBe("");
    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100));
    await act(async () => button("Generate deck")?.click());
    expect(api.writeApiJson.mock.calls.at(-1)?.[1].body).not.toHaveProperty("newCardsBudget");
  });

  it("sends the amount for a binder, keeps the panel open with the list and returns focus on Done", async () => {
    api.writeApiJson.mockResolvedValueOnce(
      response("complete", 99, 100, {
        cards: [
          { name: "Fixture Art 02", quantity: 2, priceUsd: null },
          { name: "Other New", quantity: 1, priceUsd: 2.5 },
        ],
        totalUsd: null,
      }),
    );
    await openPanel([{ collectionId: "binder-1", displayName: "My binder" }]);
    await setValue(container.querySelector<HTMLSelectElement>('select[name="pool"]')!, "binder-1");
    await setValue(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')!, "50");
    expect(text()).toContain("New cards: up to $50");
    await act(async () => button("Generate deck")?.click());
    expect(api.writeApiJson.mock.calls.at(-1)?.[1].body).toMatchObject({
      pool: { kind: "binder", namespace: "binder-1" },
      newCardsBudget: 50,
    });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(container.querySelector("form")?.hidden).toBe(false);
    expect(text()).toContain("Deck generated. 3 new cards to buy. Total unknown: 2 cards have no price.");
    expect(text()).toContain("Fixture Art 02 × 2 — price unknown");
    expect(text()).toContain("Other New × 1 — $2.50");
    expect(text()).not.toContain("$0");
    const trigger = button("Fill deck")!;
    await act(async () => button("Done")?.click());
    expect(container.querySelector("form")?.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it("reports a known total and zero new cards", async () => {
    await generate(
      response("complete", 99, 100, { cards: [{ name: "New Card", quantity: 2, priceUsd: 2.5 }], totalUsd: 5 }),
    );
    expect(text()).toContain("Deck generated. 2 new cards to buy, about $5.00.");
    expect(text()).toContain("New Card × 2 — $2.50 each");
    await act(async () => button("Done")?.click());
    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100, { cards: [], totalUsd: 0 }));
    await openPanel();
    await setValue(container.querySelector<HTMLSelectElement>('select[name="pool"]')!, "all");
    await setValue(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')!, "5");
    await act(async () => button("Generate deck")?.click());
    expect(text()).toContain("Deck generated. No new cards needed.");
    expect(container.querySelector(".fill-panel__new-cards")).toBeNull();
    expect(button("Copy list")).toBeUndefined();
  });

  it("copies the shown new cards as plain text", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      api.writeApiJson.mockResolvedValueOnce(
        response("complete", 99, 100, {
          cards: [
            { name: "Fixture Art 02", quantity: 2, priceUsd: null },
            { name: "Other New", quantity: 1, priceUsd: 2.5 },
          ],
          totalUsd: null,
        }),
      );
      await openPanel([{ collectionId: "binder-1", displayName: "My binder" }]);
      await setValue(container.querySelector<HTMLSelectElement>('select[name="pool"]')!, "binder-1");
      await setValue(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')!, "50");
      await act(async () => button("Generate deck")?.click());
      expect(button("Copy list")).toBeTruthy();
      await act(async () => button("Copy list")?.click());
      expect(writeText).toHaveBeenCalledWith("2 Fixture Art 02\n1 Other New");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("shows the list for a partial result and after applying it", async () => {
    await openPanel();
    await setValue(container.querySelector<HTMLSelectElement>('select[name="pool"]')!, "all");
    await setValue(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')!, "10");
    api.writeApiJson.mockResolvedValueOnce(
      response("provisional", 69, 69, { cards: [{ name: "New Card", quantity: 1, priceUsd: 3 }], totalUsd: 3 }),
    );
    await act(async () => button("Generate deck")?.click());
    expect(text()).toContain("69 of 100 cards");
    expect(text()).toContain("New Card × 1 — $3.00");
    expect(onResult).not.toHaveBeenCalled();
    await act(async () => button("Apply partial deck")?.click());
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(container.querySelector("form")?.hidden).toBe(false);
    expect(text()).toContain("Deck generated. 1 new card to buy, about $3.00.");
    expect(button("Done")).toBeTruthy();
  });
});

describe("BuildDeck build request (#2253)", () => {
  it("sends exactly one build write without realDecks and shows no Archidekt text", async () => {
    await openPanel();
    expect(text()).not.toContain("Archidekt");
    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100));
    await act(async () => button("Generate deck")?.click());
    expect(api.writeApiJson).toHaveBeenCalledTimes(1);
    expect(api.writeApiJson.mock.calls[0]?.[0]).toBe("/api/decks/d/build");
    expect(api.writeApiJson.mock.calls[0]?.[1]).toMatchObject({ method: "POST", writeToken: "t" });
    expect(api.writeApiJson.mock.calls[0]?.[1].body).not.toHaveProperty("realDecks");
    expect(text()).not.toContain("Archidekt");
  });

  it("cancels the build with Escape and returns focus", async () => {
    let buildSignal: AbortSignal | undefined;
    api.writeApiJson.mockImplementationOnce(
      (_path: string, options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          buildSignal = options.signal;
          options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        }),
    );
    await openPanel();
    await act(async () => button("Generate deck")?.click());
    await vi.waitFor(() =>
      expect(container.querySelector('form [role="status"]')?.textContent ?? "").toBe("Building…"),
    );
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(buildSignal?.aborted).toBe(true);
    expect(form.hidden).toBe(true);
    expect(document.activeElement).toBe(button("Fill deck"));
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe("BuildDeck chat hand-over", () => {
  it("takes an any-card request with a total and sends exactly the shown inputs once", async () => {
    const build = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => build.promise);
    const request = buildRequest();
    await act(async () => requestDeckBuild("d", request));
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    expect(container.querySelector<HTMLSelectElement>('select[name="pool"]')?.value).toBe("none");
    expect(container.querySelector<HTMLInputElement>('input[name="bracket"][value="2"]')?.checked).toBe(true);
    expect(text()).toContain("Also asked for");
    expect(text()).toContain("In total: up to $50.00");
    expect(text()).toContain("Per card: up to $2.00");
    expect(text()).toContain("Theme: dragons");
    expect(button("Clear these")?.disabled).toBe(true);
    build.resolve(response("complete", 99, 100));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(buildCalls()).toHaveLength(1);
    expect(buildCalls()[0]?.[1].body).toEqual({
      versionId: "v",
      pool: { kind: "none" },
      bracket: 2,
      wishes: { maxTotal: 50, maxPerCard: 2, themes: ["dragons"] },
    });
  });

  it("maps a collection request with a total to the new cards budget", async () => {
    const build = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => build.promise);
    const request = buildRequest({
      pool: "collection",
      bracket: null,
      maxTotal: 30,
      maxPerCard: null,
      themes: [],
    });
    await act(async () => requestDeckBuild("d", request));
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    expect(container.querySelector<HTMLSelectElement>('select[name="pool"]')?.value).toBe("all");
    expect(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')?.value).toBe("30");
    expect(text()).not.toContain("Also asked for");
    build.resolve(response("complete", 99, 100));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    const body = buildCalls()[0]?.[1].body as Record<string, unknown>;
    expect(body).toEqual({
      versionId: "v",
      pool: { kind: "all" },
      newCardsBudget: 30,
    });
    expect(body).not.toHaveProperty("wishes");
    expect(body.bracket).toBeUndefined();
  });

  it("sends every set wish and leaves out nulls and empty lists", async () => {
    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100));
    const request = buildRequest({
      maxTotal: null,
      maxPerCard: 5,
      themes: ["tokens", "dragons"],
      avoid: ["counters"],
      keep: ["Sol Ring"],
      exclude: ["Armageddon"],
      noGos: ["two-card combos"],
    });
    await act(async () => requestDeckBuild("d", request));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    const body = buildCalls()[0]?.[1].body as Record<string, unknown>;
    expect(body).not.toHaveProperty("newCardsBudget");
    expect(body.wishes).toEqual({
      maxPerCard: 5,
      themes: ["tokens", "dragons"],
      avoid: ["counters"],
      keep: ["Sol Ring"],
      exclude: ["Armageddon"],
      noGos: ["two-card combos"],
    });
  });

  it.each([
    [38, 38, "38"],
    [36, 38, "36 to 38"],
    [38, null, "at least 38"],
    [null, 36, "at most 36"],
  ])("shows the land wish %s to %s and carries all limits into Build mode", async (minLands, maxLands, lands) => {
    const pending = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => pending.promise);
    await act(async () =>
      requestDeckBuild(
        "d",
        buildRequest({
          minLands,
          maxLands,
          maxAverageManaValue: 2.5,
          onlyTypes: ["creature"],
          leaveOutTypes: ["planeswalker", "artifact"],
          exclude: ["Armageddon"],
          rarities: ["common", "uncommon"],
        }),
      ),
    );
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    expect(text()).toContain(`Lands: ${lands}`);
    expect(text()).toContain("Average mana value: up to 2.5");
    expect(text()).toContain("Only: creatures");
    expect(text()).toContain("Leave out: planeswalkers, artifacts, Armageddon");
    expect(text()).toContain("Rarity: common, uncommon");
    const body = buildCalls()[0]?.[1].body as { wishes: Record<string, unknown> };
    expect(body.wishes).toMatchObject({
      maxAverageManaValue: 2.5,
      onlyTypes: ["creature"],
      leaveOutTypes: ["planeswalker", "artifact"],
      exclude: ["Armageddon"],
      rarities: ["common", "uncommon"],
    });
    expect(body.wishes.minLands).toBe(minLands ?? undefined);
    expect(body.wishes.maxLands).toBe(maxLands ?? undefined);
    pending.resolve(response("complete", 99, 100));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
  });

  it("shows amount wishes and carries them into Build mode", async () => {
    const pending = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => pending.promise);
    const amounts = [
      { job: "ramp", min: 12 },
      { job: "draw", max: 3 },
      { job: "removal", min: 4, max: 6 },
      { job: "wipes", min: 10, max: 10 },
      { job: "tutors", max: 1 },
    ] as const;
    const typeAmounts = [
      { type: "creatures", min: 30 },
      { type: "instants", min: 10, max: 10 },
    ] as const;
    await act(async () =>
      requestDeckBuild("d", buildRequest({ amounts: [...amounts], typeAmounts: [...typeAmounts] })),
    );
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    expect(text()).toContain("Ramp: at least 12");
    expect(text()).toContain("Card draw: at most 3");
    expect(text()).toContain("Removal: 4 to 6");
    expect(text()).toContain("Board wipes: 10");
    expect(text()).toContain("Tutors: at most 1");
    expect(text()).toContain("Creatures: at least 30");
    expect(text()).toContain("Instants: 10");
    const body = buildCalls()[0]?.[1].body as { wishes: Record<string, unknown> };
    expect(body.wishes).toMatchObject({ amounts, typeAmounts });
    const take = response("complete", 99, 100);
    const warning = "You asked for at least 30 creatures. This deck has 28.";
    take.takes[0]?.open.push(warning);
    pending.resolve(take);
    await vi.waitFor(() =>
      expect(onResult).toHaveBeenCalledWith(
        expect.objectContaining({
          takes: [expect.objectContaining({ open: expect.arrayContaining([warning]) })],
        }),
        expect.any(AbortSignal),
      ),
    );
  });

  it("shows creature type amount labels and carries them into Build mode", async () => {
    const pending = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => pending.promise);
    const typeAmounts = [
      { type: "goblin", min: 30 },
      { type: "elf", max: 10 },
      { type: "time lord", min: 1, max: 4 },
      { type: "merfolk", min: 5 },
    ] as const;
    await act(async () => requestDeckBuild("d", buildRequest({ typeAmounts: [...typeAmounts] })));
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    expect(text()).toContain("Goblins: at least 30");
    expect(text()).toContain("Elves: at most 10");
    expect(text()).toContain("Time Lords: 1 to 4");
    expect(text()).toContain("Merfolk: at least 5");
    const body = buildCalls()[0]?.[1].body as { wishes: Record<string, unknown> };
    expect(body.wishes).toMatchObject({ typeAmounts });
    pending.resolve(response("complete", 99, 100));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
  });

  it("shows counterspell, mana rock and sac outlet labels and carries them into Build mode", async () => {
    const pending = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => pending.promise);
    const typeAmounts = [
      { type: "counterspells", min: 15 },
      { type: "mana-rocks", max: 3 },
      { type: "sac-outlets", min: 5, max: 5 },
    ] as const;
    await act(async () => requestDeckBuild("d", buildRequest({ typeAmounts: [...typeAmounts] })));
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    expect(text()).toContain("Counterspells: at least 15");
    expect(text()).toContain("Mana rocks: at most 3");
    expect(text()).toContain("Sac outlets: 5");
    const body = buildCalls()[0]?.[1].body as { wishes: Record<string, unknown> };
    expect(body.wishes).toMatchObject({ typeAmounts });
    pending.resolve(response("complete", 99, 100));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
  });

  it("does not take the request before ready", async () => {
    await act(async () =>
      root.render(<BuildDeck deckId="d" versionId="v" writeToken="t" fill ready={false} onResult={onResult} />),
    );
    const request = buildRequest();
    await act(async () => requestDeckBuild("d", request));
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    expect(api.writeApiJson).not.toHaveBeenCalled();
    expect(container.querySelector("form")?.hidden).toBe(true);

    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100));
    await act(async () =>
      root.render(<BuildDeck deckId="d" versionId="v" writeToken="t" fill ready onResult={onResult} />),
    );
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(buildCalls()).toHaveLength(1);
  });

  it("keeps a second request until the running build is done", async () => {
    const first = deferred<unknown>();
    api.writeApiJson.mockImplementationOnce(() => first.promise);
    await act(async () => requestDeckBuild("d", buildRequest()));
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(1));
    await act(async () => requestDeckBuild("d", buildRequest({ maxTotal: 80, noGos: ["two-card-combos"] })));
    expect(buildCalls()).toHaveLength(1);

    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100));
    await act(async () => first.resolve(response("complete", 99, 100)));
    await vi.waitFor(() => expect(buildCalls()).toHaveLength(2));
    expect(buildCalls()[1]?.[1].body).toMatchObject({ wishes: { maxTotal: 80, noGos: ["two-card-combos"] } });
    expect(text()).toContain("Not wanted: two-card combos");
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(2));
  });

  it("builds once under StrictMode's double effects", async () => {
    await act(async () => root.unmount());
    api.writeApiJson.mockResolvedValueOnce(response("complete", 99, 100));
    root = createRoot(container);
    const request = buildRequest();
    await act(async () => {
      requestDeckBuild("d", request);
      root.render(
        <StrictMode>
          <BuildDeck deckId="d" versionId="v" writeToken="t" fill ready onResult={onResult} />
        </StrictMode>,
      );
    });
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(buildCalls()).toHaveLength(1);
  });

  it("keeps the wishes for a second Generate and clears them with Clear these", async () => {
    api.writeApiJson.mockResolvedValueOnce(withNewCards());
    await act(async () => requestDeckBuild("d", buildRequest()));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(text()).toContain("Also asked for");

    api.writeApiJson.mockResolvedValueOnce(withNewCards());
    await act(async () => button("Generate deck")?.click());
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(2));
    expect(buildCalls()[1]?.[1].body).toMatchObject({
      wishes: { maxTotal: 50, maxPerCard: 2, themes: ["dragons"] },
    });

    await act(async () => button("Clear these")?.click());
    expect(text()).not.toContain("Also asked for");
    expect(document.activeElement).toBe(button("Generate deck"));

    api.writeApiJson.mockResolvedValueOnce(withNewCards());
    await act(async () => button("Generate deck")?.click());
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(3));
    expect(buildCalls()[2]?.[1].body).not.toHaveProperty("wishes");
  });

  it("moves the total between wishes and new cards budget on pool changes", async () => {
    api.readApiJson.mockResolvedValue({
      destinations: [{ collectionId: "binder-1", displayName: "My binder" }],
    });
    api.writeApiJson.mockResolvedValueOnce(withNewCards());
    await act(async () => requestDeckBuild("d", buildRequest({ themes: [] })));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(text()).toContain("In total: up to $50.00");
    const select = container.querySelector<HTMLSelectElement>('select[name="pool"]')!;
    await setValue(select, "binder-1");
    const budget = container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')!;
    expect(budget.value).toBe("50");
    expect(text()).not.toContain("In total:");
    await setValue(select, "none");
    expect(container.querySelector('input[name="newCardsBudget"]')).toBeNull();
    expect(text()).toContain("In total: up to $50.00");
  });

  it("does not move a collection new-cards budget into wishes when switching to Any card", async () => {
    api.writeApiJson.mockResolvedValueOnce(withNewCards());
    const request = buildRequest({ pool: "collection", maxTotal: 30, maxPerCard: null, themes: [] });
    await act(async () => requestDeckBuild("d", request));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(container.querySelector<HTMLInputElement>('input[name="newCardsBudget"]')?.value).toBe("30");
    await setValue(container.querySelector<HTMLSelectElement>('select[name="pool"]')!, "none");
    expect(container.querySelector('input[name="newCardsBudget"]')).toBeNull();
    expect(text()).not.toContain("In total:");
  });
});
