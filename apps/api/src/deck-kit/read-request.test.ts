import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { KitCard } from "../../../../packages/deck-kit/lib/data.mjs";
import { readDeckRequest } from "./read-request.js";

const cards = JSON.parse(
  readFileSync(new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url), "utf8"),
) as KitCard[];

const resolveFrom = (from: KitCard[]) => (name: string) => {
  const card = from.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  return card?.oracle_id ? { name: card.name, oracleId: card.oracle_id } : null;
};

const resolveCommander = resolveFrom(cards);

const extraCard = (name: string, identity: string, extra: Record<string, unknown> = {}) =>
  ({
    oracle_id: `test-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    name,
    type_line: "Legendary Creature — Human",
    legalities: { commander: "legal" },
    color_identity: [...identity],
    ...extra,
  }) as KitCard;

it("asks the plain commander question when no fixture commander fits the read theme", async () => {
  const result = await readDeckRequest({
    text: "Build a deck with a dragon theme",
    openDeck: false,
    cards,
    resolveCommander,
  });
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander should the deck have?",
        commanderPrompt: "Build a deck with a dragon theme",
        choices: [],
      },
    ],
  });
});

it("offers up to five commanders that fit a read theme when the commander is missing", async () => {
  const result = await readDeckRequest({
    text: "Build a deck with an angel theme",
    openDeck: false,
    cards,
    resolveCommander,
  });
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(result.questions).toEqual([
    {
      message: "Which commander? These fit angel.",
      commanderPrompt: "Build a deck with an angel theme",
      choices: [
        {
          label: "Giada, Font of Hope",
          text: 'Build a deck with an angel theme around "Giada, Font of Hope"',
        },
        {
          label: "Atraxa, Grand Unifier",
          text: 'Build a deck with an angel theme around "Atraxa, Grand Unifier"',
        },
      ],
    },
  ]);
});

it("falls back to the plain commander question when the ideas worker fails or returns nothing", async () => {
  const failed = await readDeckRequest({
    text: "Build a deck with a dragon theme",
    openDeck: false,
    cards,
    resolveCommander,
    commanderIdeas: async () => {
      throw new Error("worker failed");
    },
  });
  expect(failed).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander should the deck have?",
        commanderPrompt: "Build a deck with a dragon theme",
        choices: [],
      },
    ],
  });
  const empty = await readDeckRequest({
    text: "Build a deck with a dragon theme",
    openDeck: false,
    cards: [],
    resolveCommander,
    commanderIdeas: async () => ({ names: [], fitsTheme: false }),
  });
  expect(empty).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander should the deck have?",
        commanderPrompt: "Build a deck with a dragon theme",
        choices: [],
      },
    ],
  });
});

it('turns "no two-card combos" into a hard no-go and reads again', async () => {
  const result = await readDeckRequest({
    text: "Build a deck around Atraxa, Grand Unifier with no two-card combos",
    openDeck: false,
    cards,
    resolveCommander,
  });
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error(JSON.stringify(result));
  expect(result.request.noGos).toEqual(["two-card-combos"]);
});

it("asks when a short name fits two commanders and takes the only fit or a full name as it is", async () => {
  const read = (text: string, openDeck = false, from = cards) =>
    readDeckRequest({ text, openDeck, cards: from, resolveCommander });
  const atraxa = cards.find(({ name }) => name === "Atraxa, Grand Unifier")!;
  const twoAtraxas = [...cards, { ...atraxa, name: "Atraxa, Second Fixture", oracle_id: "second-atraxa" }];
  expect(await read("build an atraxa superfriends deck", false, twoAtraxas)).toMatchObject({
    status: "question",
    questions: [
      {
        message: "Which commander do you mean?",
        choices: [{ label: "Atraxa, Grand Unifier" }, { label: "Atraxa, Second Fixture" }],
      },
    ],
  });
  expect(await read("build an atraxa deck for $60 total")).toMatchObject({
    status: "ready",
    request: { deck: "new", commanders: [{ name: "Atraxa, Grand Unifier" }], maxTotal: 60 },
  });
  expect(await read("build Atraxa, Grand Unifier for $200 total")).toMatchObject({
    status: "ready",
    request: { deck: "new", commanders: [{ name: "Atraxa, Grand Unifier" }], maxTotal: 200 },
  });
  expect(await read("Build it for $50 total", true)).toMatchObject({ status: "ready", request: { deck: "open" } });
});

it("keeps a commander clarification in the same deck request when an instant shares its name", async () => {
  const ship = {
    name: "Inspirit, Flagship Vessel",
    oracle_id: "ship",
    type_line: "Legendary Artifact — Spacecraft",
    power: "5",
    toughness: "5",
    legalities: { commander: "legal" },
  };
  const instant = { name: "Inspirit", oracle_id: "instant", type_line: "Instant" };
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: [instant, ship],
      resolveCommander: (name) => (name === ship.name ? { name, oracleId: ship.oracle_id } : null),
    });
  const ready = { status: "ready", request: { commanders: [{ name: ship.name, oracleId: "ship" }] } };
  expect(await read("Make a commander deck with inspirit flagship vessel")).toMatchObject(ready);
  const base = "Make a commander deck at bracket 3 under $50 total";
  expect(await read(base + " with inspirit flag ship vessel")).toMatchObject({
    ...ready,
    request: { ...ready.request, bracket: 3, maxTotal: 50 },
  });
  for (const text of [
    base,
    base + " with Inspirit",
    base + ' with "Unknown Ship"',
    base + " with Sol Ring as my commander",
  ]) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(JSON.stringify(result));
    const question = result.questions[0]!;
    expect(question.commanderPrompt).toBe(base);
    if (text.endsWith("Inspirit")) {
      expect(question.choices.map(({ label }) => label)).toEqual([ship.name]);
      expect(await read(question.choices[0]!.text)).toMatchObject(ready);
    }
    expect(await read(`${question.commanderPrompt} with "Inspirit, flagship vessel"`)).toMatchObject({
      ...ready,
      request: { ...ready.request, bracket: 3, maxTotal: 50 },
    });
  }
});

it("reads short and quoted commander wording after with … as my/the commander and keeps constraints", async () => {
  const read = (text: string, from = cards) =>
    readDeckRequest({ text, openDeck: false, cards: from, resolveCommander });
  for (const text of [
    "Make me an EDH deck with Giada as my commander",
    "Build a deck with Giada as the commander",
    'Build a deck with "Giada, Font of Hope" as my commander',
    "Build Giada as my commander",
  ]) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: {
        deck: "new",
        commanders: [{ name: "Giada, Font of Hope", oracleId: "00000000-0000-0000-0000-000000000018" }],
        pool: "any",
        maxTotal: null,
        bracket: null,
      },
    });
  }
  expect(
    await read('Make me an EDH deck with Giada as my commander at bracket 3 under $50 total without "Sol Ring"'),
  ).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Giada, Font of Hope" }],
      bracket: 3,
      maxTotal: 50,
      exclude: ["Sol Ring"],
    },
  });
  expect(await read("Build a deck with Giada as my commander with no two-card combos")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Giada, Font of Hope" }], noGos: ["two-card-combos"] },
  });
});

it("asks for an ambiguous short commander and refuses guesses from alternatives or non-commanders", async () => {
  const resolveFrom = (from: KitCard[]) => (name: string) => {
    const card = from.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
    return card?.oracle_id ? { name: card.name, oracleId: card.oracle_id } : null;
  };
  const giada = cards.find(({ name }) => name === "Giada, Font of Hope")!;
  const twoGiadas = [...cards, { ...giada, name: "Giada, Second Fixture", oracle_id: "second-giada" }];
  const read = (text: string, from = cards) =>
    readDeckRequest({ text, openDeck: false, cards: from, resolveCommander: resolveFrom(from) });
  for (const text of [
    "Build a deck with Giada as the commander under $50 at bracket 3",
    'Build a deck with "Giada" as my commander',
  ]) {
    const result = await read(text, twoGiadas);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(JSON.stringify(result));
    const question = result.questions[0]!;
    expect(question.message).toBe("Which commander do you mean?");
    expect(question.choices.map(({ label }) => label)).toEqual(["Giada, Font of Hope", "Giada, Second Fixture"]);
    for (const [index, name] of [
      [0, "Giada, Font of Hope"],
      [1, "Giada, Second Fixture"],
    ] as const) {
      expect(await read(question.choices[index]!.text, twoGiadas)).toMatchObject({
        status: "ready",
        request: {
          commanders: [{ name }],
          maxTotal: text.includes("$50") ? 50 : null,
          bracket: text.includes("bracket 3") ? 3 : null,
        },
      });
    }
  }
  for (const text of [
    "Build a deck with Sol Ring as the commander",
    'Build a deck with "Unknown Ship" as my commander',
    "Build a deck with Giada as the commander or Atraxa as the commander",
    "Don't build a deck with Giada as my commander",
    "Build a deck with Giada as the commander at bracket 6",
    "Build a deck with Giada using only cards in my binder Trade",
  ]) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
  }
});

it("reads collection-only wording and nearby phrasing", async () => {
  const read = (text: string) => readDeckRequest({ text, openDeck: false, cards, resolveCommander });
  for (const text of [
    "Build me a deck with Giada, Font of Hope using only cards I own",
    "Build a deck with Giada using only my collection",
    "Build a deck with Giada using only cards from my collection",
    "Build a deck with Giada using only cards in my collection",
    "Build a deck with Giada using only cards that I own",
    "Build a deck with Giada using only cards I already own",
    "Build a deck with Giada using only owned cards",
    "Build a deck with Giada using just cards I own",

    "Build a deck with Giada using my collection only",
    "Build a deck with Giada only using my collection",
  ]) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: {
        deck: "new",
        commanders: [{ name: "Giada, Font of Hope" }],
        pool: "collection",
        maxTotal: null,
        maxPerCard: null,
      },
    });
  }
  expect(
    await read('Build a deck with Giada as my commander using only cards I own at bracket 2 without "Sol Ring"'),
  ).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Giada, Font of Hope" }],
      pool: "collection",
      bracket: 2,
      exclude: ["Sol Ring"],
    },
  });
});

it("asks instead of broadening collection-only wording when a budget is also given", async () => {
  const read = (text: string) => readDeckRequest({ text, openDeck: false, cards, resolveCommander });
  expect(await read("Build a deck with Giada using only cards I own under $5 per card")).toMatchObject({
    status: "ready",
    request: { pool: "collection", maxTotal: null, maxPerCard: 5 },
  });
  const base =
    'Build a deck with Giada as my commander using only cards I own at bracket 2 under $50 total without "Sol Ring"';
  for (const [text, expected] of [
    [base, { maxTotal: 50, maxPerCard: null }],
    ["Build a deck with Giada using only my collection for $50", { maxTotal: 50, maxPerCard: null }],
  ] as const) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(JSON.stringify(result));
    const question = result.questions[0]!;
    expect(question.message).toContain("only cards you own");
    expect(question.choices.map(({ label }) => label)).toEqual(["Only my collection", "Allow buying new cards"]);
    const owned = await read(question.choices[0]!.text);
    expect(owned, text).toMatchObject({
      status: "ready",
      request: {
        commanders: [{ name: "Giada, Font of Hope" }],
        pool: "collection",
        maxTotal: null,
        maxPerCard: null,
        bracket: text === base ? 2 : null,
        exclude: text === base ? ["Sol Ring"] : [],
      },
    });
    const buys = await read(question.choices[1]!.text);
    expect(buys, text).toMatchObject({
      status: "ready",
      request: {
        commanders: [{ name: "Giada, Font of Hope" }],
        pool: "collection",
        ...expected,
        bracket: text === base ? 2 : null,
        exclude: text === base ? ["Sol Ring"] : [],
      },
    });
  }
});

it("offers exact-colour commanders that fit a theme and round-trips the choice", async () => {
  const br = extraCard("Test Rakdos Commander", "BR");
  const all = [...cards, br];
  const calls: { theme: string | null; colors: string | null }[] = [];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        return { names: ["Test Rakdos Commander"], fitsTheme: true };
      },
    });
  const result = await read("Build a sacrifice deck in black and red");
  expect(calls).toEqual([{ theme: "sacrifice", colors: "BR" }]);
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander? These are black and red and fit sacrifice.",
        commanderPrompt: "Build a sacrifice deck in black and red",
        choices: [
          {
            label: "Test Rakdos Commander",
            text: 'Build a sacrifice deck in black and red around "Test Rakdos Commander"',
          },
        ],
      },
    ],
  });
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(await read(result.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Test Rakdos Commander" }] },
  });
});

it("says when no commander fits the theme in the wished colours and still offers popular ones", async () => {
  const wu = extraCard("Test Azorius Commander", "WU");
  const all = [...cards, wu];
  const calls: { theme: string | null; colors: string | null }[] = [];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        return { names: ["Test Azorius Commander"], fitsTheme: false };
      },
    });
  const result = await read("Build a white and blue control deck");
  expect(calls).toEqual([{ theme: "control", colors: "WU" }]);
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "I don't know a white and blue commander that fits control. These white and blue ones are popular.",
        commanderPrompt: "Build a white and blue control deck",
        choices: [
          {
            label: "Test Azorius Commander",
            text: 'Build a white and blue control deck around "Test Azorius Commander"',
          },
        ],
      },
    ],
  });
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(await read(result.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Test Azorius Commander" }] },
  });
});

it("offers popular commanders in exactly the wished colours when there is no theme", async () => {
  const green = extraCard("Test Mono Green Commander", "G");
  const all = [...cards, green];
  const calls: { theme: string | null; colors: string | null }[] = [];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        return { names: ["Test Mono Green Commander"], fitsTheme: true };
      },
    });
  const result = await read("Build a mono-green deck");
  expect(calls).toEqual([{ theme: null, colors: "G" }]);
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander? These are mono-green.",
        commanderPrompt: "Build a mono-green deck",
        choices: [
          {
            label: "Test Mono Green Commander",
            text: 'Build a mono-green deck around "Test Mono Green Commander"',
          },
        ],
      },
    ],
  });
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(await read(result.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Test Mono Green Commander" }] },
  });
  const empty = await readDeckRequest({
    text: "Build a mono-green deck",
    openDeck: false,
    cards: all,
    resolveCommander: resolveFrom(all),
    commanderIdeas: async () => ({ names: [], fitsTheme: false }),
  });
  expect(empty).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander should the deck have?",
        commanderPrompt: "Build a mono-green deck",
        choices: [],
      },
    ],
  });
});

it("asks a colour conflict with a keep choice, tidied text and a commander-free prompt", async () => {
  const meren = extraCard("Meren of Clan Nel Toth", "BG");
  const all = [...cards, meren];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
    });
  const result = await read("Build a deck around Meren of Clan Nel Toth in black and red");
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "Meren of Clan Nel Toth is black and green, not black and red. Which do you want?",
        commanderPrompt: "Build a deck in black and red",
        choices: [
          {
            label: "Keep Meren of Clan Nel Toth",
            text: "Build a deck around Meren of Clan Nel Toth",
          },
        ],
      },
    ],
  });
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  const choiceText = result.questions[0]!.choices[0]!.text;
  expect(await read(choiceText)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Meren of Clan Nel Toth" }] },
  });

  const leading = await read("Build a black and red sacrifice deck around Meren of Clan Nel Toth");
  if (leading.status !== "question") throw new Error(JSON.stringify(leading));
  expect(leading.questions[0]!.choices[0]!.text).toBe("Build a sacrifice deck around Meren of Clan Nel Toth");
  expect(await read(leading.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Meren of Clan Nel Toth" }] },
  });

  const trailing = await read("Build a deck around Meren of Clan Nel Toth, black and red");
  if (trailing.status !== "question") throw new Error(JSON.stringify(trailing));
  expect(trailing.questions[0]!.choices[0]!.text).toBe("Build a deck around Meren of Clan Nel Toth");
  expect(await read(trailing.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Meren of Clan Nel Toth" }] },
  });
});

it("names both commanders in a colour conflict and keeps the choice round-trip ready", async () => {
  const thrasios = extraCard("Thrasios, Triton Hero", "UG", {
    oracle_text: "Partner\n{4}: Draw a card.",
  });
  const tymna = extraCard("Tymna the Weaver", "WB", {
    oracle_text: "Partner\nAt the beginning of combat on your turn, you may pay 2 life.",
  });
  const all = [...cards, thrasios, tymna];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
    });
  const result = await read("Build a deck around Thrasios, Triton Hero and Tymna the Weaver in black and red");
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message:
          "Thrasios, Triton Hero and Tymna the Weaver are white, blue, black and green, not black and red. Which do you want?",
        commanderPrompt: "Build a deck in black and red",
        choices: [
          {
            label: "Keep Thrasios, Triton Hero and Tymna the Weaver",
            text: "Build a deck around Thrasios, Triton Hero and Tymna the Weaver",
          },
        ],
      },
    ],
  });
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(await read(result.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Thrasios, Triton Hero" }, { name: "Tymna the Weaver" }] },
  });
});

it("#2340 E sends colour wishes to commander ideas and keeps unknown wording visible", async () => {
  const green = extraCard("Green Goblin, Nemesis", "BR");
  const white = extraCard("White Tiger, Ava Ayala", "W");
  const monoGreen = extraCard("Test Ramp Commander", "G");
  const dimir = extraCard("Test Zombie Commander", "UB");
  const fixture = [...cards, green, white, monoGreen, dimir];
  const resolveCommander = resolveFrom(fixture);
  for (const [text, expected, theme, candidate, unknown] of [
    ["Build a green ramp deck", "G", null, monoGreen.name, null],
    ["Build a white weenie deck", "W", null, white.name, "weenie"],
    ["Build a UB zombie deck", "UB", "zombie", dimir.name, null],
  ] as const) {
    const options = {
      openDeck: false,
      cards: fixture,
      resolveCommander,
      commanderIdeas: async (_cards: KitCard[], wish: { theme: string | null; colors: string | null }) => {
        expect(wish).toEqual({ theme, colors: expected });
        return { names: [candidate], fitsTheme: theme != null };
      },
    };
    const result = await readDeckRequest({ ...options, text });
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions[0]?.choices[0]?.label, text).toBe(candidate);
    if (unknown) expect(result.questions[1]?.message).toContain(`“${unknown}”`);
    const chosen = result.questions[0]?.choices[0]?.text ?? "";
    const reread = await readDeckRequest({ ...options, text: chosen });
    if (unknown) {
      expect(reread.status === "question" && reread.questions[0]?.message).toContain(`“${unknown}”`);
    } else {
      expect(reread).toMatchObject({
        status: "ready",
        request: {
          commanders: [{ name: candidate }],
          themes: theme ? [theme] : [],
          amounts: candidate === monoGreen.name ? [{ job: "ramp", min: 18 }] : [],
        },
      });
    }
  }
  const name = await readDeckRequest({
    text: "Build a White Tiger deck",
    openDeck: false,
    cards: fixture,
    resolveCommander,
  });
  expect(name).toMatchObject({ status: "ready", request: { commanders: [{ name: white.name }] } });
});

it("#2340 F offers bracket and total budget buttons that replay through the reader", async () => {
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const fixture = [...cards, krenko];
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture, resolveCommander: resolveFrom(fixture) });
  for (const [text, message, values, field] of [
    ["Build a casual Krenko, Mob Boss deck", "What does “casual” mean for you?", [1, 2, 3], "bracket"],
    ["Build a powerful Krenko, Mob Boss deck", "What does “powerful” mean for you?", [3, 4], "bracket"],
    ["Build a cheap Krenko, Mob Boss deck", "How much may the deck cost?", [50, 100, 200], "maxTotal"],
    [
      "Build a budget Krenko, Mob Boss deck using my collection",
      "How much may the new cards cost?",
      [50, 100, 200],
      "maxTotal",
    ],
  ] as const) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(text);
    const question = result.questions[0];
    expect(question?.message).toBe(message);
    expect(question?.choices.map(({ label }) => label)).toEqual(
      values.map((value) => (field === "bracket" ? `Bracket ${value}` : `Up to $${value}`)),
    );
    for (const [index, choice] of (question?.choices ?? []).entries()) {
      expect(await read(choice.text)).toMatchObject({
        status: "ready",
        request: { [field]: values[index], commanders: [{ name: krenko.name }] },
      });
    }
  }
});

it("#2340 G joins filler gaps and only offers removal when the wishes survive", async () => {
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const fixture = [...cards, krenko];
  const commanderIdeas = async () => {
    throw new Error("Validation must not look up commanders");
  };
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture, resolveCommander: resolveFrom(fixture), commanderIdeas });
  for (const [tail, piece, offer] of [
    ["with creative sleeves", "creative sleeves", true],
    ["with a smooth curve", "smooth curve", true],
    ["that glows", "glows", true],
    ["that glows", "glows", true],
    ["without any red dragons", "without any red dragons", true],
    ["with no weird goblins", "no weird goblins", true],
    ["with nothing weird", "nothing weird", true],
    ["against board wipes", "against board wipes", false],
    ["with at least 10 foil cards", "at least 10 foil", false],
    [", whatnot that, storm", "whatnot", false],
  ] as const) {
    const result = await read(`Build Krenko, Mob Boss ${tail}`);
    if (result.status !== "question") throw new Error(tail);
    const question = result.questions.find(({ message }) => message.includes(`“${piece}”`));
    expect(question?.choices, tail).toEqual(offer ? [{ label: "Leave that out", text: "Build Krenko, Mob Boss" }] : []);
    if (offer && question?.choices[0])
      expect(await read(question.choices[0].text)).toMatchObject({
        status: "ready",
        request: { commanders: [{ name: krenko.name }], themes: [] },
      });
  }
});

function amountReader(extra: KitCard[] = []) {
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const fixture = [
    ...cards,
    krenko,
    extraCard("Board the Weatherlight", "W", { type_line: "Sorcery" }),
    extraCard("Drawn from Dreams", "U", { type_line: "Sorcery" }),
    ...["Ramp", "Card Draw"].map((name) =>
      extraCard(name, "", {
        type_line: "Card",
        legalities: { commander: "not_legal" },
      }),
    ),
    ...extra,
  ];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture,
      resolveCommander: resolveFrom(fixture),
      commanderIdeas: async () => ({ names: [krenko.name], fitsTheme: true }),
    });
  return { read, build: (tail: string) => read(`Build Krenko, Mob Boss ${tail}`) };
}

it.each([
  ["10 removal spells", [{ job: "removal", min: 10 }]],
  ["at least 10 board wipes", [{ job: "wipes", min: 10 }]],
  ["exactly 10 card draw", [{ job: "draw", min: 10, max: 10 }]],
  ["at most 3 spot removal", [{ job: "removal", max: 3 }]],
  ["no more than 3 tutors", [{ job: "tutors", max: 3 }]],
  ["up to 3 sweepers", [{ job: "wipes", max: 3 }]],
  ["max 3 draw spells", [{ job: "draw", max: 3 }]],
  ["more than 3 boardwipes", [{ job: "wipes", min: 4 }]],
  ["fewer than 3 wraths", [{ job: "wipes", max: 2 }]],
  ["lots of removal", [{ job: "removal", min: 12 }]],
  ["fewer tutors", [{ job: "tutors", max: 1 }]],
  ["with a ramp theme", [{ job: "ramp", min: 18 }]],
  ["with removal", [{ job: "removal", min: 6 }]],
  ["with board wipes", [{ job: "wipes", min: 2 }]],
  [
    "lots of ramp and card draw",
    [
      { job: "ramp", min: 18 },
      { job: "draw", min: 17 },
    ],
  ],
  [
    "10 removal spells, 4 board wipes",
    [
      { job: "removal", min: 10 },
      { job: "wipes", min: 4 },
    ],
  ],
  ["at least 4 ramp and at most 6 ramp", [{ job: "ramp", min: 4, max: 6 }]],
  [
    "more than 3 card draw and at most 6 removal",
    [
      { job: "draw", min: 4 },
      { job: "removal", max: 6 },
    ],
  ],
  ["with Ramp", [{ job: "ramp", min: 10 }]],
] as const)("#2345 maps %s to the build request", async (tail, amounts) => {
  const { build } = amountReader();
  expect(await build(tail)).toMatchObject({ status: "ready", request: { amounts } });
});

it("#2345 keeps hard no-gos and can combine them with amounts for other jobs", async () => {
  const { build } = amountReader();
  expect(await build("no tutors but lots of board wipes")).toMatchObject({
    status: "ready",
    request: { noGos: ["tutors"], amounts: [{ job: "wipes", min: 4 }] },
  });
  expect(await build("no tutors and no board wipes")).toMatchObject({
    status: "ready",
    request: { noGos: ["tutors", "board-wipes"], amounts: [] },
  });
});

it.each([
  ["at least 37 ramp", "At least 36 ramp", [{ job: "ramp", min: 36 }], []],
  ["33 card draw", "At least 32 card draw", [{ job: "draw", min: 32 }], []],
  ["exactly 27 removal", "Exactly 26 removal", [{ job: "removal", min: 26, max: 26 }], []],
  ["at most 13 board wipes", "At most 12 board wipes", [{ job: "wipes", max: 12 }], []],
  ["at most 21 tutors", "At most 20 tutors", [{ job: "tutors", max: 20 }], []],
  ["at least 10 removal and at most 3 removal", "At least 10 removal", [{ job: "removal", min: 10 }], []],
  ["at least 10 removal and at most 3 removal", "At most 3 removal", [{ job: "removal", max: 3 }], []],
  [
    "lots of ramp and card draw, at most 4 ramp",
    "At most 4 ramp",
    [
      { job: "ramp", max: 4 },
      { job: "draw", min: 17 },
    ],
    [],
  ],
  ["no board wipes, lots of board wipes and ramp", "No board wipes", [{ job: "ramp", min: 18 }], ["board-wipes"]],
  ["no board wipes and 4 board wipes", "No board wipes", [], ["board-wipes"]],
  ["no board wipes and 4 board wipes", "4 board wipes", [{ job: "wipes", min: 4 }], []],
  ["4 board wipes and no board wipes", "No board wipes", [], ["board-wipes"]],
  ["4 board wipes and no board wipes", "4 board wipes", [{ job: "wipes", min: 4 }], []],
] as const)("#2345 offers a working correction for %s", async (tail, label, amounts, noGos) => {
  const { build, read } = amountReader();
  const result = await build(`${tail}, bracket 3`);
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(tail);
  const choice = result.questions.flatMap((question) => question.choices).find((choice) => choice.label === label);
  expect(choice).toBeDefined();
  expect(await read(choice?.text ?? "")).toMatchObject({ status: "ready", request: { amounts, noGos, bracket: 3 } });
});

it.each([
  ["40 ramp", "at least 36 ramp", [{ job: "ramp", min: 36 }]],
  [
    "100 removal and lots of draw",
    "at least 26 removal and lots of draw",
    [
      { job: "draw", min: 17 },
      { job: "removal", min: 26 },
    ],
  ],
] as const)("#2347 keeps the deck lead when fixing %s", async (tail, replacement, amounts) => {
  const { read } = amountReader();
  const lead = "Build a Krenko, Mob Boss deck with ";
  const result = await read(lead + tail);
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(tail);
  expect(result.questions[0]?.choices[0]?.text).toBe(lead + replacement);
  expect(await read(lead + replacement)).toMatchObject({ status: "ready", request: { amounts } });
});

it.each([
  ["a goblin deck with 10 removal", ["goblin"], [{ job: "removal", min: 10 }]],
  ["a goblin deck with lots of removal", ["goblin"], [{ job: "removal", min: 12 }]],
  ["a goblin deck with few board wipes", ["goblin"], [{ job: "wipes", max: 1 }]],
  ["a goblin deck with removal", ["goblin"], [{ job: "removal", min: 6 }]],
  ["a goblin deck with removal heavy", ["goblin"], [{ job: "removal", min: 12 }]],
  ["a goblin deck with 8–10 removal", ["goblin"], [{ job: "removal", min: 8, max: 10 }]],
  ["a ramp deck", [], [{ job: "ramp", min: 18 }]],
  [
    "a control deck with lots of board wipes and card draw",
    ["control"],
    [
      { job: "draw", min: 17 },
      { job: "wipes", min: 4 },
    ],
  ],
  ["I want to play goblins", ["goblin"], []],
  ["I want to play dragons but with fewer board wipes", ["dragon"], [{ job: "wipes", max: 1 }]],
] as const)("#2347 preserves the amounts and theme when choosing a commander for %s", async (text, themes, amounts) => {
  const { read } = amountReader();
  const result = await read(text);
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(text);
  const choice = result.questions
    .flatMap((question) => question.choices)
    .find(({ label }) => label === "Krenko, Mob Boss");
  expect(choice?.text).toBe(`${text} around "Krenko, Mob Boss"`);
  expect(await read(choice?.text ?? "")).toMatchObject({
    status: "ready",
    request: { themes, amounts, commanders: [{ name: "Krenko, Mob Boss" }] },
  });
});

it.each([
  ", my playgroup runs a lot of board wipes",
  ", opponents have lots of removal",
  "for a table with lots of board wipes",
  "that can survive lots of board wipes",
  "that doesn't need lots of ramp",
  "that can recover from lots of board wipes",
  "resilient to lots of removal",
])("#2347 leaves out the whole context in %s", async (tail) => {
  const { read } = amountReader();
  const result = await read(`Build a Krenko, Mob Boss deck ${tail}`);
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(tail);
  const choices = result.questions
    .flatMap((question) => question.choices)
    .filter(({ label }) => label === "Leave that out");
  expect(choices.length).toBeGreaterThan(0);
  for (const choice of choices) {
    expect(await read(choice.text)).toMatchObject({ status: "ready", request: { amounts: [] } });
  }
});

it("#2347 replaces some rare cards in its correction", async () => {
  const { build, read } = amountReader();
  const result = await build("with some rare cards");
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error("Expected the rarity pick");
  const choice = result.questions[0]?.choices[0];
  expect(choice?.text).toBe("Build Krenko, Mob Boss with only rares");
  expect(await read(choice?.text ?? "")).toMatchObject({ status: "ready", request: { rarities: ["rare"] } });
});

it.each([
  "against board wipes",
  "beats removal",
  "no fear of board wipes",
  "board wipes are ok",
  "removal is fine",
  "removal proof",
  "punishes card draw",
  "draws hate",
  "more goblins than removal",
  "with tutors",
  "lots of tutors",
])("#2345 asks about %s without treating it as an amount", async (tail) => {
  const { build } = amountReader();
  expect(await build(tail)).toMatchObject({ status: "question" });
});

it.each(["Removal", "Drawn from Dreams", "Board the Weatherlight"])("#2345 keeps the exact card %s", async (name) => {
  const { build } = amountReader([extraCard("Removal", "B", { type_line: "Sorcery" })]);
  expect(await build(`with ${name}`)).toMatchObject({ status: "ready", request: { keep: [name], amounts: [] } });
});

it("#2345 offers commanders for affirmative play and for a ramp deck", async () => {
  const { read } = amountReader();
  for (const text of [
    "I want to play a goblin deck",
    "I'd like to play a goblin deck",
    "I’d like to play a goblin deck",
  ]) {
    const result = await read(text);
    expect(result.status).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions[0]?.message).toBe("Which commander? These fit goblin.");
    expect(await read(result.questions[0]?.choices[0]?.text ?? "")).toMatchObject({
      status: "ready",
      request: { themes: ["goblin"] },
    });
  }
  for (const text of [
    "I want to play against Krenko",
    "I don't want to play Krenko",
    "I want to play a goblin deck against Krenko",
    "I want to play Sol Ring in this deck",
    "I want to play with friends",
    "I want to play it",
    "I want to play a game",
    "I want to play Krenko, Mob Boss and add Sol Ring",
  ]) {
    const result = await read(text);
    expect(result.status).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions.every((question) => question.commanderPrompt === undefined)).toBe(true);
  }
  expect(await read('a ramp deck around "Krenko, Mob Boss"')).toMatchObject({
    status: "ready",
    request: { amounts: [{ job: "ramp", min: 18 }] },
  });
});

it("#2340 keeps strong a power word, keeps the colour, and never offers a removal that changes or repeats a wish", async () => {
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const fixture = [...cards, krenko, extraCard("Strong, the Brutish Thespian", "RG")];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture,
      resolveCommander: resolveFrom(fixture),
      commanderIdeas: async () => ({ names: [], fitsTheme: true }),
    });
  const questions = async (text: string) => {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result.request)}`);
    return result.questions;
  };
  expect((await questions("Build a strong angel deck")).map(({ message }) => message)).toContain(
    "What does “strong” mean for you?",
  );
  expect((await questions("Build a cool blue wizard deck")).map(({ message }) => message).join()).not.toContain("cool");
  {
    const [question] = await questions("Build a Krenko, Mob Boss deck better than precon level");
    expect(question?.choices).toEqual([]);
  }
  {
    const [question] = await questions("Build a Krenko, Mob Boss deck only with old cards");
    expect(question?.choices).toEqual([{ label: "Leave that out", text: "Build a Krenko, Mob Boss deck" }]);
    expect(await read(question.choices[0]!.text)).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: krenko.name }] },
    });
  }
  expect(await questions("Build a Krenko, Mob Boss deck without more than $50")).not.toEqual([]);
  expect(await read("Krenko, Mob Boss, no stax, bracket 3")).toMatchObject({
    status: "ready",
    request: { bracket: 3, noGos: ["stax"], commanders: [{ name: krenko.name }] },
  });
});

