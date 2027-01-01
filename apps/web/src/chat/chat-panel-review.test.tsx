// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAnswer, ChatContext } from "./answer-types.js";
import type { DeckEditorActions } from "../decks/deck-screen-types.js";
import type { ChatIntent } from "./intent.js";

const mockState = vi.hoisted(() => ({
  handler: null as null | ((intent: ChatIntent, context: ChatContext) => ChatAnswer | undefined),
}));

vi.mock("./answer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./answer.js")>();
  return {
    answerChat: (intent: ChatIntent, context: ChatContext) => {
      const result = mockState.handler?.(intent, context);
      if (result !== undefined) return Promise.resolve(result);
      return actual.answerChat(intent, context);
    },
  };
});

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

const optCard = {
  oracleId: oracle(1),
  name: "Opt",
  printingId: printing(1),
  detail: "1 mana · Instant · own 0",
  price: "$0.50",
};
const sentryCard = {
  oracleId: oracle(2),
  name: "Ogre Sentry",
  printingId: printing(2),
  detail: "2 mana · Creature · own 1",
  price: "$0.08",
};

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

const match = (number: number, name: string) => ({
  oracleId: oracle(number),
  canonicalName: name,
  matchedName: name,
  matchKind: "primary",
  sourceSnapshotId: snapshot,
});

function reviewAnswer(run: () => Promise<ChatAnswer>): ChatAnswer {
  return {
    blocks: [
      {
        kind: "review",
        title: "Change Beginner Dragons?",
        rows: [
          { delta: "−1", label: "Ogre Sentry", card: sentryCard },
          { delta: "+1", label: "Opt", card: optCard },
        ],
        notes: ["New price $26.96. Still legal, still Bracket 1."],
        confirm: "Change deck",
        run,
      },
    ],
  };
}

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
  mockState.handler = null;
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

