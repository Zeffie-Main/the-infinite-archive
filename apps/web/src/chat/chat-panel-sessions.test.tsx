// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAnswer, ChatContext } from "./answer-types.js";
import type { ChatIntent } from "./intent.js";

const mockState = vi.hoisted(() => ({
  handler: null as null | ((intent: ChatIntent, context: ChatContext) => ChatAnswer | Promise<ChatAnswer> | undefined),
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
const uuid = (number: number) => `40000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const card = (number: number, name: string) => ({
  oracleId: oracle(number),
  name,
  detail: "0 mana",
});
const cardA = card(1, "Opt");
const cardB = card(2, "Sol Ring");

const question = {
  message: "Which commander?",
  choices: [{ label: "Opt", text: "Build with Opt" }],
  commanderPrompt: "Make a commander deck",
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

function reviewAnswer(run: () => Promise<ChatAnswer>): ChatAnswer {
  return {
    blocks: [
      {
        kind: "review",
        title: "Change deck?",
        rows: [],
        notes: [],
        confirm: "Change deck",
        run,
      },
    ],
  };
}

const localAiStatus = {
  enabled: false,
  folder: "C:\\ai",
  model: "model.gguf",
  models: ["model.gguf"],
  problem: null,
  state: "ready",
};

type Request = { url: string; signal?: AbortSignal };

function defaultHandler(url: string): Response {
  const parsed = new URL(url, "http://localhost");
  if (parsed.pathname === "/api/decks") return Response.json({ decks: [] });
  if (parsed.pathname === "/api/wishlists") return Response.json({ wishlists: [] });
  if (parsed.pathname === "/api/collection/named/collections") {
    return Response.json({ state: "available", collections: [] });
  }
  if (parsed.pathname === "/api/chat/local-ai") return Response.json(localAiStatus);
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
const escape = (target: Element) =>
  act(
    async () =>
      void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
  );

async function render(route: Parameters<typeof ChatPanel>[0]["route"] = { view: "cards" }) {
  await act(async () => root.render(<ChatPanel route={route} writeToken="token" />));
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

const menuItems = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const menuLabel = (item: HTMLButtonElement) => (item.textContent ?? "").replace(/^(?:Chat \d+|Current) · /u, "").trim();
const menuLabels = () => menuItems().map(menuLabel);

async function openMenu() {
  await click("Chat options");
}

async function switchTo(name: string) {
  await openMenu();
  const item = menuItems().find((entry) => menuLabel(entry) === name);
  if (!item) throw new Error(`no thread ${name}`);
  await act(async () => item.click());
  await flush();
}

async function clearChat() {
  await openMenu();
  const clear = menuItems().find((entry) => menuLabel(entry) === "Clear chat");
  if (!clear) throw new Error("no Clear chat");
  await act(async () => clear.click());
  await flush();
}

describe("chat threads", () => {
  it("starts fresh chats, names stored threads by first message or draft and marks the current one", async () => {
    mockState.handler = (intent) => {
      if (intent.kind === "find" && intent.query === "A") {
        return { blocks: [{ kind: "text", text: "Answer A" }], about: [cardA] };
      }
      return { blocks: [{ kind: "text", text: "Answer" }] };
    };
    await render();
    await openPanel();
    await change(input(), "Draft only");
    await click("New chat");
    await flush();
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");

    await ask("Find A");
    await flush();
    expect(container.textContent).toContain("Answer A");
    await click("New chat");
    await flush();
    expect(container.querySelector(".chat-me")).toBeNull();

    await openMenu();
    expect(menuLabels()).toEqual(["Clear chat", "Draft only", "Find A", "New chat"]);
    const current = menuItems().at(-1)!;
    expect(current.textContent).toBe("Current · New chat");
    expect(current.getAttribute("aria-disabled")).toBe("true");
    await escape(current);

    await switchTo("Draft only");
    expect(input().value).toBe("Draft only");
    expect(container.querySelector(".chat-me")).toBeNull();
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe("Draft only".length);

    await switchTo("Find A");
    expect([...container.querySelectorAll(".chat-me")].map((item) => item.textContent)).toEqual(["Find A"]);
    expect(container.textContent).toContain("Answer A");
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
  });

  it("isolates drafts, messages, references and clarification state per thread", async () => {
    const probes: string[][] = [];
    const buildCalls: { request: string; cards: string[] }[] = [];
    mockState.handler = (intent, context) => {
      if (intent.kind === "find" && intent.query === "clarify") {
        return {
          blocks: [{ kind: "text", text: "Which commander?" }],
          about: [cardA],
          buildQuestions: [question],
        };
      }
      if (intent.kind === "find" && intent.query === "probe") {
        probes.push(context.cards.map((entry) => entry.name));
        return { blocks: [{ kind: "text", text: "Probe answer" }], about: [cardB] };
      }
      if (intent.kind === "build") {
        buildCalls.push({ request: intent.request, cards: context.cards.map((entry) => entry.name) });
        return { blocks: [{ kind: "text", text: `Built ${intent.request}` }] };
      }
      return { blocks: [{ kind: "text", text: "Other answer" }] };
    };
    await render();
    await openPanel();
    await ask("Find clarify");
    await flush();
    await change(input(), "Draft A");
    await click("New chat");
    await flush();
    await change(input(), "Draft B");
    await switchTo("Find clarify");
    expect(input().value).toBe("Draft A");
    await switchTo("Draft B");
    expect(input().value).toBe("Draft B");
    expect(container.querySelector(".chat-me")).toBeNull();
    await ask("Find probe");
    await flush();
    expect(probes).toEqual([[]]);
    expect(container.textContent).toContain("Probe answer");

    await ask("Choose Opt");
    await flush();
    expect(buildCalls).toEqual([]);
    expect(container.textContent).toContain("Other answer");

    await switchTo("Find clarify");
    expect(container.textContent).toContain("Which commander?");
    expect(container.textContent).not.toContain("Probe answer");
    expect(input().value).toBe("Draft A");
    await ask("Choose Opt");
    await flush();
    expect(buildCalls).toEqual([{ request: "Build with Opt", cards: ["Opt"] }]);
    expect(container.textContent).toContain("Built Build with Opt");
  });

  it("keeps a pending deck name question per thread and clears it on Clear chat", async () => {
    const built: string[] = [];
    mockState.handler = (intent) => {
      if (intent.kind === "build" && !intent.title) {
        return {
          blocks: [
            { kind: "text", text: "What should the deck be called?" },
            {
              kind: "choices",
              choices: [
                {
                  label: "Suggested deck",
                  intent: { kind: "build", request: intent.request, title: "Suggested deck" },
                },
              ],
            },
          ],
          nameQuestion: { request: intent.request, suggested: "Suggested deck", names: ["Suggested deck"] },
        };
      }
      if (intent.kind === "build") {
        built.push(intent.title ?? "");
        return { blocks: [{ kind: "text", text: `Built ${intent.title}` }] };
      }
      return { blocks: [{ kind: "text", text: "Other answer" }] };
    };
    await render();
    await openPanel();
    await ask("Build a dragon deck");
    await flush();
    await click("New chat");
    await flush();
    await ask("Build a goblin deck");
    await flush();
    await switchTo("Build a dragon deck");
    await ask("Goblin Party");
    await flush();
    expect(built).toEqual(["Goblin Party"]);
    expect(container.textContent).toContain("Built Goblin Party");
    await clearChat();
    await ask("Goblin Party");
    await flush();
    expect(built).toEqual(["Goblin Party"]);
    expect(container.textContent).toContain("Other answer");
  });

  it("clears only the current chat and does not accumulate blank threads", async () => {
    mockState.handler = (intent) => {
      if (intent.kind === "find") {
        return { blocks: [{ kind: "text", text: `Answer ${intent.query}` }] };
      }
      return { blocks: [{ kind: "text", text: "Answer" }] };
    };
    await render();
    await openPanel();
    await click("New chat");
    await click("New chat");
    await openMenu();
    expect(menuLabels()).toEqual(["Clear chat", "New chat"]);
    await escape(menuItems()[0]!);

    await ask("Find A");
    await flush();
    await click("New chat");
    await flush();
    await ask("Find B");
    await flush();
    await change(input(), "unsent draft");
    await clearChat();
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
    expect(input().value).toBe("");
    expect(container.querySelector(".chat-me")).toBeNull();
    expect(document.activeElement).toBe(input());

    await openMenu();
    expect(menuLabels()).toEqual(["Clear chat", "Find A", "New chat"]);
    await escape(menuItems()[0]!);
    await switchTo("Find A");
    expect([...container.querySelectorAll(".chat-me")].map((item) => item.textContent)).toEqual(["Find A"]);
    expect(container.textContent).toContain("Answer A");
    expect(container.textContent).not.toContain("Find B");
    await openMenu();
    expect(menuLabels()).toEqual(["Clear chat", "Find A"]);
    expect(menuItems().at(-1)?.textContent).toBe("Current · Find A");
  });

  it("expires waiting reviews when switching or starting a new chat", async () => {
    const run = vi.fn(async () => ({ blocks: [{ kind: "text" as const, text: "Changed." }] }));
    mockState.handler = (intent) => {
      if (intent.kind === "find" && intent.query === "seed") {
        return { blocks: [{ kind: "text", text: "Seed answer" }] };
      }
      if (intent.kind === "find" && intent.query === "review") return reviewAnswer(run);
      return { blocks: [{ kind: "text", text: "Answer" }] };
    };
    await render();
    await openPanel();
    await ask("Find seed");
    await flush();
    await click("New chat");
    await flush();
    await ask("Find review");
    await flush();
    expect(button("Change deck")).toBeTruthy();
    await switchTo("Find seed");
    expect(container.textContent).toContain("Seed answer");
    await switchTo("Find review");
    expect(container.textContent).toContain("Not changed.");
    expect(button("Change deck")).toBeUndefined();
    expect(run).not.toHaveBeenCalled();

    await ask("Find review");
    await flush();
    expect(button("Change deck")).toBeTruthy();
    await click("New chat");
    await flush();
    await switchTo("Find review");
    expect([...container.querySelectorAll(".chat-review-notes")].map((item) => item.textContent)).toEqual([
      "Not changed.",
      "Not changed.",
    ]);
    expect(button("Change deck")).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("blocks starting or switching during in-flight reads and writes", async () => {
    let releaseSlow: (answer: ChatAnswer) => void = () => {};
    let releaseWrite: (answer: ChatAnswer) => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<ChatAnswer>((resolve) => {
          releaseWrite = resolve;
        }),
    );
    mockState.handler = (intent) => {
      if (intent.kind === "find" && intent.query === "slow") {
        return new Promise<ChatAnswer>((resolve) => {
          releaseSlow = resolve;
        });
      }
      if (intent.kind === "find" && intent.query === "review") return reviewAnswer(run);
      return { blocks: [{ kind: "text", text: "Seed answer" }] };
    };
    await render();
    await openPanel();
    await ask("Find seed");
    await flush();
    await click("New chat");
    await flush();
    await ask("Find slow");
    expect((button("New chat") as HTMLButtonElement).disabled).toBe(true);
    await openMenu();
    const seedDuringRead = menuItems().find((entry) => menuLabel(entry) === "Find seed")!;
    expect(seedDuringRead.getAttribute("aria-disabled")).toBe("true");
    await act(async () => seedDuringRead.click());
    expect(container.querySelector(".chat-me")?.textContent).toBe("Find slow");
    await escape(seedDuringRead);

    releaseSlow({ blocks: [{ kind: "text", text: "Slow answer" }] });
    await flush();
    expect((button("New chat") as HTMLButtonElement).disabled).toBe(false);
    await openMenu();
    expect(
      menuItems()
        .find((entry) => menuLabel(entry) === "Find seed")
        ?.getAttribute("aria-disabled"),
    ).toBeNull();
    await escape(menuItems()[0]!);

    await ask("Find review");
    await flush();
    await click("Change deck");
    expect(run).toHaveBeenCalledTimes(1);
    expect((button("New chat") as HTMLButtonElement).disabled).toBe(true);
    await openMenu();
    const seedDuringWrite = menuItems().find((entry) => menuLabel(entry) === "Find seed")!;
    expect(seedDuringWrite.getAttribute("aria-disabled")).toBe("true");
    await act(async () => seedDuringWrite.click());
    expect(container.textContent).toContain("Change deck?");
    await escape(menuItems()[0]!);

    releaseWrite({ blocks: [{ kind: "text", text: "Written." }] });
    await flush();
    expect((button("New chat") as HTMLButtonElement).disabled).toBe(false);
    await openMenu();
    expect(
      menuItems()
        .find((entry) => menuLabel(entry) === "Find seed")
        ?.getAttribute("aria-disabled"),
    ).toBeNull();
  });

  it("preserves focus on menu dismissal, New chat and switching", async () => {
    mockState.handler = () => ({ blocks: [{ kind: "text", text: "Answer" }] });
    await render();
    await openPanel();
    await change(input(), "Draft A");
    await click("New chat");
    await flush();
    await change(input(), "Draft B");
    await openMenu();
    expect(document.activeElement).toBe(menuItems()[0]);
    await escape(menuItems()[0]!);
    expect(panel()).toBeTruthy();
    expect(document.activeElement).toBe(button("Chat options"));

    await switchTo("Draft A");
    expect(input().value).toBe("Draft A");
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe("Draft A".length);
    expect(input().selectionEnd).toBe("Draft A".length);

    await openMenu();
    expect(menuLabels()).toEqual(["Clear chat", "Draft B", "Draft A"]);
    expect(menuItems().at(-1)?.getAttribute("aria-disabled")).toBe("true");
    await escape(menuItems()[0]!);
    expect(document.activeElement).toBe(button("Chat options"));
  });

  it("shares app-wide lists and keeps the open place across threads", async () => {
    const deckId = uuid(2);
    handler = (url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/decks") {
        return Response.json({ decks: [deckSummary(deckId, "Shared deck")] });
      }
      return defaultHandler(url);
    };
    mockState.handler = (intent) => {
      if (intent.kind === "find" && intent.query === "A") {
        return { blocks: [{ kind: "text", text: "Answer A" }] };
      }
      return { blocks: [{ kind: "text", text: "Answer" }] };
    };
    await render({ view: "decks", deckId });
    await openPanel();
    expect(panel()!.textContent).toContain("Shared deck");
    const listReads = requests.filter((request) => request.url.startsWith("/api/decks")).length;
    expect(listReads).toBe(1);
    await ask("Find A");
    await flush();
    await click("New chat");
    await flush();
    await switchTo("Find A");
    expect(panel()!.textContent).toContain("Shared deck");
    expect(requests.filter((request) => request.url.startsWith("/api/decks")).length).toBe(listReads);
  });

  it("does not persist threads in browser storage or across a remount", async () => {
    const storageSnapshot = (storage: Storage) =>
      Array.from({ length: storage.length }, (_, index) => {
        const key = storage.key(index)!;
        return [key, storage.getItem(key)];
      });
    const storedBefore = storageSnapshot(localStorage);
    const sessionBefore = storageSnapshot(sessionStorage);
    mockState.handler = () => ({ blocks: [{ kind: "text", text: "Answer" }] });
    await render();
    await openPanel();
    await ask("Find A");
    await flush();
    await click("New chat");
    await flush();
    expect(storageSnapshot(localStorage)).toEqual(storedBefore);
    expect(storageSnapshot(sessionStorage)).toEqual(sessionBefore);

    const firstRoot = root;
    await act(async () => firstRoot.unmount());
    root = createRoot(container);
    await render();
    await openPanel();
    await openMenu();
    expect(menuLabels()).toEqual(["Clear chat", "New chat"]);
  });
});