function everydayFixture() {
  const garland = extraCard("Garland, Knight of Cornelia // Chaos, the Endless", "R", {
    faces: [{ name: "Garland, Knight of Cornelia" }, { name: "Chaos, the Endless" }],
  });
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const greenElf = extraCard("Green Elf Commander", "G");
  const fiveColor = extraCard("Test Five Color Commander", "WUBRG");
  const themeCommander = extraCard("Test Theme Commander", "R");
  const all = [
    ...cards,
    krenko,
    extraCard("Dragon Man, Reformed Robot", "R"),
    greenElf,
    garland,
    fiveColor,
    themeCommander,
  ];
  const readFrom = (from: KitCard[]) => resolveFrom(from);
  return { all, krenko, greenElf, fiveColor, themeCommander, resolve: readFrom(all) };
}

it("#2348 rules 1, 8 and 14: ramp themes, goodstuff and chaos reach the right commander question", async () => {
  const fixture = everydayFixture();
  const calls: { theme: string | null; colors: string | null }[] = [];
  const ideasByName: Record<string, string> = {
    dragon: fixture.themeCommander.name,
    elf: fixture.greenElf.name,
    landfall: fixture.themeCommander.name,
  };
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        const names =
          options.colors === "WUBRG"
            ? [fixture.fiveColor.name]
            : [ideasByName[options.theme ?? ""] ?? fixture.themeCommander.name];
        return { names, fitsTheme: options.theme != null };
      },
    });
  const dragon = await read("build me a dragon ramp deck");
  expect(calls.at(-1)).toEqual({ theme: "dragon", colors: null });
  expect(dragon).toMatchObject({
    status: "question",
    questions: [
      {
        message: "Which commander? These fit dragon.",
        choices: [
          {
            label: fixture.themeCommander.name,
            text: 'build me a dragon ramp deck around "Test Theme Commander"',
          },
        ],
      },
    ],
  });
  expect(await read('build me a dragon ramp deck around "Test Theme Commander"')).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: fixture.themeCommander.name }],
      themes: ["dragon"],
      amounts: [{ job: "ramp", min: 18 }],
    },
  });
  const greenElf = await read("build a green elf ramp deck");
  expect(calls.at(-1)).toEqual({ theme: "elf", colors: "G" });
  expect(greenElf).toMatchObject({
    status: "question",
    questions: [
      {
        message: "Which commander? These are mono-green and fit elf.",
        choices: [
          {
            label: fixture.greenElf.name,
            text: 'build a green elf ramp deck around "Green Elf Commander"',
          },
        ],
      },
    ],
  });
  expect(await read('build a green elf ramp deck around "Green Elf Commander"')).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: fixture.greenElf.name }], themes: ["elf"], amounts: [{ job: "ramp", min: 18 }] },
  });
  const landfall = await read("build a landfall ramp deck");
  expect(calls.at(-1)).toEqual({ theme: "landfall", colors: null });
  expect(landfall).toMatchObject({
    status: "question",
    questions: [{ message: "Which commander? These fit landfall." }],
  });
  const refused = await read("build a deck against a dragon ramp deck");
  if (refused.status !== "question") throw new Error(JSON.stringify(refused));
  expect(
    refused.questions.flatMap(({ choices }) => choices).some(({ label }) => label === "Dragon Man, Reformed Robot"),
  ).toBe(false);
  expect(refused.questions.some(({ message }) => message === "Which commander do you mean?")).toBe(false);

  const goodstuff = await read("build a five color goodstuff deck");
  expect(calls.at(-1)).toEqual({ theme: null, colors: "WUBRG" });
  expect(goodstuff).toMatchObject({
    status: "question",
    questions: [
      {
        message: "Which commander? These are five-color.",
        choices: [
          {
            label: fixture.fiveColor.name,
            text: 'build a five color goodstuff deck around "Test Five Color Commander"',
          },
        ],
      },
    ],
  });
  expect(JSON.stringify(goodstuff)).not.toContain("goodstuff”");
  const alone = await read("build a goodstuff deck");
  expect(alone).toMatchObject({
    status: "question",
    questions: [{ message: "Which commander should the deck have?", choices: [] }],
  });
  expect(JSON.stringify(alone)).not.toContain("goodstuff”");

  const chaos = await read("build a chaos deck");
  if (chaos.status !== "question") throw new Error(JSON.stringify(chaos));
  expect(chaos.questions.some(({ message }) => message === "Which commander do you mean?")).toBe(false);
  expect(chaos.questions.flatMap(({ choices }) => choices).some(({ label }) => label.includes("Chaos"))).toBe(false);
  expect(await read("build a Garland, Knight of Cornelia // Chaos, the Endless deck")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Garland, Knight of Cornelia // Chaos, the Endless" }] },
  });
});