async function render(
  route: Parameters<typeof ChatPanel>[0]["route"] = { view: "cards" },
  extra: Partial<Parameters<typeof ChatPanel>[0]> = {},
) {
  await act(async () => root.render(<ChatPanel route={route} writeToken="token" {...extra} />));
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

async function clearChat() {
  await click("Chat options");
  const clear = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
  await act(async () => clear!.click());
  await flush();
}

describe("review blocks", () => {
  it("shows the review box and runs confirm once on a double click, then rereads names", async () => {
    let release: (answer: ChatAnswer) => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<ChatAnswer>((resolve) => {
          release = resolve;
        }),
    );
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "review" ? reviewAnswer(run) : undefined;
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    expect(container.textContent).toContain("Change Beginner Dragons?");
    expect(container.textContent).toContain("Ogre Sentry");
    expect(container.textContent).toContain("$0.50");
    expect(container.textContent).toContain("New price $26.96. Still legal, still Bracket 1.");
    const confirm = button("Change deck")!;
    const cancel = button("Cancel")!;
    const beforeDecks = requests.filter((request) => request.url.startsWith("/api/decks")).length;
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(confirm.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    release({ blocks: [{ kind: "text", text: "Deck changed." }] });
    await flush();
    expect(button("Change deck")).toBeUndefined();
    expect(button("Cancel")).toBeUndefined();
    expect(container.textContent).toContain("Deck changed.");
    expect(requests.filter((request) => request.url.startsWith("/api/decks")).length).toBe(beforeDecks + 1);
  });

  it("opens the card view from a review row and returns focus there", async () => {
    const run = vi.fn(async () => ({ blocks: [{ kind: "text" as const, text: "Changed." }] }));
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "review" ? reviewAnswer(run) : undefined;
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    const name = button("Opt")!;
    await act(async () => name.click());
    await flush();
    const cardView = container.querySelector<HTMLDialogElement>("dialog.card-view");
    expect(cardView).toBeTruthy();
    const close = [...cardView!.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "Close card",
    )!;
    await act(async () => close.click());
    await flush();
    expect(document.activeElement).toBe(button("Opt"));
  });

  it("cancels without running and says Not changed.", async () => {
    const run = vi.fn(async () => ({ blocks: [{ kind: "text" as const, text: "Changed." }] }));
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "review" ? reviewAnswer(run) : undefined;
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    await click("Cancel");
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not changed.");
    expect(button("Change deck")).toBeUndefined();
    expect(button("Cancel")).toBeUndefined();
  });

  it("cancels with Change something, puts its sentence back and focuses the input at the end", async () => {
    const run = vi.fn(async () => ({ blocks: [{ kind: "text" as const, text: "Built." }] }));
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "review"
        ? {
            blocks: [
              {
                kind: "review",
                title: "What I understood",
                facts: [{ label: "Commander", value: "Opt", valueCard: optCard }],
                rows: [],
                notes: ["This makes a new deck. The cards wait in Build mode until you press Save."],
                confirm: "Build it",
                cancel: { label: "Change something", text: "Build a dragon deck" },
                run,
              },
            ],
          }
        : undefined;
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    expect(container.textContent).toContain("What I understood");
    expect(button("Opt")?.classList.contains("chat-card-name")).toBe(true);
    await click("Change something");
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not built.");
    expect(container.textContent).not.toContain("Not changed.");
    expect(button("Build it")).toBeUndefined();
    expect(button("Change something")).toBeUndefined();
    const field = input();
    expect(field.value).toBe("Build a dragon deck");
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe("Build a dragon deck".length);
    expect(field.selectionEnd).toBe("Build a dragon deck".length);
  });

  it("turns a waiting review into Not changed. when another message is sent", async () => {
    const run = vi.fn(async () => ({ blocks: [{ kind: "text" as const, text: "Changed." }] }));
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "review" ? reviewAnswer(run) : undefined;
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    await ask("help");
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not changed.");
    expect(button("Change deck")).toBeUndefined();
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
  });

  it("never confirms from typed yes/ok/do it/confirm/cancel", async () => {
    await render();
    await openPanel();
    for (const word of ["yes", "ok", "do it", "confirm", "cancel"]) {
      const run = vi.fn(async () => ({ blocks: [{ kind: "text" as const, text: "Changed." }] }));
      mockState.handler = (intent) =>
        intent.kind === "find" && intent.query === "review" ? reviewAnswer(run) : undefined;
      await ask("Find review");
      await flush();
      await ask(word);
      await flush();
      expect(run).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Please use the buttons on the review card.");
      expect(container.textContent).toContain("Not changed.");
    }
  });

  it("shows the failure line when run throws", async () => {
    const run = vi.fn(async () => {
      throw new Error("boom");
    });
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "review" ? reviewAnswer(run) : undefined;
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    await click("Change deck");
    await flush();
    expect(container.textContent).toContain("Something went wrong. Check before you try again.");
    expect(button("Change deck")).toBeUndefined();
    expect(button("Cancel")).toBeUndefined();
  });

  it("does not abort a running write on Clear chat and drops its answer", async () => {
    let release: (answer: ChatAnswer) => void = () => {};
    let capturedSignal: AbortSignal | undefined;
    const run = vi.fn(
      () =>
        new Promise<ChatAnswer>((resolve) => {
          release = resolve;
        }),
    );
    mockState.handler = (intent, context) => {
      if (intent.kind === "find" && intent.query === "review") {
        capturedSignal = context.signal;
        return reviewAnswer(run);
      }
      return undefined;
    };
    await render();
    await openPanel();
    await ask("Find review");
    await flush();
    await click("Change deck");
    expect(run).toHaveBeenCalledTimes(1);
    await clearChat();
    expect(capturedSignal?.aborted).toBe(false);
    release({ blocks: [{ kind: "text", text: "Should not appear." }] });
    await flush();
    expect(container.textContent).not.toContain("Should not appear.");
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
  });
});

describe("undo blocks", () => {
  it("runs Undo once, removes the chip and adds its answer", async () => {
    let release: (answer: ChatAnswer) => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<ChatAnswer>((resolve) => {
          release = resolve;
        }),
    );
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "undo"
        ? {
            blocks: [
              { kind: "text", text: "Added Opt to the wishlist Trade." },
              { kind: "undo", run },
            ],
          }
        : undefined;
    await render();
    await openPanel();
    await ask("Find undo");
    await flush();
    const undo = button("Undo")!;
    const beforeDecks = requests.filter((request) => request.url.startsWith("/api/decks")).length;
    await act(async () => {
      undo.click();
      undo.click();
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(button("Undo")).toBeUndefined();
    release({ blocks: [{ kind: "text", text: "Undone." }] });
    await flush();
    expect(button("Undo")).toBeUndefined();
    expect(container.textContent).toContain("Undone.");
    expect(requests.filter((request) => request.url.startsWith("/api/decks")).length).toBe(beforeDecks + 1);
  });
});

describe("table rows and context", () => {
  it("shows a table row with a card as a name button and uses table cards as the last answer", async () => {
    mockState.handler = (intent) =>
      intent.kind === "find" && intent.query === "table"
        ? {
            blocks: [
              {
                kind: "table",
                caption: "Price comparison",
                rows: [{ label: "Opt", value: "$0.50", card: optCard }],
              },
            ],
          }
        : undefined;
    await render();
    await openPanel();
    await ask("Find table");
    await flush();
    const rowButton = button("Opt")!;
    expect(rowButton.classList.contains("chat-card-name")).toBe(true);
    await act(async () => rowButton.click());
    await flush();
    const cardView = container.querySelector<HTMLDialogElement>("dialog.card-view");
    expect(cardView).toBeTruthy();
    const close = [...cardView!.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "Close card",
    )!;
    await act(async () => close.click());
    await flush();
    expect(document.activeElement).toBe(rowButton);
    await ask("Open the first one");
    await flush();
    expect(container.querySelector("dialog.card-view")).toBeTruthy();
  });

  it("passes writeToken and the deck editor actions read when the answer is made", async () => {
    const deckId = uuid(2);
    const actions = {
      editFrom: { deckId, buildMode: true, entries: vi.fn(), apply: vi.fn() },
      changeQuantity: vi.fn(),
      remove: vi.fn(),
      moveCopy: vi.fn(),
      moveBoard: vi.fn(),
      saveTokenPrinting: vi.fn(),
      retrySave: vi.fn(),
    } as unknown as DeckEditorActions;
    const ref = { current: actions };
    let seen: ChatContext | null = null;
    const lastSeen = (): ChatContext | null => seen;
    mockState.handler = (_intent, context) => {
      seen = context;
      return undefined;
    };
    await render({ view: "decks", deckId }, { deckEditorActionsRef: ref });
    await openPanel();
    await ask("Find Opt");
    await flush();
    expect(seen).toMatchObject({ writeToken: "token", deckEditor: { deckId, actions } });
    await render({ view: "cards" }, { deckEditorActionsRef: ref });
    await ask("Find Opt");
    await flush();
    expect(lastSeen()?.deckEditor).toMatchObject({ deckId, actions });
    await render({ view: "decks", deckId }, { deckEditorActionsRef: { current: null } });
    await ask("Find Opt");
    await flush();
    expect(lastSeen()?.deckEditor).toBeNull();
  });

  it("waits for a running reread, so a list made a moment ago is known by its name", async () => {
    let finish: (response: Response) => void = () => {};
    const seen: ChatIntent[] = [];
    mockState.handler = (intent) => {
      seen.push(intent);
      return { blocks: [{ kind: "text", text: "Added." }] };
    };
    handler = (url) =>
      url.startsWith("/api/decks")
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : defaultHandler(url);
    await render();
    await openPanel();
    await ask("Add Opt to Chat stroll");
    await flush();
    expect(seen).toEqual([]);
    const deck = {
      deckId: uuid(2),
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-12-01T12:00:00.000Z",
      versionId: uuid(1),
      revision: 1,
      title: "Chat stroll",
      entryCount: 0,
      commanderColors: [],
      commanderColorState: "unknown",
      artwork: null,
      registered: false,
    };
    finish(Response.json({ decks: [deck] }));
    await flush();
    expect(seen).toMatchObject([{ kind: "change", target: { kind: "deck", name: "Chat stroll" } }]);
    expect(panel()!.textContent).toContain("Added.");
  });
});
