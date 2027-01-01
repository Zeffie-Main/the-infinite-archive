// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPanel } from "./chat-panel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const oracle = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const printing = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const snapshot = "30000000-0000-4000-8000-000000000001";
const uuid = (number: number) => `40000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const match = (number: number, name: string) => ({
  oracleId: oracle(number),
  canonicalName: name,
  matchedName: name,
  matchKind: "primary",
  sourceSnapshotId: snapshot,
});

const picker = {
  state: "resolved",
  faces: [
    {
      faceIndex: 0,
      name: "Opt",
      manaCost: "{U}",
      typeLine: "Instant",
      power: null,
      toughness: null,
      loyalty: null,
      defense: null,
      oracleText: "Scry 1.",
    },
  ],
  variants: [
    {
      printingId: printing(1),
      canonicalName: "Opt",
      setCode: "tst",
      setName: "Test set",
      collectorNumber: "1",
      language: "en",
      finish: "nonfoil",
      eligible: true,
      comparisonPrice: { state: "known", amount: "0.50", observationId: 1 },
    },
  ],
};

const deckSummary = (deckId: string, title: string) => ({
  deckId,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId: uuid(1),
  revision: 1,
  title,
  entryCount: 0,
  commanderColors: [],
  commanderColorState: "unknown",
  artwork: null,
  registered: false,
});

type Request = { url: string; signal?: AbortSignal };

function defaultHandler(url: string): Response {
  const parsed = new URL(url, "http://localhost");
  if (parsed.pathname === "/api/decks") return Response.json({ decks: [] });
  if (parsed.pathname === "/api/wishlists") return Response.json({ wishlists: [] });
  if (parsed.pathname === "/api/collection/named/collections") {
    return Response.json({ state: "available", collections: [] });
  }
  if (parsed.pathname === "/api/cards/search") {
    const query = parsed.searchParams.get("q") ?? "";
    return Response.json({ query, matches: query.toLowerCase() === "opt" ? [match(1, "Opt")] : [] });
  }
  if (parsed.pathname === "/api/cards/printing-picker") {
    if (parsed.searchParams.get("oracleId") === oracle(1)) return Response.json(picker);
    return Response.json({ state: "unresolved" }, { status: 404 });
  }
  if (parsed.pathname === "/api/collection/printing-counts") return Response.json({ counts: [] });
  return Response.json({ error: "not found" }, { status: 404 });
}

let handler: (url: string) => Response | Promise<Response>;
let requests: Request[];
let container: HTMLDivElement;
let root: Root;

const flush = (ms = 10) => act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  handler = defaultHandler;
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ url, signal: init?.signal ?? undefined });
      return Promise.resolve(handler(url));
    }),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll("dialog.playtest").forEach((element) => element.remove());
  vi.unstubAllGlobals();
});

const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
  );
const click = async (name: string) => {
  const target = button(name);
  if (!target) throw new Error(`no button ${name}`);
  await act(async () => target.click());
};
const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Chat"]');
const input = () => container.querySelector<HTMLInputElement>(".chat-panel-input")!;
const change = (target: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
const enter = (target: HTMLInputElement) =>
  act(
    async () =>
      void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })),
  );
const escape = (target: HTMLElement) =>
  act(
    async () =>
      void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
  );

async function render(route: Parameters<typeof ChatPanel>[0]["route"] = { view: "cards" }, firstRun = false) {
  await act(async () => root.render(<ChatPanel route={route} firstRun={firstRun} writeToken="token" />));
}

async function openPanel() {
  await click("Open chat");
  await flush();
}

async function ask(text: string) {
  const field = input();
  await change(field, text);
  await enter(field);
}

describe("chat launcher", () => {
  it("is a round 48 px button on every tab and opens the panel", async () => {
    await render();
    const launcher = button("Open chat");
    expect(launcher).toBeTruthy();
    expect(launcher!.className).toContain("chat-launcher");
    await openPanel();
    expect(panel()).toBeTruthy();
    expect(panel()!.getAttribute("role")).toBe("dialog");
    expect(panel()!.getAttribute("aria-label")).toBe("Chat");
    expect(button("Open chat")).toBeUndefined();
    expect(panel()!.querySelector('[role="log"]')!.getAttribute("aria-live")).toBe("polite");
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
  });

  it("is hidden in first-run mode and while Playtest is open", async () => {
    await render({ view: "cards" }, true);
    expect(button("Open chat")).toBeUndefined();
    await render({ view: "cards" }, false);
    expect(button("Open chat")).toBeTruthy();
    const playtest = document.createElement("dialog");
    playtest.className = "playtest";
    document.body.append(playtest);
    await flush();
    expect(button("Open chat")).toBeUndefined();
    playtest.remove();
    await flush();
    expect(button("Open chat")).toBeTruthy();
  });

  it("shows the deck name, deck placeholder and four deck chips", async () => {
    const deckId = uuid(2);
    handler = (url) => {
      if (url.startsWith("/api/decks")) return Response.json({ decks: [deckSummary(deckId, "Beginner Dragons")] });
      return defaultHandler(url);
    };
    await render({ view: "decks", deckId });
    await openPanel();
    expect(panel()!.textContent).toContain("Beginner Dragons");
    expect(input().getAttribute("placeholder")).toBe("Ask about this deck, or say what to change");
    for (const chip of [
      "What does it still need?",
      "Best cheap upgrades",
      "What does this deck cost?",
      "How many lands are in here?",
    ]) {
      expect(button(chip)).toBeTruthy();
    }
  });

  it("shows the generic chips on other tabs and sends a chip's text", async () => {
    await render({ view: "cards" });
    await openPanel();
    expect(input().getAttribute("placeholder")).toBe("Ask about your cards, or say what to change");
    expect(button("Find Sol Ring")).toBeTruthy();
    expect(button("How much is Sol Ring?")).toBeTruthy();
    expect(button("What can you do?")).toBeTruthy();
    await click("How much is Sol Ring?");
    await flush();
    expect(requests.some((request) => request.url.includes("/api/cards/search?q=Sol%20Ring"))).toBe(true);
  });
});

describe("chat conversation", () => {
  it("sends with Enter, shows the card row and clears the input", async () => {
    await render();
    await openPanel();
    await ask("Find Opt");
    await flush();
    expect(container.textContent).toContain("Find Opt");
    expect(container.textContent).toContain("Opt");
    expect(input().value).toBe("");
    const name = button("Opt");
    expect(name).toBeTruthy();
    expect(name!.closest(".chat-row")!.textContent).toContain("1 mana · Instant · own 0");
    expect(name!.closest(".chat-row")!.textContent).toContain("$0.50");
  });

  it("opens the card view from a name, uses the Cards tab actions, and returns focus to the name", async () => {
    await render();
    await openPanel();
    await ask("Find Opt");
    await flush();
    const name = button("Opt")!;
    await act(async () => name.click());
    await flush();
    const cardView = container.querySelector<HTMLDialogElement>("dialog.card-view");
    expect(cardView).toBeTruthy();
    expect(container.textContent).toContain("Scry 1.");
    expect(container.querySelector('[aria-label="Add Opt to a deck or wishlist"]')).toBeTruthy();
    const close = [...cardView!.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "Close card",
    )!;
    await act(async () => close.click());
    await flush();
    expect(container.querySelector("dialog.card-view")).toBeNull();
    expect(document.activeElement).toBe(name);
  });

  it("closes with Escape and returns focus to the round button", async () => {
    await render();
    await openPanel();
    await escape(input());
    await flush();
    expect(panel()).toBeNull();
    const launcher = button("Open chat")!;
    expect(document.activeElement).toBe(launcher);
  });

  it("shows Looking… after 300 ms while loading and disables Send", async () => {
    let release: (response: Response) => void = () => {};
    handler = (url) => {
      if (url.startsWith("/api/cards/search")) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return defaultHandler(url);
    };
    await render();
    await openPanel();
    await ask("Find Opt");
    const send = button("Send") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(container.textContent).not.toContain("Looking…");
    await flush(350);
    expect(container.querySelector(".chat-looking")?.textContent).toBe("Looking…");
    release(Response.json({ query: "Opt", matches: [match(1, "Opt")] }));
    await flush();
    expect(container.querySelector(".chat-looking")).toBeNull();
    expect(button("Opt")).toBeTruthy();
    expect((button("Send") as HTMLButtonElement).disabled).toBe(true);
  });

  it("aborts on Clear chat and does not show the late answer", async () => {
    let release: (response: Response) => void = () => {};
    handler = (url) => {
      if (url.startsWith("/api/cards/search")) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return defaultHandler(url);
    };
    await render();
    await openPanel();
    await ask("Find Opt");
    await flush();
    await click("Chat options");
    const clear = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
    expect(clear?.textContent).toBe("Clear chat");
    await act(async () => clear!.click());
    await flush();
    expect(requests.some((request) => request.url.includes("/api/cards/search") && request.signal?.aborted)).toBe(true);
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
    expect(container.querySelector(".chat-me")).toBeNull();
    release(Response.json({ query: "Opt", matches: [match(1, "Opt")] }));
    await flush();
    expect(container.querySelector(".chat-card-name")).toBeNull();
    expect(container.querySelector(".chat-a")).toBeNull();
  });

  it("shows a failed read with a Try again chip that retries", async () => {
    let fail = true;
    handler = (url) => {
      if (fail && url.startsWith("/api/cards/search")) return Response.json({ error: "bad" }, { status: 500 });
      return defaultHandler(url);
    };
    await render();
    await openPanel();
    await ask("Find Opt");
    await flush();
    expect(container.textContent).toContain("I couldn't read that. Try again.");
    fail = false;
    await click("Try again");
    await flush();
    expect(button("Opt")).toBeTruthy();
    expect([...container.querySelectorAll(".chat-me")]).toHaveLength(1);
  });

  it("keeps messages when the tab changes", async () => {
    await render({ view: "cards" });
    await openPanel();
    await ask("Find Opt");
    await flush();
    await render({ view: "wishlist" });
    await flush();
    expect(container.textContent).toContain("Opt");
    expect(panel()!.textContent).toContain("Chat");
  });

  it("clears the chat with the menu entry", async () => {
    await render();
    await openPanel();
    await ask("Find Opt");
    await flush();
    expect(button("Opt")).toBeTruthy();
    await click("Chat options");
    const clear = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
    await act(async () => clear!.click());
    await flush();
    expect(button("Opt")).toBeUndefined();
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
  });

  it("ends a cards block with one quiet more line", async () => {
    const many = Array.from({ length: 20 }, (_, index) => match(index + 1, `Many Card ${index + 1}`));
    const few = Array.from({ length: 9 }, (_, index) => match(index + 101, `Few Card ${index + 1}`));
    handler = (url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/cards/search") {
        const query = parsed.searchParams.get("q") ?? "";
        return Response.json({ query, matches: query.toLowerCase() === "many" ? many : few });
      }
      if (parsed.pathname === "/api/cards/printing-picker") return Response.json(picker);
      if (parsed.pathname === "/api/collection/printing-counts") return Response.json({ counts: [] });
      return defaultHandler(url);
    };
    await render();
    await openPanel();
    await ask("Find Many");
    await flush();
    await ask("Find Few");
    await flush();
    expect([...container.querySelectorAll(".chat-card-more")].map((line) => line.textContent)).toEqual([
      "And 12 more. Type more of the name to narrow it.",
      "And 1 more. Type more of the name to narrow it.",
    ]);
  });

  it("uses the card of an owned answer for Open it", async () => {
    await render();
    await openPanel();
    await ask("Do I have Opt?");
    await flush();
    expect(container.textContent).toContain("You don't own Opt.");
    await ask("Open it");
    await flush();
    expect(container.querySelector("dialog.card-view")).toBeTruthy();
  });

  it("rereads known names when the place changes and keeps the newest read", async () => {
    const firstDeck = uuid(2);
    const secondDeck = uuid(3);
    const pendingDecks: Array<(response: Response) => void> = [];
    handler = (url) => {
      if (url.startsWith("/api/decks")) {
        return new Promise<Response>((resolve) => {
          pendingDecks.push(resolve);
        });
      }
      return defaultHandler(url);
    };
    await render({ view: "decks", deckId: firstDeck });
    await openPanel();
    await flush();
    expect(pendingDecks).toHaveLength(1);
    await render({ view: "decks", deckId: secondDeck });
    await flush();
    expect(pendingDecks).toHaveLength(2);
    pendingDecks[1]!(Response.json({ decks: [deckSummary(secondDeck, "Deck B")] }));
    await flush();
    expect(panel()!.textContent).toContain("Deck B");
    pendingDecks[0]!(Response.json({ decks: [deckSummary(firstDeck, "Deck A")] }));
    await flush();
    expect(panel()!.textContent).toContain("Deck B");
    expect(panel()!.textContent).not.toContain("Deck A");
  });
});