it("#2348 rule 3: lots of a plural type offers its commander and keeps removal", async () => {
  const fixture = everydayFixture();
  const calls: { theme: string | null; colors: string | null }[] = [];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        return { names: [fixture.krenko.name], fitsTheme: true };
      },
    });
  const result = await read("build a deck with lots of goblins and removal");
  expect(calls).toEqual([{ theme: "goblin", colors: null }]);
  expect(result).toMatchObject({
    status: "question",
    questions: [
      {
        message: "Which commander? These fit goblin.",
        choices: [
          {
            label: fixture.krenko.name,
            text: 'build a deck with lots of goblins and removal around "Krenko, Mob Boss"',
          },
        ],
      },
    ],
  });
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(await read(result.questions[0]!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: fixture.krenko.name }],
      themes: ["goblin"],
      amounts: [{ job: "removal", min: 12 }],
    },
  });
});

it("#2348 rules 5, 6 and 7: praise, paired preferences and beginner buttons lead on after a commander is picked", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const check = async (text: string, depth = 0): Promise<boolean> => {
    const result = await read(text);
    if (result.status === "ready") return true;
    if (result.questions.some(({ message }) => message.startsWith("Which commander"))) return true;
    if (depth > 6) return false;
    const question = result.questions[0];
    if (!question?.choices.length) return false;
    for (const choice of question.choices) if (!(await check(choice.text, depth + 1))) return false;
    return true;
  };
  const nice = await read('build a nice cheap goblin deck around "Krenko, Mob Boss"');
  if (nice.status !== "question") throw new Error(JSON.stringify(nice));
  const budget = nice.questions.find(({ message }) => message === "How much may the deck cost?");
  expect(budget?.choices.map(({ label }) => label)).toEqual(["Up to $50", "Up to $100", "Up to $200"]);
  for (const choice of budget?.choices ?? []) {
    expect(await read(choice.text)).toMatchObject({
      status: "ready",
      request: {
        commanders: [{ name: fixture.krenko.name }],
        themes: ["goblin"],
        maxTotal: Number(choice.label.replace(/[^0-9]/g, "")),
      },
    });
  }
  for (const phrase of ["cheap casual", "casual cheap", "strong but cheap", "cheap but strong", "strong and cheap"]) {
    const text = `build a ${phrase} goblin deck around "Krenko, Mob Boss"`;
    const initial = await read(text);
    if (initial.status !== "question") throw new Error(`${text}: ${JSON.stringify(initial)}`);
    expect(initial.questions.length).toBeGreaterThan(0);
    for (const question of initial.questions) {
      expect(question.choices.length, text).toBeGreaterThan(0);
      for (const choice of question.choices)
        expect(await check(choice.text), `${text} -> ${choice.label}: ${choice.text}`).toBe(true);
    }
  }
  {
    const text = 'build me something strong but cheap around "Krenko, Mob Boss"';
    const initial = await read(text);
    if (initial.status !== "question") throw new Error(JSON.stringify(initial));
    for (const question of initial.questions) {
      for (const choice of question.choices) expect(await check(choice.text), choice.text).toBe(true);
    }
  }
  for (const text of [
    'build me a beginner deck around "Krenko, Mob Boss"',
    'build a dragon deck for a beginner around "Krenko, Mob Boss"',
    'build a beginner-friendly goblin deck around "Krenko, Mob Boss"',
    'build a goblin deck for a new player around "Krenko, Mob Boss"',
    'build me a starter deck around "Krenko, Mob Boss"',
  ]) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    const question = result.questions.find(({ message }) => message === "How strong should the deck be?");
    expect(
      question?.choices.map(({ label }) => label),
      text,
    ).toEqual(["Bracket 1", "Bracket 2"]);
    for (const [index, choice] of (question?.choices ?? []).entries()) {
      expect(choice.text).toContain('around "Krenko, Mob Boss"');
      expect(await read(choice.text), choice.text).toMatchObject({
        status: "ready",
        request: { commanders: [{ name: fixture.krenko.name }], bracket: index + 1 },
      });
    }
  }
});

