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

const solRingPicker = {
  state: "resolved",
  faces: [
    {
      faceIndex: 0,
      name: "Sol Ring",
      manaCost: "{1}",
      typeLine: "Artifact",
      power: null,
      toughness: null,
      loyalty: null,
      defense: null,
      oracleText: "{T}: Add {C}{C}.",
    },
  ],
  variants: [
    {
      printingId: printing(2),
      canonicalName: "Sol Ring",
      setCode: "tst",
      setName: "Test set",
      collectorNumber: "2",
      language: "en",
      finish: "nonfoil",
      eligible: true,
      comparisonPrice: { state: "known", amount: "1.25", observationId: 1 },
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

const localAiStatus = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  folder: "C:\\ai",
  model: "model.gguf",
  models: ["model.gguf"],
  problem: null,
  state: "ready",
  ...overrides,
});

const action = (overrides: Record<string, unknown> & { action: string }) => ({
  card: null,
  card2: null,
  topic: null,
  where: null,
  name: null,
  count: null,
  view: null,
  ...overrides,
});

type Request = { url: string; method: string; body?: unknown; signal?: AbortSignal };

function defaultHandler(url: string, init?: RequestInit): Response {
  const parsed = new URL(url, "http://localhost");
  if (parsed.pathname === "/api/decks") return Response.json({ decks: [] });
  if (parsed.pathname === "/api/wishlists") return Response.json({ wishlists: [] });
  if (parsed.pathname === "/api/collection/named/collections") {
    return Response.json({ state: "available", collections: [] });
  }
  if (parsed.pathname === "/api/chat/local-ai") return Response.json(localAiStatus());
  if (parsed.pathname === "/api/chat/local-ai/read" && init?.method === "POST") {
    return Response.json({ action: action({ action: "ask" }) });
  }
  if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
    return Response.json({
      status: "question",
      questions: [
        { message: "Which commander should the deck have?", choices: [] },
        { message: "Is $50 for the whole deck or for each card?", choices: [] },
      ],
    });
  }
  if (parsed.pathname === "/api/cards/directory") return Response.json({ cards: [], totalCards: 0 });
  if (parsed.pathname === "/api/cards/search") {
    const query = parsed.searchParams.get("q") ?? "";
    if (query.toLowerCase() === "opt") return Response.json({ query, matches: [match(1, "Opt")] });
    if (query.toLowerCase() === "sol ring") return Response.json({ query, matches: [match(2, "Sol Ring")] });
    return Response.json({ query, matches: [] });
  }
  if (parsed.pathname === "/api/cards/printing-picker") {
    if (parsed.searchParams.get("oracleId") === oracle(1)) return Response.json(picker);
    if (parsed.searchParams.get("oracleId") === oracle(2)) return Response.json(solRingPicker);
    return Response.json({ state: "unresolved" }, { status: 404 });
  }
  if (parsed.pathname === "/api/collection/printing-counts") return Response.json({ counts: [] });
  return Response.json({ error: "not found" }, { status: 404 });
}

let handler: (url: string, init?: RequestInit) => Response | Promise<Response>;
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
      let body: unknown;
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      requests.push({
        url,
        method: init?.method ?? "GET",
        ...(body === undefined ? {} : { body }),
        signal: init?.signal ?? undefined,
      });
      return Promise.resolve(handler(url, init));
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

const readRequests = () =>
  requests.filter((request) => new URL(request.url, "http://localhost").pathname === "/api/chat/local-ai/read");
const writeRequests = () =>
  requests.filter((request) => {
    if (request.method === "GET") return false;
    const path = new URL(request.url, "http://localhost").pathname;
    return path !== "/api/chat/local-ai/read" && path !== "/api/deck-kit/read-request";
  });
const readRequestBodies = () =>
  requests
    .filter((request) => new URL(request.url, "http://localhost").pathname === "/api/deck-kit/read-request")
    .map((request) => request.body);
const dataWrites = () =>
  requests.filter((request) => {
    if (request.method === "GET") return false;
    const path = new URL(request.url, "http://localhost").pathname;
    return path !== "/api/chat/local-ai/read" && path !== "/api/deck-kit/read-request";
  });

const commanderQuestion = (commanderPrompt = "Make a commander deck") => ({
  status: "question",
  questions: [{ message: "Which commander should the deck have?", choices: [], commanderPrompt }],
});