it("#2348 rules 9, 10 and 15: fast, no-combo and removal-kind buttons lead on, also with a commander picked", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [fixture.krenko.name], fitsTheme: true }),
    });
  for (const [text, expected] of [
    ['build a fast goblin deck around "Krenko, Mob Boss"', { themes: ["goblin"] }],
    ['build a dragon deck that wins fast around "Krenko, Mob Boss"', { themes: ["dragon"] }],
    ['build a dragon deck that wins quickly around "Krenko, Mob Boss"', { themes: ["dragon"] }],
  ] as const) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    const question = result.questions.find(({ message }) => message === "Should the deck use mostly cheap cards?");
    expect(
      question?.choices.map(({ label }) => label),
      text,
    ).toEqual(["Low curve"]);
    expect(await read(question!.choices[0]!.text), question!.choices[0]!.text).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: fixture.krenko.name }], themes: expected.themes, maxAverageManaValue: 2.5 },
    });
  }
  const fastWithoutCommander = await read("build a fast goblin deck");
  if (fastWithoutCommander.status !== "question") throw new Error(JSON.stringify(fastWithoutCommander));
  const fastChoice = fastWithoutCommander.questions.find(
    ({ message }) => message === "Should the deck use mostly cheap cards?",
  )?.choices[0];
  expect(fastChoice?.text).toBe("build a low curve goblin deck");
  expect(await read(fastChoice!.text)).toMatchObject({
    status: "question",
    questions: [{ message: "Which commander? These fit goblin." }],
  });

  const combo = await read("build a Krenko, Mob Boss deck with no-combo");
  if (combo.status !== "question") throw new Error(JSON.stringify(combo));
  const comboQuestion = combo.questions.find(
    ({ message }) => message === "I can only rule out two-card combos. Use that?",
  );
  expect(comboQuestion?.choices.map(({ label }) => label)).toEqual(["Rule out two-card combos"]);
  expect(comboQuestion?.choices[0]?.text).toBe("build a Krenko, Mob Boss deck with no-go: two-card combos");
  expect(await read(comboQuestion!.choices[0]!.text)).toMatchObject({
    status: "ready",
    request: { noGos: ["two-card-combos"] },
  });

  for (const [text, expectedText, amount] of [
    [
      "build a Krenko, Mob Boss deck with lots of creature removal",
      "build a Krenko, Mob Boss deck with lots of removal",
      { job: "removal", min: 12 },
    ],
    [
      "build a Krenko, Mob Boss deck with 10 artifact removal",
      "build a Krenko, Mob Boss deck with 10 removal",
      { job: "removal", min: 10 },
    ],
    [
      "build a Krenko, Mob Boss deck with enchantment removal",
      "build a Krenko, Mob Boss deck with removal",
      { job: "removal", min: 6 },
    ],
  ] as const) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    const question = result.questions.find(
      ({ message }) => message === "I can only plan removal in general. Use that?",
    );
    expect(
      question?.choices.map(({ label }) => label),
      text,
    ).toEqual(["Use removal"]);
    expect(question?.choices[0]?.text, text).toBe(expectedText);
    expect(await read(question!.choices[0]!.text), expectedText).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: fixture.krenko.name }], amounts: [amount] },
    });
  }
  const removalWithCommander = await read('build a deck with creature removal around "Krenko, Mob Boss"');
  if (removalWithCommander.status !== "question") throw new Error(JSON.stringify(removalWithCommander));
  const removalChoice = removalWithCommander.questions.find(
    ({ message }) => message === "I can only plan removal in general. Use that?",
  )?.choices[0];
  expect(removalChoice?.text).toBe('build a deck with removal around "Krenko, Mob Boss"');
  expect(await read(removalChoice!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: fixture.krenko.name }], amounts: [{ job: "removal", min: 6 }] },
  });
});

it("#2348 rule 16: Leave that out fixes the article and takes the empty noun with it", async () => {
  const read = (text: string) => readDeckRequest({ text, openDeck: false, cards, resolveCommander });
  for (const [text, expected] of [
    ["build an ublorf deck", "build a deck"],
    ["build a blorf elf deck", "build an elf deck"],
    ["build a deck with old cards", "build a deck"],
    ["Build a deck around Atraxa, Grand Unifier with old cards", "Build a deck around Atraxa, Grand Unifier"],
  ] as const) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    const leave = result.questions.flatMap(({ choices }) => choices).find(({ label }) => label === "Leave that out");
    expect(leave?.text, text).toBe(expected);
    expect(JSON.stringify(await read(expected)), expected).not.toContain("can't build with");
  }
  const large = await read("build Krenko, Mob Boss with at least 30 creatures");
  expect(JSON.stringify(large)).toContain("at least 30 creatures");
  expect(JSON.stringify(large)).not.toContain("“least 30 creatures”");
});

it("#2348 fixes 3, 4 and 7: buttons fix articles, remove praise with cheap, and keep fun filler", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const nice = await read('build a nice cheap elf deck around "Krenko, Mob Boss"');
  if (nice.status !== "question") throw new Error(JSON.stringify(nice));
  const budget = nice.questions.find(({ message }) => message === "How much may the deck cost?");
  expect(budget?.choices.map(({ label }) => label)).toEqual(["Up to $50", "Up to $100", "Up to $200"]);
  for (const choice of budget?.choices ?? []) {
    expect(choice.text).toMatch(/^build an elf deck around "Krenko, Mob Boss", under \$\d+ total$/);
    expect(choice.text).not.toMatch(/\b(?:nice|cheap)\b/i);
    expect(await read(choice.text)).toMatchObject({
      status: "ready",
      request: {
        commanders: [{ name: fixture.krenko.name }],
        themes: ["elf"],
        maxTotal: Number(choice.label.replace(/[^0-9]/g, "")),
      },
    });
  }
  const niceCommander = await read("build a nice Krenko, Mob Boss deck");
  expect(niceCommander).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: fixture.krenko.name }] },
  });
  const lowCurve = await read('build an aggressive goblin deck around "Krenko, Mob Boss"');
  if (lowCurve.status !== "question") throw new Error(JSON.stringify(lowCurve));
  const lowCurveChoice = lowCurve.questions.find(({ message }) => message === "Should the deck use mostly cheap cards?")
    ?.choices[0];
  expect(lowCurveChoice?.text).toBe('build a low curve goblin deck around "Krenko, Mob Boss"');
  expect(await read(lowCurveChoice!.text)).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: fixture.krenko.name }], themes: ["goblin"], maxAverageManaValue: 2.5 },
  });
  const fun = await read('build something cheap and fun around "Krenko, Mob Boss"');
  if (fun.status !== "question") throw new Error(JSON.stringify(fun));
  const funBudget = fun.questions.find(({ message }) => message === "How much may the deck cost?");
  for (const choice of funBudget?.choices ?? []) {
    expect(await read(choice.text), choice.text).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: fixture.krenko.name }], maxTotal: Number(choice.label.replace(/[^0-9]/g, "")) },
    });
  }
});

it("#2348 fix 5: beginner phrases remove the whole piece and keep a picked commander", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [fixture.greenElf.name], fitsTheme: true }),
    });
  const friendly = await read("build a beginner friendly elf deck");
  if (friendly.status !== "question") throw new Error(JSON.stringify(friendly));
  const friendlyQuestion = friendly.questions.find(({ message }) => message === "How strong should the deck be?");
  expect(friendlyQuestion?.choices.map(({ text }) => text)).toEqual([
    "build an elf deck at bracket 1",
    "build an elf deck at bracket 2",
  ]);
  for (const phrase of [
    "I am a beginner",
    "I'm a beginner",
    "I'm new to Magic",
    "I'm new to commander",
    "I'm new to this",
    "I'm a new player",
  ]) {
    const text = `build an elf deck, ${phrase}`;
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    const question = result.questions.find(({ message }) => message === "How strong should the deck be?");
    expect(
      question?.choices.map(({ label }) => label),
      text,
    ).toEqual(["Bracket 1", "Bracket 2"]);
    for (const choice of question?.choices ?? []) {
      expect(choice.text, text).not.toContain(phrase);
      expect(choice.text).not.toMatch(/\b(?:beginner|new to)\b/i);
      expect(await read(choice.text), choice.text).toMatchObject({ status: "question" });
    }
  }
  const initial = await read("build an elf deck, I'm new to commander");
  if (initial.status !== "question") throw new Error(JSON.stringify(initial));
  const picked = initial.questions.find(({ message }) => message.startsWith("Which commander"));
  expect(picked?.choices[0]?.text).toBe('build an elf deck, I\'m new to commander around "Green Elf Commander"');
  expect(await read(picked!.choices[0]!.text)).toMatchObject({
    status: "question",
    questions: expect.arrayContaining([expect.objectContaining({ message: "How strong should the deck be?" })]),
  });
  const pickedAgain = await read(picked!.choices[0]!.text);
  if (pickedAgain.status !== "question") throw new Error(JSON.stringify(pickedAgain));
  expect(pickedAgain.questions.some(({ message }) => message.startsWith("Which commander"))).toBe(false);
  for (const phrase of ["I'm a beginner", "I'm new to Magic", "I'm new to commander", "I'm a new player"]) {
    const result = await read(phrase);
    if (result.status !== "question") throw new Error(`${phrase}: ${JSON.stringify(result)}`);
    const question = result.questions.find(({ message }) => message === "How strong should the deck be?");
    expect(
      question?.choices.map(({ label }) => label),
      phrase,
    ).toEqual(["Bracket 1", "Bracket 2"]);
    for (const [index, choice] of (question?.choices ?? []).entries()) {
      expect(choice.text, phrase).not.toContain(phrase);
      expect(choice.text, phrase).toBe(`build a deck at bracket ${index + 1}`);
      expect(await read(choice.text), choice.text).toMatchObject({ status: "question" });
    }
  }
});

it("#2348 fix 9: can beat and can handle other decks leave out no button", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  for (const text of [
    "build a deck that can beat fast decks",
    "build a deck that can handle fast decks",
    "build a deck that can beat lots of goblins",
  ]) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    expect(
      result.questions.flatMap(({ choices }) => choices).some(({ label }) => label === "Leave that out"),
      text,
    ).toBe(false);
    expect(
      result.questions.some(({ message }) => message.includes("“can beat") || message.includes("“can handle")),
      text,
    ).toBe(true);
  }
});

it("#2348 fixes 7, 13 and 14: messages name cards, trim commas, and Leave that out drops dangling tails", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  for (const [text, expected] of [
    ["build an elf deck with old cards", "old cards"],
    ["build an elf deck with old border cards", "old border cards"],
  ] as const) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    expect(
      result.questions.some(({ message }) => message.includes(`“${expected}”`)),
      JSON.stringify(result.questions),
    ).toBe(true);
  }
  const comma = await read("build Sol Ring,");
  if (comma.status !== "question") throw new Error(JSON.stringify(comma));
  expect(comma.questions.some(({ message }) => message.includes("“Sol Ring”"))).toBe(true);
  expect(comma.questions.some(({ message }) => message.includes("“Sol Ring,”"))).toBe(false);
  for (const [text, expected] of [
    ["build Krenko, Mob Boss with zorp, it", "build Krenko, Mob Boss"],
    ["build Krenko, Mob Boss. It frobs", "build Krenko, Mob Boss"],
    ["build Krenko, Mob Boss under zorp", "build Krenko, Mob Boss"],
    ["build a deck with the zorp", "build a deck"],
  ] as const) {
    const result = await read(text);
    if (result.status !== "question") throw new Error(`${text}: ${JSON.stringify(result)}`);
    const leave = result.questions.flatMap(({ choices }) => choices).find(({ label }) => label === "Leave that out");
    expect(leave?.text, text).toBe(expected);
    expect(leave?.text ?? "", text).not.toMatch(/\b(?:it|the|under|with the)$/i);
  }
});

it("#2350 D: type amount and filter conflicts offer both sides and every button replays ready", async () => {
  const fixture = everydayFixture();
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [fixture.krenko.name], fitsTheme: true }),
    });
  const cases = [
    {
      text: "build Krenko, Mob Boss with 30 creatures and no creatures",
      labels: ["No creatures", "30 creatures"],
      expected: [{ leaveOutTypes: ["creature"] }, { typeAmounts: [{ type: "creatures", min: 30 }], leaveOutTypes: [] }],
    },
    {
      text: "build Krenko, Mob Boss with lots of creatures, only instants and sorceries",
      labels: ["Only instants and sorceries", "Lots of creatures"],
      expected: [
        { onlyTypes: ["instant", "sorcery"] },
        { typeAmounts: [{ type: "creatures", min: 38 }], onlyTypes: [] },
      ],
    },
    {
      text: "build Krenko, Mob Boss with 10 spells and only creatures",
      labels: ["Only creatures", "10 spells"],
      expected: [{ onlyTypes: ["creature"] }, { typeAmounts: [{ type: "spells", min: 10 }], onlyTypes: [] }],
    },
    {
      text: "build Krenko, Mob Boss with only creatures and at most 0 creatures",
      labels: ["Only creatures", "At most 0 creatures"],
      expected: [{ onlyTypes: ["creature"] }, { typeAmounts: [{ type: "creatures", max: 0 }], onlyTypes: [] }],
    },
  ] as const;
  for (const entry of cases) {
    const result = await read(entry.text);
    expect(result.status, entry.text).toBe("question");
    if (result.status !== "question") throw new Error(entry.text);
    const question = result.questions.find(({ message }) => message.endsWith("Which do you want?"));
    expect(
      question?.choices.map(({ label }) => label),
      entry.text,
    ).toEqual(entry.labels);
    for (const [index, choice] of (question?.choices ?? []).entries()) {
      const replay = await read(choice.text);
      expect(replay.status, choice.text).toBe("ready");
      if (replay.status !== "ready") throw new Error(choice.text);
      expect(replay.request, choice.text).toMatchObject(entry.expected[index]!);
      if (!("typeAmounts" in entry.expected[index]!)) {
        expect(Object.hasOwn(replay.request, "typeAmounts"), choice.text).toBe(false);
      }
    }
  }
  for (const [text, onlyTypes, typeAmounts] of [
    ["build Krenko, Mob Boss with only artifacts and 10 creatures", ["artifact"], [{ type: "creatures", min: 10 }]],
    [
      "build Krenko, Mob Boss with only artifacts and 10 enchantments",
      ["artifact"],
      [{ type: "enchantments", min: 10 }],
    ],
  ] as const) {
    const result = await read(text);
    expect(result.status, text).toBe("ready");
    if (result.status !== "ready") throw new Error(text);
    expect(result.request.onlyTypes).toEqual(onlyTypes);
    expect(result.request.typeAmounts).toEqual(typeAmounts);
  }
});

it("#2350 E: ready requests carry typeAmounts and leave them out when empty", async () => {
  const fixture = everydayFixture();
  const read = (tail: string) =>
    readDeckRequest({
      text: `Build Krenko, Mob Boss ${tail}`,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [fixture.krenko.name], fitsTheme: true }),
    });
  const empty = await read("with 10 removal spells");
  expect(empty.status).toBe("ready");
  if (empty.status !== "ready") throw new Error(JSON.stringify(empty));
  expect(empty.request.amounts).toEqual([{ job: "removal", min: 10 }]);
  expect(Object.hasOwn(empty.request, "typeAmounts")).toBe(false);
  for (const [tail, typeAmounts] of [
    ["with lots of creatures", [{ type: "creatures", min: 38 }]],
    ["with 8-10 artifacts", [{ type: "artifacts", min: 8, max: 10 }]],
    ["with few enchantments", [{ type: "enchantments", max: 3 }]],
    ["with 10 instants", [{ type: "instants", min: 10 }]],
    ["with 10 sorceries", [{ type: "sorceries", min: 10 }]],
    ["with 10 instants and sorceries", [{ type: "spells", min: 10 }]],
    ["with 10 spells", [{ type: "spells", min: 10 }]],
    ["with mostly walkers", [{ type: "planeswalkers", min: 5 }]],
    ["with 10 removal and 10 creatures", [{ type: "creatures", min: 10 }]],
  ] as const) {
    const result = await read(tail);
    expect(result.status, tail).toBe("ready");
    if (result.status !== "ready") throw new Error(`${tail}: ${JSON.stringify(result)}`);
    expect(result.request.typeAmounts, tail).toEqual(typeAmounts);
  }
});

it("#2391 reads counterspells, mana rocks and sac outlets as typeAmounts and keeps Counterspell a card wish", async () => {
  const base = everydayFixture();
  const fixtureCards = [
    ...base.all,
    extraCard("Talrand, Sky Summoner", "U", { type_line: "Legendary Creature — Merfolk Wizard" }),
    extraCard("Edgar Markov", "WBR", { type_line: "Legendary Creature — Vampire Knight" }),
    extraCard("Karlov of the Ghost Council", "WB", { type_line: "Legendary Creature — Spirit Advisor" }),
    extraCard("Meren of Clan Nel Toth", "BG", { type_line: "Legendary Creature — Human Shaman" }),
  ];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixtureCards,
      resolveCommander: resolveFrom(fixtureCards),
      commanderIdeas: async () => ({ names: [], fitsTheme: false }),
    });
  for (const [text, typeAmounts] of [
    ["Build Talrand, Sky Summoner with 15 counterspells", [{ type: "counterspells", min: 15 }]],
    ["Build Talrand, Sky Summoner with counterspells at least 15", [{ type: "counterspells", min: 15 }]],
    ["Build Edgar Markov with 10 mana rocks", [{ type: "mana-rocks", min: 10 }]],
    ["Build Karlov of the Ghost Council with at most 3 mana rocks", [{ type: "mana-rocks", max: 3 }]],
    ["Build Meren of Clan Nel Toth with 5 sac outlets", [{ type: "sac-outlets", min: 5 }]],
    ["Build Meren of Clan Nel Toth with 5 sacrifice outlets", [{ type: "sac-outlets", min: 5 }]],
    ["Build Talrand, Sky Summoner with 25 counterspells", [{ type: "counterspells", min: 25 }]],
    ["Build Edgar Markov with 25 mana rocks", [{ type: "mana-rocks", min: 25 }]],
    ["Build Meren of Clan Nel Toth with 20 sac outlets", [{ type: "sac-outlets", min: 20 }]],
  ] as const) {
    const result = await read(text);
    expect(result.status, text).toBe("ready");
    if (result.status !== "ready") throw new Error(`${text}: ${JSON.stringify(result)}`);
    expect(result.request.typeAmounts, text).toEqual(typeAmounts);
  }
  const cardWish = await read("Build Talrand, Sky Summoner with Counterspell");
  expect(cardWish.status).toBe("ready");
  if (cardWish.status !== "ready") throw new Error(JSON.stringify(cardWish));
  expect(cardWish.request.keep).toEqual(["Counterspell"]);
  expect(Object.hasOwn(cardWish.request, "typeAmounts")).toBe(false);
  const overLimit = await read("Build Talrand, Sky Summoner with 26 counterspells");
  expect(overLimit.status).toBe("question");
  if (overLimit.status !== "question") throw new Error(JSON.stringify(overLimit));
  expect(overLimit.questions[0]?.choices.map(({ label }) => label)).toEqual(["At least 25 counterspells"]);
});

it("#2354 asks whether a small price after a card group is deck total or per card", async () => {
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const fixture = [...cards, krenko];
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture, resolveCommander: resolveFrom(fixture) });
  const cases = [
    ["build Krenko, Mob Boss with 10 removal under $2", { amounts: [{ job: "removal", min: 10 }] }],
    ["build Krenko, Mob Boss with lots of goblins under $2", { themes: ["goblin"] }],
    ["build Krenko, Mob Boss with 30 creatures under $2", { typeAmounts: [{ type: "creatures", min: 30 }] }],
  ] as const;
  for (const [text, wish] of cases) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0]?.message, text).toBe("Is $2 for the whole deck or for each card?");
    expect(
      result.questions[0]?.choices.map(({ label }) => label),
      text,
    ).toEqual(["Whole deck", "Each card"]);
    for (const [index, budget] of [
      { maxTotal: 2, maxPerCard: null },
      { maxTotal: null, maxPerCard: 2 },
    ].entries()) {
      const choice = result.questions[0]?.choices[index];
      expect(choice?.text, text).toBe(`${text} ${index === 0 ? "total" : "per card"}`);
      const replay = await read(choice?.text ?? "");
      expect(replay.status, choice?.text).toBe("ready");
      if (replay.status !== "ready") throw new Error(choice?.text);
      expect(replay.request, choice?.text).toMatchObject({ ...budget, ...wish });
    }
  }
});

it("#2350 E: a type minimum without a theme asks for fitting commander ideas and keeps the sentence", async () => {
  const fixture = everydayFixture();
  const calls: { theme: string | null; colors: string | null }[] = [];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        return { names: [fixture.krenko.name], fitsTheme: options.theme != null };
      },
    });
  for (const [text, theme, typeAmounts] of [
    ["build a deck with lots of artifacts", "artifacts", [{ type: "artifacts", min: 23 }]],
    ["build a deck with lots of enchantments", "enchantments", [{ type: "enchantments", min: 13 }]],
    ["build a deck with lots of planeswalkers", "planeswalkers", [{ type: "planeswalkers", min: 5 }]],
  ] as const) {
    calls.length = 0;
    const result = await read(text);
    expect(calls, text).toEqual([{ theme, colors: null }]);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions[0]?.message, text).toBe(`Which commander? These fit ${theme}.`);
    const choice = result.questions[0]?.choices[0];
    expect(choice?.text, text).toBe(`${text} around "Krenko, Mob Boss"`);
    const replay = await read(choice?.text ?? "");
    expect(replay.status, choice?.text).toBe("ready");
    if (replay.status === "ready") {
      expect(replay.request.commanders).toEqual([{ name: fixture.krenko.name, oracleId: expect.any(String) }]);
      expect(replay.request.typeAmounts, text).toEqual(typeAmounts);
    }
  }
  for (const text of [
    "build a deck with 30 creatures",
    "build a deck with 10 instants",
    "build a deck with 10 sorceries",
    "build a deck with lots of spells",
  ]) {
    calls.length = 0;
    const result = await read(text);
    expect(calls, text).toEqual([]);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions[0]?.message, text).toBe("Which commander should the deck have?");
    expect(result.questions[0]?.choices, text).toEqual([]);
  }
});

function shortWishFixture() {
  const krenko = extraCard("Krenko, Mob Boss", "R");
  const all = [
    ...cards,
    krenko,
    extraCard("Atraxa, Praetors' Voice", "WUBG"),
    extraCard("Voja, Jaws of the Conclave", "RG"),
    extraCard("Nekusar, the Mindrazer", "UBR"),
  ];
  return { all, krenko, resolve: resolveFrom(all) };
}