const commanderReady = (name: string) => ({
  status: "ready",
  request: {
    deck: "new",
    commanders: [{ name, oracleId: oracle(9) }],
    pool: "any",
    bracket: 2,
    maxTotal: 50,
    maxPerCard: null,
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
  },
});

function readAction(value: Record<string, unknown> & { action: string }): Response {
  return Response.json({ action: action(value) });
}

describe("local AI in the chat panel", () => {
  it("off means no read request", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai") return Response.json(localAiStatus({ enabled: false }));
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Glorp the bin");
    await flush();
    expect(readRequests()).toHaveLength(0);
    expect(container.textContent).toContain("I can only help with your cards, decks, binders and wishlists.");
    expect(container.textContent).not.toContain("I read that as");
  });

  it("a failed status read counts as off", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai") return Response.json({ error: "no" }, { status: 500 });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Glorp the bin");
    await flush();
    expect(readRequests()).toHaveLength(0);
  });

  it("a reading action answers with the extra line and still opens a single card view", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") {
        return readAction({ action: "open_card", card: "Opt" });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Glorp Opt");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(readRequests()[0]?.body).toEqual({
      text: "Glorp Opt",
      open: null,
      decks: [],
      wishlists: [],
      binders: [],
    });
    const paragraphs = [...container.querySelectorAll(".chat-a p")];
    expect(paragraphs[0]?.textContent).toBe("I read that as “Show Opt”.");
    expect(container.querySelector("dialog.card-view")).toBeTruthy();
  });

  it("a change only shows a button and sends no write before the click", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") {
        return readAction({ action: "add", card: "Opt", where: "open", count: 2 });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Toss two Opt in the pile");
    await flush();
    expect(container.textContent).toContain("Did you mean this?");
    expect(button("Add 2 Opt to this list")).toBeTruthy();
    expect(writeRequests()).toHaveLength(0);
    await click("Add 2 Opt to this list");
    await flush();
    expect(container.textContent).toContain("Open a deck or a wishlist first, or name one.");
    expect(writeRequests()).toHaveLength(0);
  });

  it("never sends one-at-a-time or refuse sentences", async () => {
    await render();
    await openPanel();
    await ask("Add Opt and remove Sol Ring");
    await flush();
    await ask("check google for prices");
    await flush();
    expect(readRequests()).toHaveLength(0);
    expect(container.textContent).toContain("One change at a time, please.");
    expect(container.textContent).toContain("I can't look things up online. I only know what is in your archive.");
  });

  it("a failed request shows the usual answer plus the line", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") {
        return Response.json({ error: "Local AI could not answer" }, { status: 503 });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Glorp the bin");
    await flush();
    expect(container.textContent).toContain("I can only help with your cards, decks, binders and wishlists.");
    const paragraphs = [...container.querySelectorAll(".chat-a p")];
    expect(paragraphs.at(-1)?.textContent).toBe("The local AI didn't answer.");
  });

  it("shows the starting line while the model starts", async () => {
    let release: (response: Response) => void = () => {};
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai") {
        return Response.json(localAiStatus({ state: "starting" }));
      }
      if (parsed.pathname === "/api/chat/local-ai/read") {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Glorp the bin");
    await flush(350);
    const status = container.querySelector('.chat-looking[role="status"]');
    expect(status?.textContent).toBe("Starting the local AI. This takes about half a minute the first time.");
    release(readAction({ action: "ask" }));
    await flush();
    expect(container.querySelector(".chat-looking")).toBeNull();
  });

  it("Clear chat aborts the read request", async () => {
    let release: (response: Response) => void = () => {};
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Glorp the bin");
    await flush(30);
    expect(readRequests()).toHaveLength(1);
    await click("Chat options");
    const clear = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
    await act(async () => clear!.click());
    await flush();
    expect(readRequests()[0]?.signal?.aborted).toBe(true);
    release(readAction({ action: "ask" }));
    await flush();
    expect(container.textContent).toContain("Ask me about your cards, decks, binders and wishlists.");
    expect(container.querySelector(".chat-me")).toBeNull();
  });

  it("sends the open place and caps each name list at 50 without names over 120 characters", async () => {
    const deckId = uuid(2);
    const longName = "L".repeat(121);
    const decks = [
      deckSummary(uuid(1), longName),
      deckSummary(deckId, "Dragons"),
      ...Array.from({ length: 50 }, (_, index) => deckSummary(uuid(index + 3), `Deck ${index + 1}`)),
    ];
    let readBody: unknown;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/decks") return Response.json({ decks });
      if (parsed.pathname === "/api/chat/local-ai/read") {
        readBody = JSON.parse(String(init?.body));
        return readAction({ action: "ask" });
      }
      return defaultHandler(url, init);
    };
    await render({ view: "decks", deckId });
    await openPanel();
    await ask("Glorp the bin");
    await flush();
    const body = readBody as { open: unknown; decks: string[] };
    expect(body.open).toEqual({ kind: "deck", name: "Dragons" });
    expect(body.decks).toHaveLength(50);
    expect(body.decks).not.toContain(longName);
    expect(body.decks[0]).toBe("Dragons");
  });

  it("does not send a sentence over 300 characters", async () => {
    await render();
    await openPanel();
    await ask(`Glorp ${"x".repeat(295)}`);
    await flush();
    expect(readRequests()).toHaveLength(0);
  });

  it("asks the local AI when a rules answer found nothing", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action: "owned", card: "Sol Ring" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(readRequests()[0]?.body).toMatchObject({ text: "do i have a sol ring lying around somewhere" });
    const paragraphs = [...container.querySelectorAll(".chat-a p")];
    expect(paragraphs[0]?.textContent).toBe("I read that as “How many Sol Ring you own”.");
    expect(container.textContent).toContain("You don't own Sol Ring.");
    expect(container.textContent).not.toContain("No card matches");
  });

  it("resolves local model references in this chat without sending the earlier messages", async () => {
    handler = (url, init) => {
      if (url.includes("/api/chat/local-ai/read")) return readAction({ action: "owned", card: "the second one" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Compare Opt and Sol Ring");
    await flush();
    const text = "Have I got the second one lying around?";
    await ask(text);
    await flush();
    expect(readRequests().map((request) => request.body)).toEqual([
      { text, open: null, decks: [], wishlists: [], binders: [] },
    ]);
    expect(container.textContent).toContain("You don't own Sol Ring.");
    await ask("What about the first one?");
    await flush();
    expect(container.textContent).toContain("You don't own Opt.");
    await ask("How much is it?");
    await flush();
    expect(container.querySelector(".chat-a:last-child")?.textContent).toContain("$0.50");
    await ask("And the second one?");
    await flush();
    expect(container.querySelector(".chat-a:last-child")?.textContent).toContain("$1.25");
    expect(readRequests()).toHaveLength(1);
  });

  it("asks which card if the model references a result that isn't here", async () => {
    handler = (url, init) => {
      if (url.includes("/api/chat/local-ai/read")) return readAction({ action: "card_price", card: "the second one" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Would the second one break the bank?");
    await flush();
    expect(container.textContent).toContain("Which card do you mean?");
    expect(requests.some((request) => request.url.includes("/api/cards/search"))).toBe(false);
  });

  it("checks the requested price even for an exact model card name", async () => {
    handler = (url, init) =>
      url.includes("/api/chat/local-ai/read") ? readAction({ action: "find", card: "Opt" }) : defaultHandler(url, init);
    await render();
    await openPanel();
    await ask("Any luck getting Opt under $0.50?");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(container.textContent).toContain("No card matches under $0.50");
    expect(container.querySelector(".chat-card-name")).toBeNull();
  });

  it("asks the local AI when a card search finds nothing", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action: "find", card: "Opt" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Find the one named Opt please");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(container.textContent).toContain("I read that as “Search cards for “Opt””.");
    expect(container.textContent).not.toContain("No card matches");
  });

  it("does not replace an empty filtered search with an unrelated cheap card", async () => {
    handler = (url, init) =>
      url.includes("/api/chat/local-ai/read") ? readAction({ action: "find", card: "Opt" }) : defaultHandler(url, init);
    await render();
    await openPanel();
    await ask("show me blue creatures that draw cards for under a dollar");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(container.textContent).toContain("No card matches Blue · Creature · under $1.00");
    expect(container.textContent).not.toContain("Opt");
  });

  it.each(["find", "add"] as const)("keeps an owned no-match when AI suggests %s", async (action) => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action, card: "Opt" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("find nonexistent card I own");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(container.textContent).toContain("No card matches");
    expect(container.textContent).not.toContain("I read that as");
  });

  it("keeps the no-match answer for a typed sentence when the local AI is off", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai") return Response.json(localAiStatus({ enabled: false }));
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    expect(readRequests()).toHaveLength(0);
    expect(container.textContent).toContain("No card matches “a sol ring lying around somewhere”.");
    expect(container.textContent).not.toContain("I read that as");
  });

  it("keeps the first answer without the failure line when a rules fallback read fails", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") {
        return Response.json({ error: "Local AI could not answer" }, { status: 503 });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    expect(container.textContent).toContain("No card matches “a sol ring lying around somewhere”.");
    expect(container.textContent).not.toContain("The local AI didn't answer.");
    expect(container.textContent).not.toContain("I read that as");
  });

  it("keeps the first answer when the local AI refuses", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action: "refuse" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    expect(container.textContent).toContain("No card matches “a sol ring lying around somewhere”.");
    expect(container.textContent).not.toContain("I read that as");
  });

  it("keeps the first answer when the parsed local AI action refuses", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read")
        return readAction({ action: "add", card: "Opt", where: "binder" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    expect(container.textContent).toContain("No card matches “a sol ring lying around somewhere”.");
    expect(container.textContent).not.toContain("I read that as");
    expect(container.textContent).not.toContain("I can't change binders");
  });

  it("shows the first answer once when the local AI's own answer also finds nothing", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action: "owned", card: "Zzzz" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    const paragraphs = [...container.querySelectorAll(".chat-a p")];
    expect(paragraphs.map((item) => item.textContent)).toEqual([
      "No card matches “a sol ring lying around somewhere”.",
    ]);
    expect(container.textContent).not.toContain("I read that as");
    expect(container.textContent).not.toContain("Zzzz");
  });

  it("keeps the first answer when the local AI drops the question of what you own", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action: "find", card: "Opt" });
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("do i have a sol ring lying around somewhere");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(container.textContent).toContain("No card matches “a sol ring lying around somewhere”.");
    expect(container.textContent).not.toContain("I read that as");
  });

  it("does not ask the local AI when the rules answer fully", async () => {
    await render();
    await openPanel();
    await ask("find Opt");
    await flush();
    expect(readRequests()).toHaveLength(0);
    expect(
      requests.filter((request) => new URL(request.url, "http://localhost").pathname === "/api/chat/local-ai"),
    ).toHaveLength(0);
    expect(container.textContent).toContain("Opt");
  });

  it("sends a build reading through the build path", async () => {
    let buildBody: unknown;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/chat/local-ai/read") return readAction({ action: "build" });
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        buildBody = JSON.parse(String(init?.body));
        return Response.json({ status: "missing-card-cache" });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("put together something with zombies for me, sixty bucks max");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(container.textContent).toContain("Did you mean this?");
    await click("Build a deck from what I wrote");
    await flush();
    expect(readRequests()).toHaveLength(1);
    expect(buildBody).toEqual({
      text: "put together something with zombies for me, sixty bucks max",
      openDeck: false,
    });
    expect(container.textContent).toContain("The card data for building decks isn't here yet.");
  });

  it("asks for a commander then carries a typed name into the review without local AI or a write", async () => {
    let deckReads = 0;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        deckReads += 1;
        return Response.json(deckReads === 1 ? commanderQuestion() : commanderReady("Inspirit, Flagship Vessel"));
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Make a commander deck with inspirit flagship vessel");
    await flush();
    expect(container.textContent).toContain("Which commander should the deck have?");
    await ask("Inspirit, flagship vessel");
    await flush();
    expect(container.textContent).toContain(
      "What should the deck be called? Select a name below, or type your own in the chat box.",
    );
    expect(button("Inspirit, Flagship Vessel")).toBeTruthy();
    expect(readRequests()).toHaveLength(0);
    expect(dataWrites()).toHaveLength(0);
    await ask("Inspirit Party");
    await flush();
    expect(container.textContent).toContain("What I understood");
    expect(container.textContent).toContain("Inspirit Party");
    expect(button("Inspirit, Flagship Vessel")).toBeTruthy();
    expect(readRequestBodies()).toEqual([
      { text: "Make a commander deck with inspirit flagship vessel", openDeck: false },
      { text: 'Make a commander deck with "Inspirit, flagship vessel"', openDeck: false },
      { text: 'Make a commander deck with "Inspirit, flagship vessel"', openDeck: false },
    ]);
    expect(readRequests()).toHaveLength(0);
    expect(dataWrites()).toHaveLength(0);
    expect([...container.querySelectorAll(".chat-me")].map((message) => message.textContent)).toEqual([
      "Make a commander deck with inspirit flagship vessel",
      "Inspirit, flagship vessel",
      "Inspirit Party",
    ]);
  });

  it("reuses an offered commander choice for a typed name ignoring case and punctuation", async () => {
    let deckReads = 0;
    const choice = 'Build a deck around "Inspirit, Flagship Vessel"';
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        deckReads += 1;
        return Response.json(
          deckReads === 1
            ? {
                status: "question",
                questions: [
                  {
                    message: "Which commander do you mean?",
                    choices: [{ label: "Inspirit, Flagship Vessel", text: choice }],
                    commanderPrompt: "Make a commander deck",
                  },
                ],
              }
            : commanderReady("Inspirit, Flagship Vessel"),
        );
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Make a commander deck with inspirit flagship vessel");
    await flush();
    await ask("inspirit flagship vessel");
    await flush();
    expect(container.textContent).toContain(
      "What should the deck be called? Select a name below, or type your own in the chat box.",
    );
    await click("Inspirit's Hoard");
    await flush();
    expect(container.textContent).toContain("What I understood");
    expect(container.textContent).toContain("Inspirit's Hoard");
    expect(readRequestBodies()).toEqual([
      { text: "Make a commander deck with inspirit flagship vessel", openDeck: false },
      { text: choice, openDeck: false },
      { text: choice, openDeck: false },
    ]);
    expect(readRequests()).toHaveLength(0);
    expect(dataWrites()).toHaveLength(0);
  });

  it("clears a pending commander reply on Clear chat", async () => {
    let deckReads = 0;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        deckReads += 1;
        return Response.json(commanderQuestion());
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Make a commander deck with inspirit flagship vessel");
    await flush();
    expect(container.textContent).toContain("Which commander should the deck have?");
    await click("Chat options");
    const clear = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
    await act(async () => clear!.click());
    await flush();
    expect(container.querySelector(".chat-me")).toBeNull();
    await ask("Inspirit, Flagship Vessel");
    await flush();
    expect(deckReads).toBe(2);
    expect(readRequests()).toHaveLength(1);
  });

  it("lets an explicit Show through and clears a pending reply with the new answer", async () => {
    let deckReads = 0;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        deckReads += 1;
        return Response.json(commanderQuestion());
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Make a commander deck with inspirit flagship vessel");
    await flush();
    await ask("Show Opt");
    await flush();
    expect(deckReads).toBe(1);
    expect(container.querySelector("dialog.card-view")).toBeTruthy();
    await ask("Inspirit, Flagship Vessel");
    await flush();
    expect(deckReads).toBe(2);
    expect(readRequests()).toHaveLength(1);
  });

  it("lets a new build request through while a commander question is pending", async () => {
    let deckReads = 0;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        deckReads += 1;
        return Response.json(deckReads === 1 ? commanderQuestion() : commanderReady("Atraxa, Grand Unifier"));
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Make a commander deck with inspirit flagship vessel");
    await flush();
    await ask("Build a dragon deck");
    await flush();
    expect(container.textContent).toContain(
      "What should the deck be called? Select a name below, or type your own in the chat box.",
    );
    await ask("Dragon deck");
    await flush();
    expect(container.textContent).toContain("What I understood");
    expect(container.textContent).toContain("Dragon deck");
    expect(readRequestBodies()).toEqual([
      { text: "Make a commander deck with inspirit flagship vessel", openDeck: false },
      { text: "Build a dragon deck", openDeck: false },
      { text: "Build a dragon deck", openDeck: false },
    ]);
    expect(readRequests()).toHaveLength(0);
  });

  it("asks for the deck name and reviews it under the typed name without local AI or a write", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        return Response.json(commanderReady("Atraxa, Grand Unifier"));
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Build a dragon deck");
    await flush();
    expect(container.textContent).toContain(
      "What should the deck be called? Select a name below, or type your own in the chat box.",
    );
    expect(button("Atraxa, Grand Unifier")).toBeTruthy();
    expect(readRequests()).toHaveLength(0);
    expect(dataWrites()).toHaveLength(0);
    await ask("Sol Ring");
    await flush();
    expect(container.textContent).toContain("What I understood");
    expect(container.textContent).toContain("Sol Ring");
    expect(readRequestBodies()).toEqual([
      { text: "Build a dragon deck", openDeck: false },
      { text: "Build a dragon deck", openDeck: false },
    ]);
    expect(readRequests()).toHaveLength(0);
    expect(dataWrites()).toHaveLength(0);
  });

  it("answers a question typed at the name prompt as usual and writes nothing", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        return Response.json(commanderReady("Atraxa, Grand Unifier"));
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("Build a dragon deck");
    await flush();
    expect(container.textContent).toContain(
      "What should the deck be called? Select a name below, or type your own in the chat box.",
    );
    await ask("how much is Sol Ring");
    await flush();
    expect(container.textContent).toContain("$1.25");
    expect(container.textContent).not.toContain("What I understood");
    expect(dataWrites()).toHaveLength(0);
    expect(readRequests()).toHaveLength(0);
  });

  it("offers commander choices for a deck wish without a build verb, without the local AI", async () => {
    const choice = "Make a commander deck with Edgar Markov for $75";
    let deckReads = 0;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        deckReads += 1;
        return Response.json(
          deckReads === 1
            ? {
                status: "question",
                questions: [
                  {
                    message: "Which commander should the deck have?",
                    choices: [{ label: "Edgar Markov", text: choice }],
                    commanderPrompt: "Make a commander deck",
                  },
                ],
              }
            : commanderReady("Edgar Markov"),
        );
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("lifegain vampires for $75");
    await flush();
    expect(container.textContent).toContain("Which commander should the deck have?");
    expect(button("Edgar Markov")).toBeTruthy();
    expect(readRequests()).toHaveLength(0);
    await click("Edgar Markov");
    await flush();
    expect(container.textContent).toContain(
      "What should the deck be called? Select a name below, or type your own in the chat box.",
    );
    expect(button("Edgar Markov")).toBeTruthy();
    expect(readRequests()).toHaveLength(0);
    expect(readRequestBodies()).toEqual([
      { text: "lifegain vampires for $75", openDeck: false },
      { text: choice, openDeck: false },
      { text: choice, openDeck: false },
    ]);
  });

  it("gives the usual answer when the build reader answers two questions", async () => {
    await render();
    await openPanel();
    await ask("hello");
    await flush();
    expect([...container.querySelectorAll(".chat-a p")].map((item) => item.textContent)).toEqual([
      "I can only help with your cards, decks, binders and wishlists.",
    ]);
    expect(button("Search cards for “hello”")).toBeTruthy();
    expect(readRequestBodies()).toHaveLength(1);
    expect(readRequests()).toHaveLength(1);
  });

  it("gives the usual answer and still asks the local AI when the build reader fails", async () => {
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST") {
        return Response.json({ error: "reader down" }, { status: 500 });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("hello");
    await flush();
    expect([...container.querySelectorAll(".chat-a p")].map((item) => item.textContent)).toEqual([
      "I can only help with your cards, decks, binders and wishlists.",
    ]);
    expect(button("Search cards for “hello”")).toBeTruthy();
    expect(readRequestBodies()).toHaveLength(1);
    expect(readRequests()).toHaveLength(1);
  });

  it("asks the build reader only when a search finds nothing", async () => {
    let found = true;
    handler = (url, init) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/cards/directory") {
        return Response.json({
          offset: 0,
          limit: 8,
          totalCards: found ? 1 : 0,
          cards: found ? [match(1, "Dragon Egg")] : [],
        });
      }
      return defaultHandler(url, init);
    };
    await render();
    await openPanel();
    await ask("red dragons");
    await flush();
    expect(readRequestBodies()).toHaveLength(0);
    expect(button("Dragon Egg")).toBeTruthy();
    found = false;
    await ask("red dragons");
    await flush();
    expect(readRequestBodies()).toEqual([{ text: "red dragons", openDeck: false }]);
  });

  it("does not ask the build reader about a deck price question", async () => {
    await render();
    await openPanel();
    await ask("how much is my deck worth");
    await flush();
    expect(container.querySelector(".chat-a")).toBeTruthy();
    expect(readRequestBodies()).toHaveLength(0);
  });
});