it("#2368 asks for a commander for lifegain vampires and keeps both themes and the budget in the button", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [fixture.krenko.name], fitsTheme: true }),
    });
  const result = await read("lifegain vampires for $75");
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(result.questions[0]?.message).toBe("Which commander? These fit lifegain.");
  const choice = result.questions[0]?.choices[0];
  expect(choice?.label).toBe(fixture.krenko.name);
  expect(choice?.text).toBe('build a deck, with lifegain and vampires, for $75 around "Krenko, Mob Boss"');
  expect(await read(choice?.text ?? "")).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: fixture.krenko.name }],
      themes: ["lifegain", "vampire"],
      maxTotal: 75,
    },
  });
});

it("#2368 reads themes and colours in short wishes", async () => {
  const fixture = shortWishFixture();
  const calls: { theme: string | null; colors: string | null }[] = [];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async (_cards, options) => {
        calls.push(options);
        return { names: [fixture.krenko.name], fitsTheme: options.theme != null };
      },
    });
  for (const [text, theme, colors] of [
    ["landfall in Gruul", "landfall", "RG"],
    ["Boros equipment, bracket 2", "equipment", "WR"],
    ["UB zombies", "zombie", "UB"],
    ["white blue flyers", "flyers", "WU"],
  ] as const) {
    calls.length = 0;
    const result = await read(text);
    expect(calls, text).toEqual([{ theme, colors }]);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(result.questions[0]?.message, text).toContain("Which commander");
    if (text.includes("bracket 2")) expect(result.questions[0]?.choices[0]?.text, text).toContain("bracket 2");
  }
});

it("#2368 reads ready short wishes with named commanders", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  expect(await read("superfriends with Atraxa, Praetors' Voice")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Atraxa, Praetors' Voice" }], themes: ["planeswalkers"] },
  });
  expect(await read("Voja wolves and elves")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Voja, Jaws of the Conclave" }], themes: ["wolf", "elf"] },
  });
});

it("#2368 keeps the refusal and the theme in a short Krenko wish", async () => {
  const fixture = shortWishFixture();
  const result = await readDeckRequest({
    text: "Krenko, Mob Boss with some goblins and no tutors",
    openDeck: false,
    cards: fixture.all,
    resolveCommander: fixture.resolve,
  });
  expect(result).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: fixture.krenko.name }],
      themes: ["goblin"],
      noGos: ["tutors"],
    },
  });
});

it("#2368 asks about a bare theme after a refusal instead of wanting it", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  for (const [text, asked] of [
    ["build Krenko, Mob Boss, no tutors, storm", "storm"],
    ["Krenko, Mob Boss, no tutors, storm", "storm"],
    ["Krenko, Mob Boss without tutors, tokens", "tokens"],
    ["Krenko, Mob Boss with some goblins and no tutors, storm", "storm"],
  ] as const) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(
      result.questions.some(({ message }) => message.includes(asked)),
      text,
    ).toBe(true);
  }
  for (const text of ["Krenko, Mob Boss, no tutors, with storm", "no tutors, Krenko, Mob Boss storm"]) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: { themes: ["storm"], noGos: ["tutors"] },
    });
  }
});

it("#2368 does not take a describing first word for a commander", async () => {
  const fixture = shortWishFixture();
  const all = [...fixture.all, extraCard("Dark Leo & Shredder", "WB")];
  for (const text of ["Dark goblins for $50", "build a dark goblin deck for $50"]) {
    const result = await readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
    });
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(JSON.stringify(result));
    expect(result.questions[0]?.message, text).toBe("Which commander do you mean?");
  }
});

it("#2379 reads bare themes, mono colours and jobs in short wishes", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [fixture.krenko.name], fitsTheme: true }),
    });
  for (const [text, button, request] of [
    ["goblins under $50", "build a deck, with goblins, under $50", { themes: ["goblin"], maxTotal: 50 }],
    ["I'd like goblins, bracket 3", "build a deck, with goblins, bracket 3", { themes: ["goblin"], bracket: 3 }],
    ["mono red tokens", "build a deck, with tokens, in mono-red", { themes: ["tokens"] }],
    [
      "mono-red ramp with goblins",
      "build a deck, in mono-red, lots of ramp, with goblins",
      { themes: ["goblin"], amounts: [{ job: "ramp", min: 18 }] },
    ],
    [
      "goblins and some removal",
      "build a deck, with goblins, some removal",
      { themes: ["goblin"], amounts: [{ job: "removal", min: 6 }] },
    ],
    [
      "goblins with land ramp",
      "build a deck, with goblins, some ramp",
      { themes: ["goblin"], amounts: [{ job: "ramp", min: 10 }] },
    ],
    ["goblins and land ramp", "build a deck, with goblins, lots of ramp", { themes: ["goblin"] }],
    ["a deck with lots of removal", "build a deck, with lots of removal", { amounts: [{ job: "removal", min: 12 }] }],
  ] as const) {
    const asked = await read(text);
    if (asked.status !== "question") throw new Error(text);
    expect(asked.questions, text).toHaveLength(1);
    expect(asked.questions[0]?.message, text).toMatch(/^Which commander/);
    const choice = asked.questions[0]?.choices[0]?.text ?? `${button} around "Krenko, Mob Boss"`;
    expect(choice, text).toBe(`${button} around "Krenko, Mob Boss"`);
    expect(await read(choice), text).toMatchObject({ status: "ready", request });
  }
});

it("#2379 never turns cheap or refused job cards into lots of them", async () => {
  const fixture = shortWishFixture();
  for (const text of [
    "Krenko, Mob Boss with cheap removal",
    "Krenko, Mob Boss, no tutors, ramp",
    "Krenko, Mob Boss, no ramp",
  ]) {
    const result = await readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
    });
    expect(JSON.stringify(result), text).not.toMatch(/lots of|"min"/);
  }
});

it("#2368 leaves an unknown short wish exactly as it was read before", async () => {
  const fixture = shortWishFixture();
  const result = await readDeckRequest({
    text: "blorf deck",
    openDeck: false,
    cards: fixture.all,
    resolveCommander: fixture.resolve,
  });
  expect(result).toEqual({
    status: "question",
    questions: [
      { message: "I can't build that yet. Try “Build a dragon deck for $50 total”.", choices: [] },
      { message: "I can't build with “blorf”. Say it another way, or leave it out.", choices: [] },
    ],
  });
});

it("#2368 asks about an unknown word only and offers to leave it out", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const result = await read("a blorfs deck with Nekusar");
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(result.questions).toHaveLength(1);
  expect(result.questions[0]?.message).toBe("I can't build with “blorfs”. Say it another way, or leave it out.");
  expect(result.questions[0]?.choices.map(({ label }) => label)).toEqual(["Leave that out"]);
  expect(await read(result.questions[0]?.choices[0]?.text ?? "")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Nekusar, the Mindrazer" }] },
  });
});

it("#2368 never turns refusing or describing sentences into a wish", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  for (const text of [
    "I don't want to play Krenko, Mob Boss",
    "I want to play against Krenko, Mob Boss",
    "a deck that beats vampires",
    "my friend plays vampires",
    "I want to play chess",
    "hello",
    "what is trample",
  ]) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(
      result.questions.some(
        ({ message, choices, commanderPrompt }) =>
          message.startsWith("Which commander") || choices.length > 0 || commanderPrompt !== undefined,
      ),
      text,
    ).toBe(false);
  }
});

it("#2368 keeps a budget and a bracket when one word is left over", async () => {
  const fixture = shortWishFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const result = await read("build Krenko, Mob Boss for $50 bracket 2 gizmo");
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  const question = result.questions.find(({ message }) => message.includes("“gizmo”"));
  expect(question?.choices).toEqual([{ label: "Leave that out", text: "build Krenko, Mob Boss for $50 bracket 2" }]);
  expect(await read(question?.choices[0]?.text ?? "")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: fixture.krenko.name }], maxTotal: 50, bracket: 2 },
  });
});

it("#2368 does not rewrite a sentence that reads completely today", async () => {
  const fixture = shortWishFixture();
  const result = await readDeckRequest({
    text: "Let's build Krenko, Mob Boss with tokens",
    openDeck: false,
    cards: fixture.all,
    resolveCommander: fixture.resolve,
  });
  expect(result).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: fixture.krenko.name }], themes: ["tokens"] },
  });
});

function pairFixture() {
  const all = [
    ...cards,
    extraCard("Thrasios, Triton Hero", "UG", {
      type_line: "Legendary Creature — Merfolk Wizard",
      oracle_text:
        "{4}: Scry 1, then reveal the top card of your library. If it's a land card, put it onto the battlefield tapped. Otherwise, draw a card.\nPartner (You can have two commanders if both have partner.)",
      edhrec_rank: 2599,
    }),
    extraCard("Tymna the Weaver", "WB", {
      type_line: "Legendary Creature — Human Cleric",
      oracle_text:
        "Lifelink\nAt the beginning of each of your postcombat main phases, you may pay X life, where X is the number of opponents that were dealt combat damage this turn. If you do, draw X cards.\nPartner (You can have two commanders if both have partner.)",
      edhrec_rank: 4130,
    }),
    extraCard("Pako, Arcane Retriever", "GR", {
      type_line: "Legendary Creature — Elemental Dog",
      oracle_text:
        "Partner with Haldan, Avid Arcanist\nHaste\nWhenever Pako attacks, exile the top card of each player's library and put a fetch counter on each of them. Put a +1/+1 counter on Pako for each noncreature card exiled this way.",
      edhrec_rank: 19754,
    }),
    extraCard("Haldan, Avid Arcanist", "U", {
      type_line: "Legendary Creature — Human Wizard",
      oracle_text:
        "Partner with Pako, Arcane Retriever (When this creature enters, target player may put Pako into their hand from their library, then shuffle.)\nYou may play lands and cast noncreature spells from among cards you exiled that have fetch counters on them, and you may spend mana as though it were mana of any color to cast those spells.",
      edhrec_rank: 11645,
    }),
    extraCard("Wilson, Refined Grizzly", "G", {
      type_line: "Legendary Creature — Bear Warrior",
      oracle_text:
        "This spell can't be countered.\nReach, vigilance, trample\nWard {2} (Whenever this creature becomes the target of a spell or ability an opponent controls, counter it unless that player pays {2}.)\nChoose a Background (You can have a Background as a second commander.)",
      edhrec_rank: 3996,
    }),
    extraCard("Raised by Giants", "G", {
      type_line: "Legendary Enchantment — Background",
      oracle_text:
        "Commander creatures you own have base power and toughness 10/10 and are Giants in addition to their other types.",
      edhrec_rank: 6331,
    }),
    extraCard("Kinnan, Bonder Prodigy", "GU", {
      type_line: "Legendary Creature — Human Druid",
      oracle_text:
        "Whenever you tap a nonland permanent for mana, add one mana of any type that permanent produced.\n{5}{G}{U}: Look at the top five cards of your library. You may put a non-Human creature card from among them onto the battlefield. Put the rest on the bottom of your library in a random order.",
      edhrec_rank: 1368,
    }),
    extraCard("Krenko, Mob Boss", "R", {
      type_line: "Legendary Creature — Goblin Warrior",
      oracle_text: "{T}: Create X 1/1 red Goblin creature tokens, where X is the number of Goblins you control.",
      edhrec_rank: 1101,
    }),
    extraCard("Skirk Prospector", "R", {
      type_line: "Creature — Goblin",
      oracle_text: "Sacrifice a Goblin: Add {R}.",
      edhrec_rank: 1369,
    }),
    extraCard("Voja, Jaws of the Conclave", "GRW", {
      type_line: "Legendary Creature — Wolf",
      oracle_text:
        "Vigilance, trample, ward {3}\nWhenever Voja attacks, put X +1/+1 counters on each creature you control, where X is the number of Elves you control. Draw a card for each Wolf you control.",
      edhrec_rank: 6526,
    }),
    extraCard("Will Kenrith", "U", {
      type_line: "Legendary Planeswalker — Will",
      oracle_text:
        '+2: Until your next turn, up to two target creatures each have base power and toughness 0/3 and lose all abilities.\n−2: Target player draws two cards. Until your next turn, instant, sorcery, and planeswalker spells that player casts cost {2} less to cast.\n−8: Target player gets an emblem with "Whenever you cast an instant or sorcery spell, copy it. You may choose new targets for the copy."\nPartner with Rowan Kenrith\nWill Kenrith can be your commander.',
      edhrec_rank: 12821,
    }),
    extraCard("Rowan Kenrith", "R", {
      type_line: "Legendary Planeswalker — Rowan",
      oracle_text:
        "+2: During target player's next turn, each creature that player controls attacks if able.\n−2: Rowan Kenrith deals 3 damage to each tapped creature target player controls.\n−8: Target player gets an emblem with \"Whenever you activate an ability that isn't a mana ability, copy it. You may choose new targets for the copy.\"\nPartner with Will Kenrith\nRowan Kenrith can be your commander.",
      edhrec_rank: 13870,
    }),
    extraCard("Will, Scion of Peace", "UW", {
      type_line: "Legendary Creature — Human Wizard",
      oracle_text:
        "Vigilance\n{T}: Spells you cast this turn that are white and/or blue cost {X} less to cast, where X is the amount of life you gained this turn. Activate only as a sorcery.",
      edhrec_rank: 5951,
    }),
    extraCard("Rowan, Scion of War", "BR", {
      type_line: "Legendary Creature — Human Wizard",
      oracle_text:
        "Menace\n{T}: Spells you cast this turn that are black and/or red cost {X} less to cast, where X is the amount of life you lost this turn. Activate only as a sorcery.",
      edhrec_rank: 9086,
    }),
    extraCard("Rograkh, Son of Rohgahh", "R", {
      type_line: "Legendary Creature — Kobold Warrior",
      oracle_text: "First strike, menace, trample\nPartner (You can have two commanders if both have partner.)",
      edhrec_rank: 2395,
    }),
    extraCard("Tevesh Szat, Doom of Fools", "B", {
      type_line: "Legendary Planeswalker — Szat",
      oracle_text:
        "+2: Create two 0/1 black Thrull creature tokens.\n+1: You may sacrifice another creature or planeswalker. If you do, draw two cards, then draw another card if the sacrificed permanent was a commander.\n−10: Gain control of all commanders. Put all commanders from the command zone onto the battlefield under your control.\nTevesh Szat, Doom of Fools can be your commander.\nPartner",
      edhrec_rank: 4009,
    }),
    extraCard("Abdel Adrian, Gorion's Ward", "W", {
      type_line: "Legendary Creature — Human Warrior",
      oracle_text:
        "When Abdel Adrian enters, exile any number of other nonland permanents you control until Abdel Adrian leaves the battlefield. Create a 1/1 white Soldier creature token for each permanent exiled this way.\nChoose a Background (You can have a Background as a second commander.)",
      edhrec_rank: 3108,
    }),
    extraCard("Candlekeep Sage", "U", {
      type_line: "Legendary Enchantment — Background",
      oracle_text:
        'Commander creatures you own have "When this creature enters or leaves the battlefield, draw a card."',
      edhrec_rank: 5659,
    }),
    extraCard("Gisa and Geralf", "BU", {
      type_line: "Legendary Creature — Human Wizard",
      oracle_text:
        "When Gisa and Geralf enters, mill four cards.\nOnce during each of your turns, you may cast a Zombie creature spell from your graveyard.",
      edhrec_rank: 4059,
    }),
    extraCard("Kynaios and Tiro of Meletis", "GRUW", {
      type_line: "Legendary Creature — Human Soldier",
      oracle_text:
        "At the beginning of your end step, draw a card. Each player may put a land card from their hand onto the battlefield, then each opponent who didn't draws a card.",
      edhrec_rank: 6516,
    }),
    extraCard("Halana and Alena, Partners", "GR", {
      type_line: "Legendary Creature — Human Ranger",
      oracle_text:
        "Reach (This creature can block creatures with flying.)\nFirst strike (This creature deals combat damage before creatures without first strike.)\nAt the beginning of combat on your turn, put X +1/+1 counters on another target creature you control, where X is Halana and Alena's power. That creature gains haste until end of turn.",
      edhrec_rank: 2057,
    }),
    extraCard("Halana, Kessig Ranger", "G", {
      type_line: "Legendary Creature — Human Archer Ranger",
      oracle_text:
        "Reach\nWhenever another creature you control enters, you may pay {2}. When you do, that creature deals damage equal to its power to target creature.\nPartner (You can have two commanders if both have partner.)",
      edhrec_rank: 10743,
    }),
    extraCard("Alena, Kessig Trapper", "R", {
      type_line: "Legendary Creature — Human Scout",
      oracle_text:
        "First strike\n{T}: Add an amount of {R} equal to the greatest power among creatures you control that entered this turn.\nPartner (You can have two commanders if both have partner.)",
      edhrec_rank: 7788,
    }),
    extraCard("Edgar Markov", "BRW", {
      type_line: "Legendary Creature — Vampire Knight",
      oracle_text:
        "Eminence — Whenever you cast another Vampire spell, if Edgar is in the command zone or on the battlefield, create a 1/1 black Vampire creature token.\nFirst strike, haste\nWhenever Edgar attacks, put a +1/+1 counter on each Vampire you control.",
      edhrec_rank: 3221,
    }),
    extraCard("Doubling Season", "G", {
      type_line: "Enchantment",
      oracle_text:
        "If an effect would create one or more tokens under your control, it creates twice that many of those tokens instead.\nIf an effect would put one or more counters on a permanent you control, it puts twice that many of those counters on that permanent instead.",
      edhrec_rank: 187,
    }),
    extraCard("Moon Girl and Devil Dinosaur", "GU", {
      type_line: "Legendary Creature — Human Dinosaur Hero",
      oracle_text:
        "Whenever you draw your second card each turn, until end of turn, Moon Girl and Devil Dinosaur's base power and toughness become 6/6 and they gain trample.\nWhenever an artifact you control enters, draw a card. This ability triggers only once each turn.",
      edhrec_rank: 19525,
    }),
    extraCard("Devil Dinosaur", "G", {
      type_line: "Legendary Creature — Dinosaur",
      oracle_text:
        "Trample\nOther Dinosaurs you control get +1/+1 and have hexproof. (They can't be the targets of spells or abilities your opponents control.)",
      edhrec_rank: 10388,
    }),
  ];
  return { all, resolve: resolveFrom(all) };
}

it("#2369 reads one allowed commander pair and keeps the wishes behind it", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const thrasios = ["Thrasios, Triton Hero", "Tymna the Weaver"];
  const pako = ["Pako, Arcane Retriever", "Haldan, Avid Arcanist"];
  for (const [base, names] of [
    ["build Thrasios and Tymna", thrasios],
    ["build Pako and Haldan", pako],
    ['around "Thrasios, Triton Hero" and "Tymna the Weaver"', thrasios],
    ["Thrasios & Tymna", thrasios],
    ["Thrasios + Tymna", thrasios],
    ["Thrasios // Tymna", thrasios],
    ["Thrasios with Tymna", thrasios],
  ] as const) {
    const commanders = names.map((name) => ({ name }));
    expect(await read(base), base).toMatchObject({
      status: "ready",
      request: { deck: "new", commanders, pool: "any" },
    });
    expect(await read(`${base} for $80`), base).toMatchObject({
      status: "ready",
      request: { commanders, maxTotal: 80 },
    });
    expect(await read(`${base}, bracket 3`), base).toMatchObject({
      status: "ready",
      request: { commanders, bracket: 3 },
    });
    expect(await read(`${base} tokens`), base).toMatchObject({
      status: "ready",
      request: { commanders, themes: ["tokens"] },
    });
    expect(await read(`${base} for $80, bracket 3 with tokens`), base).toMatchObject({
      status: "ready",
      request: { commanders, maxTotal: 80, bracket: 3, themes: ["tokens"] },
    });
  }
});

it("#2369 reads a commander and its Background", async () => {
  const fixture = pairFixture();
  const result = await readDeckRequest({
    text: "Wilson and Raised by Giants",
    openDeck: false,
    cards: fixture.all,
    resolveCommander: fixture.resolve,
  });
  expect(result).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Wilson, Refined Grizzly" }, { name: "Raised by Giants" }],
    },
  });
});

it("#2369 asks which of two commanders leads when they may not pair", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const result = await read("Kinnan and Tymna");
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(result.questions).toHaveLength(1);
  const question = result.questions[0]!;
  expect(question.message).toBe(
    "Kinnan, Bonder Prodigy and Tymna the Weaver can't both lead a deck. Which one should be the commander? The other one is left out.",
  );
  expect(question.choices.map(({ label }) => label)).toEqual(["Kinnan, Bonder Prodigy", "Tymna the Weaver"]);
  for (const choice of question.choices) {
    const reread = await read(choice.text);
    expect(reread, choice.text).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: choice.label }] },
    });
    if (reread.status === "ready") expect(reread.request.commanders).toHaveLength(1);
  }
});

it("#2369 asks which two commanders are meant when several pairs may pair", async () => {
  const fixture = pairFixture();
  const all = [
    ...fixture.all,
    extraCard("Thrasios, Second Fixture", "UG", {
      type_line: "Legendary Creature — Merfolk Wizard",
      oracle_text: "Partner (You can have two commanders if both have partner.)",
      edhrec_rank: 10,
    }),
  ];
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: all, resolveCommander: resolveFrom(all) });
  const result = await read("Thrasios and Tymna");
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(JSON.stringify(result));
  expect(result.questions).toHaveLength(1);
  const question = result.questions[0]!;
  expect(question.message).toBe("Which two commanders do you mean?");
  expect(question.choices.map(({ label }) => label)).toEqual([
    "Thrasios, Second Fixture and Tymna the Weaver",
    "Thrasios, Triton Hero and Tymna the Weaver",
  ]);
  for (const choice of question.choices) {
    const reread = await read(choice.text);
    expect(reread.status, choice.text).toBe("ready");
    if (reread.status !== "ready") throw new Error(JSON.stringify(reread));
    expect(reread.request.commanders.map(({ name }) => name)).toEqual(choice.label.split(" and "));
  }
});

it("#2369 keeps main results for non-pair sentences with those words", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  expect(await read("Krenko and goblins")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Krenko, Mob Boss" }], themes: ["goblin"] },
  });
  expect(await read("Voja, wolves and elves")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Voja, Jaws of the Conclave" }], themes: ["wolf", "elf"] },
  });
  expect(await read("Krenko with Skirk Prospector")).toEqual({
    status: "question",
    questions: [
      { message: "I can't build that yet. Try “Build a dragon deck for $50 total”.", choices: [] },
      {
        message: "I can't build with “Krenko with Skirk Prospector”. Say it another way, or leave it out.",
        choices: [],
      },
    ],
  });
  expect(await read("no Thrasios and Tymna")).toEqual({
    status: "question",
    questions: [
      { message: "I can't build that yet. Try “Build a dragon deck for $50 total”.", choices: [] },
      { message: "I can't build with “no Thrasios and Tymna”. Say it another way, or leave it out.", choices: [] },
    ],
  });
});

it("#2369 round 2 reads small letters when the two cards may lead together", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  expect(await read("thrasios and tymna")).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Thrasios, Triton Hero" }, { name: "Tymna the Weaver" }],
    },
  });
});

it("#2369 round 2 reads first names without a comma for allowed pairs", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  for (const [text, names] of [
    ["Will and Rowan", ["Will Kenrith", "Rowan Kenrith"]],
    ["Rograkh and Tevesh", ["Rograkh, Son of Rohgahh", "Tevesh Szat, Doom of Fools"]],
    ["Abdel with Candlekeep Sage", ["Abdel Adrian, Gorion's Ward", "Candlekeep Sage"]],
  ] as const) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: { commanders: names.map((name) => ({ name })) },
    });
  }
});

it("#2369 round 2 prefers given-name pairs when both given-name and loose matches may pair", async () => {
  const fixture = pairFixture();
  const all = [
    ...fixture.all,
    extraCard("Will, Second Partner", "UW", {
      type_line: "Legendary Creature — Human Wizard",
      oracle_text: "Partner (You can have two commanders if both have partner.)",
      edhrec_rank: 10,
    }),
    extraCard("Rowan, Second Partner", "BR", {
      type_line: "Legendary Creature — Human Wizard",
      oracle_text: "Partner (You can have two commanders if both have partner.)",
      edhrec_rank: 11,
    }),
  ];
  const result = await readDeckRequest({
    text: "Will and Rowan",
    openDeck: false,
    cards: all,
    resolveCommander: resolveFrom(all),
  });
  expect(result).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Will, Second Partner" }, { name: "Rowan, Second Partner" }],
    },
  });
});

it("#2369 round 2 reads one card whose name has and", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  expect(await read("Gisa and Geralf zombies for $60")).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Gisa and Geralf" }],
      themes: ["zombie"],
      maxTotal: 60,
    },
  });
  expect(await read("Kynaios and Tiro")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Kynaios and Tiro of Meletis" }] },
  });
  expect(await read("Halana and Alena, Partners")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Halana and Alena, Partners" }] },
  });
  const halana = await read("Halana and Alena");
  expect(halana.status).toBe("question");
  if (halana.status !== "question") throw new Error(JSON.stringify(halana));
  expect(halana.questions).toHaveLength(1);
  const question = halana.questions[0]!;
  expect(question.message).toBe("Which commander do you mean?");
  expect(question.choices.map(({ label }) => label)).toEqual([
    "Halana, Kessig Ranger and Alena, Kessig Trapper",
    "Halana and Alena, Partners",
  ]);
  const [pairChoice, cardChoice] = question.choices;
  expect(await read(pairChoice?.text ?? "")).toMatchObject({
    status: "ready",
    request: {
      commanders: [{ name: "Halana, Kessig Ranger" }, { name: "Alena, Kessig Trapper" }],
    },
  });
  expect(await read(cardChoice?.text ?? "")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Halana and Alena, Partners" }] },
  });
});

it("#2369 round 2 reads opening phrases before a pair and single commanders", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const thrasios = [
    { name: "Thrasios, Triton Hero", oracleId: "test-thrasios-triton-hero" },
    { name: "Tymna the Weaver", oracleId: "test-tymna-the-weaver" },
  ];
  for (const [text, maxTotal] of [
    ["I want Thrasios and Tymna", null],
    ["a Thrasios and Tymna deck", null],
    ["I want a Thrasios and Tymna deck", null],
    ["I want to play Thrasios and Tymna for $100", 100],
  ] as const) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: { commanders: thrasios, maxTotal },
    });
  }
  for (const [text, maxTotal] of [
    ["an Edgar Markov deck", null],
    ["I want an Edgar Markov deck", null],
    ["I want to play Edgar Markov for $100", 100],
  ] as const) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: "Edgar Markov", oracleId: "test-edgar-markov" }], maxTotal },
    });
  }
});

it("#2369 round 2 lets the second reading run after a pair rewrite", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const thrasios = [{ name: "Thrasios, Triton Hero" }, { name: "Tymna the Weaver" }];
  expect(await read("Thrasios and Tymna ramp")).toMatchObject({
    status: "ready",
    request: { commanders: thrasios, amounts: [{ job: "ramp", min: 18 }] },
  });
  expect(await read("edgar markov ramp")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Edgar Markov" }], amounts: [{ job: "ramp", min: 18 }] },
  });
  expect(await read("Thrasios and Tymna tokens for $50, removal")).toMatchObject({
    status: "ready",
    request: {
      commanders: thrasios,
      themes: ["tokens"],
      maxTotal: 50,
      amounts: [{ job: "removal", min: 12 }],
    },
  });
  expect(await read('around "Thrasios, Triton Hero" and "Tymna the Weaver" ramp')).toMatchObject({
    status: "ready",
    request: { commanders: thrasios, amounts: [{ job: "ramp", min: 18 }] },
  });
});

it("#2369 round 2 keeps asking for protected wording with those names", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  expect(await read("Krenko and goblins")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Krenko, Mob Boss" }], themes: ["goblin"] },
  });
  for (const text of [
    "my friend plays thrasios and tymna",
    "something that beats thrasios and tymna",
    "no thrasios and tymna",
    "a deck like Thrasios and Tymna",
    "goblins and dragons",
    "I want elves and dragons",
    "Atraxa and Doubling Season",
    "Rowan and friends",
    "build a blue moon deck",
  ]) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
  }
});

it("#2369 leaves a sentence with a full commander name unchanged", async () => {
  const fixture = pairFixture();
  const result = await readDeckRequest({
    text: "Build a blue Moon Girl and Devil Dinosaur deck",
    openDeck: false,
    cards: fixture.all,
    resolveCommander: fixture.resolve,
  });
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "Moon Girl and Devil Dinosaur is blue and green, not mono-blue. Which do you want?",
        choices: [{ label: "Keep Moon Girl and Devil Dinosaur", text: "Build a Moon Girl and Devil Dinosaur deck" }],
        commanderPrompt: "Build a blue",
      },
    ],
  });
});

it("#2369 a bare article names nobody, and a theme may stand before the pair", async () => {
  const fixture = pairFixture();
  const piper = extraCard("The Prismatic Piper", "", {
    type_line: "Legendary Creature — Shapeshifter",
    oracle_text: "Partner (You can have two commanders if both have partner.)",
  });
  const all = [...fixture.all, piper];
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: all, resolveCommander: fixture.resolve });
  const pair = [{ name: "Tymna the Weaver" }, { name: "Thrasios, Triton Hero" }];
  for (const text of ["build a token deck with Tymna and Thrasios", "I want a token deck with Tymna and Thrasios"]) {
    expect(await read(text), text).toMatchObject({ status: "ready", request: { commanders: pair, themes: ["token"] } });
  }
  expect(await read("build Tymna the Weaver and Thrasios")).toMatchObject({
    status: "ready",
    request: { commanders: pair },
  });
  const result = await read("build Thrasios and the tokens");
  expect(JSON.stringify(result)).not.toContain("Prismatic Piper");
  expect(result).toMatchObject({ request: { commanders: [{ name: "Thrasios, Triton Hero" }] } });
});

it("#2370 A: ready requests pass a creature type amount and its theme to the builder", async () => {
  const { read, build } = amountReader();
  expect(await build("with 30 goblins")).toMatchObject({
    status: "ready",
    request: { themes: ["goblin"], typeAmounts: [{ type: "goblin", min: 30 }] },
  });
  expect(await build("with at least 8 angels and 6 demons")).toMatchObject({
    status: "ready",
    request: {
      themes: ["angel", "demon"],
      typeAmounts: [
        { type: "angel", min: 8 },
        { type: "demon", min: 6 },
      ],
    },
  });
  const high = await build("with at least 60 goblins");
  expect(high.status).toBe("question");
  if (high.status !== "question") throw new Error(JSON.stringify(high));
  expect(high.questions[0]?.message).toContain("Choose a whole number from 0 to 45 for goblins");
  expect(high.questions[0]?.choices.map(({ label }) => label)).toEqual(["At least 45 goblins"]);
  const conflict = await build("with at least 20 goblins and no creatures");
  expect(conflict.status).toBe("question");
  if (conflict.status !== "question") throw new Error(JSON.stringify(conflict));
  expect(conflict.questions[0]?.choices.map(({ label }) => label)).toEqual(["No creatures", "At least 20 goblins"]);
  const unknown = await build("with at least 30 blorfs");
  expect(unknown.status).toBe("question");
  expect(JSON.stringify(unknown)).not.toContain("typeAmounts");
  expect(await read("Build Krenko, Mob Boss with lots of vampires")).toMatchObject({
    status: "ready",
    request: { themes: ["vampire"] },
  });
});

it("#2370 B: strength words set or ask the bracket and other tables do not set it", async () => {
  const fixture = pairFixture();
  const edgar = extraCard("Edgar Markov", "BR", {
    type_line: "Legendary Creature — Vampire Knight",
    oracle_text: "Whenever you attack, create a 1/1 black Vampire creature token.",
    edhrec_rank: 20,
  });
  const prosper = extraCard("Prosper, Tome-Bound", "BR", {
    type_line: "Legendary Creature — Tiefling Warlock",
    oracle_text: "Whenever you play a card from exile, create a Treasure token.",
    edhrec_rank: 10,
  });
  const all = [...fixture.all, edgar, prosper];
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: all, resolveCommander: resolveFrom(all) });
  for (const [text, bracket] of [
    ["Prosper, Tome-Bound upgraded", 3],
    ["an upgraded Edgar Markov deck", 3],
    ["upgraded precon with Edgar Markov", 3],
  ] as const) {
    expect(await read(text), text).toMatchObject({ status: "ready", request: { bracket } });
  }
  for (const [text, labels] of [
    ["Edgar Markov but not too strong", ["Bracket 2", "Bracket 3"]],
    ["Edgar Markov but not too powerful", ["Bracket 2", "Bracket 3"]],
    ["Edgar Markov, not overpowered", ["Bracket 2", "Bracket 3"]],
    ["a strong but fair Krenko, Mob Boss deck", ["Bracket 3", "Bracket 4"]],
    ["a powerful but fair Krenko, Mob Boss deck", ["Bracket 3", "Bracket 4"]],
  ] as const) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    expect(
      result.questions[0]?.choices.map(({ label }) => label),
      text,
    ).toEqual(labels);
    for (const [index, choice] of (result.questions[0]?.choices ?? []).entries()) {
      const reread = await read(choice.text);
      expect(reread, choice.text).toMatchObject({
        status: "ready",
        request: { bracket: Number(labels[index]!.at(-1)) },
      });
    }
  }
  for (const text of ["Edgar Markov for a not too strong table", "my friends play upgraded decks"]) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
    expect(JSON.stringify(result), text).not.toMatch(/Bracket [1-5]/);
  }
});

it("#2370 C: Commander goblins for $50 acts as goblins for $50 and named forms stay", async () => {
  const fixture = pairFixture();
  const all = [
    ...fixture.all,
    extraCard("Goblins", "R", { type_line: "Card", legalities: { commander: "not_legal" } }),
  ];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
      commanderIdeas: async () => ({ names: [], fitsTheme: false }),
    });
  const plain = await read("goblins for $50");
  expect(plain).toEqual({
    status: "question",
    questions: [
      {
        message: "Which commander should the deck have?",
        choices: [],
        commanderPrompt: "build a deck, with goblins, for $50",
      },
    ],
  });
  expect(await read("Commander goblins for $50")).toEqual(plain);
  expect(await read("Build commander: Krenko, Mob Boss")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Krenko, Mob Boss" }] },
  });
  expect(await read("commander: Krenko, Mob Boss")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Krenko, Mob Boss" }] },
  });
});

it("#2390 commander forms share the bare commander path", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: fixture.all,
      resolveCommander: fixture.resolve,
      commanderIdeas: async () => ({ names: [], fitsTheme: false }),
    });
  for (const text of [
    "Commander: Krenko, Mob Boss",
    "commander is Krenko, Mob Boss",
    "my commander is Krenko, Mob Boss",
    "the commander is Krenko, Mob Boss",
  ]) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: { commanders: [{ name: "Krenko, Mob Boss" }] },
    });
  }
  expect(await read("Commander: Krenko, Mob Boss. Budget: $100. Ramp: 10")).toMatchObject({
    status: "ready",
    request: { commanders: [{ name: "Krenko, Mob Boss" }], maxTotal: 100, amounts: [{ job: "ramp", min: 10 }] },
  });
  for (const text of [
    "my commander is Krenko, Mob Boss, what should I add?",
    "Commander: Krenko, Mob Boss, what should I add?",
  ]) {
    const result = await read(text);
    expect(result.status, text).toBe("question");
  }
});

it("#2370 pairs with a creature type amount read ready", async () => {
  const fixture = pairFixture();
  const read = (text: string) =>
    readDeckRequest({ text, openDeck: false, cards: fixture.all, resolveCommander: fixture.resolve });
  const pair = [{ name: "Tymna the Weaver" }, { name: "Thrasios, Triton Hero" }];
  for (const [text, commanders, type, min] of [
    ["an elf deck with at least 25 elves with Tymna and Thrasios", pair, "elf", 25],
    ["Tymna and Thrasios with at least 25 elves", pair, "elf", 25],
    ["Gisa and Geralf with at least 30 zombies", [{ name: "Gisa and Geralf" }], "zombie", 30],
  ] as const) {
    expect(await read(text), text).toMatchObject({
      status: "ready",
      request: { commanders, themes: [type], typeAmounts: [{ type, min }] },
    });
  }
});

it("#2370 the seven sentences outside this ticket name their words and offer Leave that out", async () => {
  const fixture = pairFixture();
  const extras = [
    extraCard("Kaalia of the Vast", "WBR", { type_line: "Legendary Creature — Angel Cleric" }),
    extraCard("Talrand, Sky Summoner", "U", { type_line: "Legendary Creature — Human Wizard" }),
    extraCard("Muldrotha, the Gravetide", "UBG", { type_line: "Legendary Creature — Elemental Avatar" }),
    extraCard("Edgar Markov", "WBR", { type_line: "Legendary Creature — Vampire Knight" }),
    extraCard("White Commander", "W", { type_line: "Legendary Creature — Human" }),
  ];
  const all = [...fixture.all, ...extras];
  const read = (text: string) =>
    readDeckRequest({
      text,
      openDeck: false,
      cards: all,
      resolveCommander: resolveFrom(all),
      commanderIdeas: async () => ({ names: ["White Commander"], fitsTheme: false }),
    });
  for (const [text, words] of [
    ["Kaalia of the Vast with only angels and demons", "only angels and demons"],
    ["Talrand, Sky Summoner with no lands over $5", "no lands over $5"],
    ["no fast mana please, build Kinnan, Bonder Prodigy", "no fast mana"],
    ["Edgar Markov, no lifegain", "no lifegain"],
    ["Krenko, Mob Boss, max 3 mana rocks", "max 3 mana rocks"],
    ["Muldrotha, the Gravetide graveyard", "graveyard"],
    ["a white weenie deck", "weenie"],
  ] as const) {
    const result = await read(text);
    if (text === "Krenko, Mob Boss, max 3 mana rocks") {
      expect(result, text).toMatchObject({
        status: "ready",
        request: { typeAmounts: [{ type: "mana-rocks", max: 3 }] },
      });
      continue;
    }
    expect(result.status, text).toBe("question");
    if (result.status !== "question") throw new Error(text);
    const question = result.questions.find(({ message }) => message.includes(`“${words}”`));
    const choice = question?.choices.find(({ label }) => label === "Leave that out");
    expect(choice, text).toBeDefined();
    const reread = await read(choice?.text ?? "");
    expect(JSON.stringify(reread), choice?.text).not.toContain("can't build with");
    if (reread.status === "question") {
      expect(
        reread.questions.some(
          ({ message }) =>
            message === "Which commander should the deck have?" || message.startsWith("Which commander?"),
        ),
        choice?.text,
      ).toBe(true);
    }
  }
});
