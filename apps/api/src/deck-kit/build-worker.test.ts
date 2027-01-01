import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeckKitBuildResult } from "@mtg-tool/shared";
import { afterEach, expect, it } from "vitest";
import { buildForList } from "./analyze.js";
import { type BuildOpenNote, type BuildOpenOptions, openSentences } from "./build-worker.js";

// #1696: the worker reads the same Forge lists and oracle tags the kit CLI does, from the trusted card directory only.
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const WRECKER = "Forge Listed Wrecker";
const ALTERNATIVE = "Legal Alternative";
const idOf = (name: string) => `bw-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

function card(name: string, extra: Record<string, unknown> = {}) {
  return {
    oracle_id: idOf(name),
    name,
    mana_cost: "{2}",
    cmc: 2,
    type_line: "Artifact",
    oracle_text: "Scry 1.",
    colors: [],
    color_identity: [],
    keywords: [],
    legalities: { commander: "legal" },
    game_changer: false,
    prices: { usd: "1.00" },
    produced_mana: [],
    set: "tst",
    released_at: "2021-01-01",
    faces: null,
    ...extra,
  };
}

const land = (name: string, produced: string, basic: boolean) =>
  card(name, {
    mana_cost: null,
    cmc: 0,
    type_line: basic ? `Basic Land — ${name}` : "Land",
    oracle_text: `{T}: Add {${produced}}.`,
    color_identity: [produced],
    produced_mana: [produced],
  });

/** A Shorikai (W/U) card set: both basics, 60 colorless fillers, the Forge-only wrecker and a legal alternative. */
function shorikaiCards() {
  const fillers = Array.from({ length: 60 }, (_, index) => card(`Filler ${index + 1}`, { edhrec_rank: index + 10 }));
  return [
    card("Shorikai, Genesis Engine", {
      mana_cost: "{3}{W}{U}",
      cmc: 5,
      type_line: "Legendary Artifact — Vehicle",
      oracle_text: "{1}, {T}: Draw two cards, then discard a card.",
      color_identity: ["W", "U"],
      colors: [],
    }),
    land("Plains", "W", true),
    land("Island", "U", true),
    // The text is harmless: only the Forge list (or an oracle tag) says this card is mass land denial.
    card(WRECKER, { edhrec_rank: 1 }),
    card(ALTERNATIVE, { edhrec_rank: 2 }),
    ...fillers,
  ];
}

const owned = new Map<string, number>([
  [idOf("Plains"), 40],
  [idOf("Island"), 40],
  [idOf(WRECKER), 1],
  [idOf(ALTERNATIVE), 1],
  ...Array.from({ length: 60 }, (_, index) => [idOf(`Filler ${index + 1}`), 1] as const),
]);

const forgeLists = (massLandDenial: string[]) => ({
  source: "authored fixture",
  forge_build: "test",
  game_changers: [],
  mass_land_denial: massLandDenial,
  extra_turns: [],
  chained_extra_turns: [],
  combos: [],
});

async function root(files: Record<string, unknown> = {}, cards = shorikaiCards()) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-build-worker-"));
  directories.push(directory);
  await writeFile(join(directory, "cards.json"), JSON.stringify(cards));
  for (const [file, content] of Object.entries(files))
    await writeFile(join(directory, file), typeof content === "string" ? content : JSON.stringify(content));
  return directory;
}

const input = (cardDataDir: string) => ({
  entries: [{ inputName: "Shorikai, Genesis Engine", quantity: 1, section: "commander" as const }],
  profileId: "commander",
  cardDataDir,
});

async function build(
  cardDataDir: string,
  bracket: number | undefined,
  counts: ReadonlyMap<string, number> = owned,
  beforeWorker?: () => void,
  newCardsBudget?: number,
) {
  const result = await buildForList(
    input(cardDataDir),
    bracket,
    new AbortController().signal,
    () => {
      beforeWorker?.();
      return counts;
    },
    newCardsBudget,
  );
  if (!("status" in result) || result.status !== "ok") throw new Error(JSON.stringify(result));
  return (result as Extract<DeckKitBuildResult, { status: "ok" }>).takes[0];
}

const names = (take: Awaited<ReturnType<typeof build>>) => new Set(take?.cards.map(({ name }) => name));

// "array" changes the file after the cards were resolved, which forces the parsed-array hand-off to the worker.
async function buildAs(form: "bytes" | "array", directory: string, bracket: number) {
  const cardFile = join(directory, "cards.json");
  if (form === "bytes") return build(directory, bracket);
  writeFileSync(cardFile, JSON.stringify(shorikaiCards()));
  return build(directory, bracket, owned, () => writeFileSync(cardFile, "[]"));
}

it.each(["bytes", "array"] as const)(
  "excludes a Forge-only mass land denial card at brackets 3 and 4, not 5 (%s input)",
  async (form) => {
    const directory = await root({ "forge-lists.json": forgeLists([WRECKER]) });
    for (const bracket of [3, 4]) {
      const take = await buildAs(form, directory, bracket);
      expect(names(take).has(WRECKER), `bracket ${bracket}`).toBe(false);
      expect(names(take).has(ALTERNATIVE), `bracket ${bracket}`).toBe(true);
    }
    expect(names(await buildAs(form, directory, 5)).has(WRECKER)).toBe(true);
  },
);

it("treats an oracle tag alone as mass land denial during selection", async () => {
  const directory = await root({
    "oracle-tags.json": { source: "authored fixture", tags: { "mass-land-denial": [idOf(WRECKER)] } },
  });
  const three = await build(directory, 3);
  expect(names(three).has(WRECKER)).toBe(false);
  expect(names(three).has(ALTERNATIVE)).toBe(true);
  expect(names(await build(directory, 5)).has(WRECKER)).toBe(true);
});

it("builds without the optional evidence files and never certifies a restricted bracket from them", async () => {
  const take = await build(await root(), 3);
  expect(take?.cards.length).toBeGreaterThan(0);
  expect(take?.bracket.requested).toBe(3);
  // No Forge list or tag could rule the wrecker out, so the take must not claim a confirmed bracket 3.
  expect(take?.bracket.status).toBe("unknown");
  expect(take?.status).toBe("provisional");
});

it("fails explicitly when optional evidence is malformed instead of passing it", async () => {
  await expect(build(await root({ "forge-lists.json": "{ not json" }), 3)).rejects.toThrow();
  await expect(build(await root({ "oracle-tags.json": "{ not json" }), 3)).rejects.toThrow();
});

it("reads evidence only from each request's own card directory", async () => {
  const listed = await root({ "forge-lists.json": forgeLists([WRECKER]) });
  const clear = await root({ "forge-lists.json": forgeLists([]) });
  const [a, b] = await Promise.all([build(listed, 3), build(clear, 3)]);
  expect(names(a).has(WRECKER)).toBe(false);
  expect(names(b).has(WRECKER)).toBe(true);
  expect(names(await build(listed, 3)).has(WRECKER)).toBe(false);
});

it("keeps the owned pool strict with the extra evidence", async () => {
  const directory = await root({ "forge-lists.json": forgeLists([WRECKER]) });
  const scarce = new Map(owned);
  scarce.set(idOf("Plains"), 20);
  scarce.set(idOf("Island"), 20);
  scarce.delete(idOf(ALTERNATIVE));
  const take = await build(directory, 5, scarce);
  expect(names(take).has(WRECKER)).toBe(true);
  for (const entry of take?.cards ?? []) {
    expect(entry.quantity, entry.name).toBeLessThanOrEqual(scarce.get(idOf(entry.name)) ?? 0);
    expect(entry.owned).toBe(entry.quantity);
  }
  expect(names(take).has(ALTERNATIVE)).toBe(false);
});

it("buys missing cards within the new-cards amount and lists the unowned commander", async () => {
  const directory = await root();
  const partialOwned = new Map(owned);
  for (let index = 1; index <= 10; index += 1) partialOwned.delete(idOf(`Filler ${index}`));
  const take = await build(directory, undefined, partialOwned, undefined, 12);
  expect(take?.cards.reduce((total, entry) => total + entry.quantity, 0) + 1).toBe(100);
  expect(take?.newCards).not.toBeNull();
  expect(take?.newCards?.totalUsd).toBeLessThanOrEqual(12);
  const bought = take?.newCards?.cards ?? [];
  const total = bought.reduce((sum, entry) => sum + entry.quantity * (entry.priceUsd ?? Infinity), 0);
  expect(total).toBeLessThanOrEqual(12);
  expect(take?.newCards?.totalUsd).toBe(total);
  expect(bought.find(({ name }) => name === "Shorikai, Genesis Engine")).toEqual({
    name: "Shorikai, Genesis Engine",
    quantity: 1,
    priceUsd: 1,
  });
  const shown = new Set([...(take?.cards.map(({ name }) => name) ?? []), "Shorikai, Genesis Engine"]);
  for (const entry of bought) {
    expect(shown.has(entry.name), entry.name).toBe(true);
    expect(entry.quantity, entry.name).toBeGreaterThan(partialOwned.get(idOf(entry.name)) ?? 0);
  }
});

it("reports plain open notes without internal kit wording", async () => {
  const directory = await root();
  const partialOwned = new Map(owned);
  for (let index = 1; index <= 10; index += 1) partialOwned.delete(idOf(`Filler ${index}`));
  const take = await build(directory, 2, partialOwned, undefined, 12);
  expect(take?.open.length).toBeGreaterThan(0);
  const text = take?.open.join(" ") ?? "";
  for (const word of ["unreviewed", "floor", "certify", "copy/copies"]) expect(text).not.toContain(word);
});

it("keeps the owned-only pool without new-card spending when no amount is set", async () => {
  const directory = await root();
  const partialOwned = new Map(owned);
  for (let index = 1; index <= 10; index += 1) partialOwned.delete(idOf(`Filler ${index}`));
  const take = await build(directory, undefined, partialOwned);
  expect(take?.newCards).toBeNull();
  for (let index = 1; index <= 10; index += 1) expect(names(take).has(`Filler ${index}`)).toBe(false);
  for (const entry of take?.cards ?? []) expect(entry.owned).toBe(entry.quantity);
});

it("reports an unknown price as null and leaves the new-cards total unknown", async () => {
  const cards = shorikaiCards();
  const commander = cards.find(({ name }) => name === "Shorikai, Genesis Engine")!;
  commander.prices = { usd: null } as typeof commander.prices;
  const directory = await root({}, cards);
  const partialOwned = new Map(owned);
  for (let index = 1; index <= 10; index += 1) partialOwned.delete(idOf(`Filler ${index}`));
  const take = await build(directory, undefined, partialOwned, undefined, 100);
  expect(take?.newCards?.totalUsd).toBeNull();
  expect(take?.newCards?.cards.find(({ name }) => name === "Shorikai, Genesis Engine")).toEqual({
    name: "Shorikai, Genesis Engine",
    quantity: 1,
    priceUsd: null,
  });
});

it("returns a plain error and no deck when the amount is too small", async () => {
  const directory = await root();
  const partialOwned = new Map(owned);
  for (let index = 1; index <= 10; index += 1) partialOwned.delete(idOf(`Filler ${index}`));
  const result = await buildForList(input(directory), undefined, new AbortController().signal, () => partialOwned, 1);
  expect(result).toEqual({ error: expect.stringMatching(/too small/i) });
  expect(result).not.toHaveProperty("takes");
});

const openCases: {
  name: string;
  notes: BuildOpenNote[];
  options?: BuildOpenOptions;
  expected: string[];
}[] = [
  {
    name: "count",
    notes: [
      {
        code: "count",
        message: "the list has 95 cards; Commander needs exactly 100 including the commander",
        actual: 95,
        needed: 100,
      },
    ],
    expected: ["The deck has 95 of 100 cards."],
  },
  {
    name: "keep-missing",
    notes: [{ code: "keep-missing", message: "required keep card is missing: Sol Ring" }],
    expected: ["No room for: Sol Ring."],
  },
  {
    name: "per-card-budget",
    notes: [
      {
        code: "per-card-budget",
        message: "Miirym, Sentinel Wyrm: paid 1 copy/copies with price $4.64 under the $2.00 per-card cap",
      },
    ],
    options: {
      maxPerCard: 2,
      paidCards: [
        { name: "Miirym, Sentinel Wyrm", paid_copies: 1, unit_price: 4.64 },
        { name: "Owned At Any Price", paid_copies: 0, unit_price: 99 },
        { name: "At The Cap", paid_copies: 2, unit_price: 2 },
        { name: "No Price", paid_copies: 1, unit_price: null },
      ],
    },
    expected: ["More than $2.00 each: Miirym, Sentinel Wyrm ($4.64)."],
  },
  {
    name: "total-budget",
    notes: [
      { code: "total-budget", message: "known whole-list spend $62.10 exceeds $50.00", actual: 62.1, needed: 50 },
    ],
    expected: ["The cards cost $62.10, more than your $50.00."],
  },
  {
    name: "price-unknown-required",
    notes: [
      {
        code: "price-unknown-required",
        message: "known spend $0.00 of $500.00; required card price unknown: X",
        unknown_cards: ["X"],
      },
    ],
    expected: ["No price known for: X. It isn't counted in the total."],
  },
  {
    name: "price-unknown",
    notes: [{ code: "price-unknown", message: "paid copies have unknown prices; acquisition spend is unknown" }],
    options: { maxTotal: 50 },
    expected: ["Some cards have no known price, so the total isn't certain."],
  },
  {
    name: "pool",
    notes: [{ code: "pool", message: "the pool cannot fill every slot." }],
    expected: ["Your cards don't have enough fitting cards for the whole deck."],
  },
  {
    name: "pool-candidates",
    notes: [
      {
        code: "pool-candidates",
        message:
          "the pool after reservations and fixed cards supplies at most 80 eligible nonland copy/copies for 90 slots",
        actual: 80,
        needed: 90,
      },
    ],
    expected: ["Your cards don't have enough fitting cards for the whole deck."],
  },
  {
    name: "pool-basics",
    notes: [{ code: "pool-basics", message: "Forest: 3 more owned copies needed" }],
    expected: ["You need more basic lands: Forest: 3."],
  },
  {
    name: "commander-color-sources",
    notes: [{ code: "commander-color-sources", message: "commander colour U (blue) has no land source", color: "U" }],
    expected: ["No land makes blue mana."],
  },
  {
    name: "bracket",
    notes: [{ code: "bracket", message: "requested bracket 2 is broken: flagged rule" }],
    options: { bracket: 2 },
    expected: ["The deck isn't bracket 2."],
  },
  {
    name: "bracket-unknown",
    notes: [{ code: "bracket-unknown", message: "requested bracket 2 is unknown: missing exact evidence" }],
    options: { bracket: 2 },
    expected: ["Check the bracket before you play: it isn't confirmed as bracket 2."],
  },
  {
    name: "no-go",
    notes: [{ code: "no-go", message: "requested no-go is broken: two-card combos" }],
    options: { noGos: ["two-card-combos"] },
    expected: ["Couldn't keep out everything you didn't want: two-card combos."],
  },
  {
    name: "no-go-unknown",
    notes: [{ code: "no-go-unknown", message: "requested no-go is unknown: missing exact evidence" }],
    options: { noGos: ["two-card-combos"] },
    expected: ["Check for what you didn't want: two-card combos."],
  },
  {
    name: "legality",
    notes: [{ code: "legality", message: "shared validation failed: Singleton" }],
    expected: ["The deck breaks a format rule. Press Validate to see which."],
  },
  {
    name: "theme-few-cards zero",
    notes: [
      {
        code: "theme-few-cards",
        message: "no Badger cards fit this deck, so it is filled with other good cards",
        actual: 0,
        type: "Badger",
      },
    ],
    expected: ["0 eligible cards have the Badger type printed."],
  },
  {
    name: "theme-few-cards one",
    notes: [
      {
        code: "theme-few-cards",
        message: "only 1 Badger card fits this deck, so most of it is other good cards",
        actual: 1,
        type: "Badger",
      },
    ],
    expected: ["Only 1 eligible card has the Badger type printed."],
  },
  {
    name: "theme-few-cards plural",
    notes: [
      {
        code: "theme-few-cards",
        message: "only 4 Elf cards fit this deck, so the rest is other good cards",
        actual: 4,
        type: "Elf",
      },
    ],
    expected: ["Only 4 eligible cards have the Elf type printed."],
  },
  {
    name: "theme-few-cards missing count",
    notes: [{ code: "theme-few-cards", message: "raw", type: "Badger" }],
    expected: [],
  },
  {
    name: "theme-few-cards missing type",
    notes: [{ code: "theme-few-cards", message: "raw", actual: 1 }],
    expected: [],
  },
  {
    name: "theme-few-cards malformed",
    notes: [
      { code: "theme-few-cards", message: "raw", actual: -1, type: "Badger" },
      { code: "theme-few-cards", message: "raw", actual: 1.5, type: "Badger" },
      { code: "theme-few-cards", message: "raw", actual: Number.NaN, type: "Badger" },
      { code: "theme-few-cards", message: "raw", actual: 2, type: "badger" },
      { code: "theme-few-cards", message: "raw", actual: 2, type: "theme-few-cards" },
      { code: "theme-few-cards", message: "raw", actual: 2, type: " Badger" },
      { code: "theme-few-cards", message: "raw", actual: 2, type: "Made-up theme" },
      { code: "theme-few-cards", message: "raw", actual: 2, type: "Badger, Elf" },
      { code: "theme-few-cards", message: "raw", actual: "2", type: "Badger" } as unknown as BuildOpenNote,
    ],
    expected: [],
  },
  {
    name: "theme-no-matches resolved type",
    notes: [
      {
        code: "theme-no-matches",
        message: "requested theme Badger has no matching cards in this take",
        type: "Badger",
      },
    ],
    expected: ["No cards matching Badger were added to this deck."],
  },
  {
    name: "theme-no-rules",
    notes: [
      { code: "theme-no-rules", message: "raw", theme: "stax" },
      { code: "theme-no-rules", message: "raw", theme: "stax" },
      { code: "theme-no-rules", message: "raw", theme: " " },
      { code: "theme-no-rules", message: "raw" },
      { code: "theme-no-rules", message: "raw", theme: "x".repeat(61) },
    ],
    expected: ['There are no rules for the theme "stax" yet, so the build only looked for cards that use that word.'],
  },
  {
    name: "theme-no-matches malformed",
    notes: [
      { code: "theme-no-matches", message: "requested theme counterspells has no matching cards in this take" },
      { code: "theme-no-matches", message: "raw", type: "counterspells" },
      { code: "theme-no-matches", message: "raw", type: "theme-no-matches" },
      { code: "theme-no-matches", message: "raw", type: "" },
    ],
    expected: [],
  },
  ...["theme-evidence-missing", "role-floors-unreviewed", "review-incomplete", "floor", "combo-unknown"].map(
    (code) => ({
      name: code,
      notes: [{ code, message: `${code} raw message` }],
      options: { bracket: 2, noGos: ["two-card-combos"], maxPerCard: 2, maxTotal: 50, paidCards: [] },
      expected: [],
    }),
  ),
];

it.each(openCases)("turns $name notes into the expected plain sentences", (testCase) => {
  expect(openSentences(testCase.notes, testCase.options)).toEqual(testCase.expected);
});

it("deduplicates theme warnings and lets a type count replace no-matches on the same theme", () => {
  expect(
    openSentences([
      { code: "theme-few-cards", actual: 1, type: "Badger" },
      { code: "theme-few-cards", actual: 1, type: "badger" },
      { code: "theme-few-cards", actual: 2, type: "Badger" },
      { code: "theme-no-matches", type: "Badger" },
      { code: "theme-no-matches", type: "Elf" },
      { code: "theme-no-matches", type: "elf" },
    ]),
  ).toEqual(["Only 1 eligible card has the Badger type printed.", "No cards matching Elf were added to this deck."]);
});

it("ignores unknown warning codes", () => {
  expect(openSentences([{ code: "theme-unknown", message: "raw", actual: 1, type: "Badger" }])).toEqual([]);
});

function badgerBuildCards(printed = 1) {
  const commander = card("Type leader", {
    mana_cost: "{1}{G}",
    cmc: 2,
    type_line: "Legendary Creature — Human",
    oracle_text: "Badgers you control get +1/+1.",
    colors: ["G"],
    color_identity: ["G"],
    edhrec_rank: 90000,
  });
  const badgers = Array.from({ length: printed }, (_, index) =>
    card(`Printed badger ${index + 1}`, {
      mana_cost: "{1}{G}",
      cmc: 2,
      type_line: "Creature — Badger",
      oracle_text: "",
      colors: ["G"],
      color_identity: ["G"],
      edhrec_rank: 80000,
    }),
  );
  const fillers = Array.from({ length: 110 }, (_, index) =>
    card(`Good card ${index + 1}`, {
      mana_cost: "{1}{G}",
      cmc: 2,
      type_line: "Creature — Human",
      oracle_text: "",
      colors: ["G"],
      color_identity: ["G"],
      edhrec_rank: index + 1,
    }),
  );
  const offColour = card("Off-colour badger", {
    mana_cost: "{1}{R}",
    cmc: 2,
    type_line: "Creature — Badger",
    oracle_text: "",
    colors: ["R"],
    color_identity: ["R"],
    edhrec_rank: 80000,
  });
  return [commander, ...badgers, offColour, ...fillers, land("Forest", "G", true)];
}

const badgerInput = (cardDataDir: string) => ({
  entries: [{ inputName: "Type leader", quantity: 1, section: "commander" as const }],
  profileId: "commander",
  cardDataDir,
});

it("maps a real theme-few-cards warning into plain open text", async () => {
  const directory = await root({}, badgerBuildCards(1));
  const result = await buildForList(
    badgerInput(directory),
    undefined,
    new AbortController().signal,
    undefined,
    undefined,
    { themes: ["badger"] },
  );
  if (!("status" in result) || result.status !== "ok") throw new Error(JSON.stringify(result));
  const take = (result as Extract<DeckKitBuildResult, { status: "ok" }>).takes[0];
  expect(take?.status).toBe("provisional");
  expect(take?.open).toContain("Only 1 eligible card has the Badger type printed.");
  expect(take?.open.join(" ")).not.toContain("only 1 Badger card fits");
  expect(take?.open.join(" ")).not.toContain("theme-few-cards");
});

it("maps a real zero theme-few-cards warning into plain open text", async () => {
  const directory = await root({}, badgerBuildCards(0));
  const result = await buildForList(
    badgerInput(directory),
    undefined,
    new AbortController().signal,
    undefined,
    undefined,
    { themes: ["Badger"] },
  );
  if (!("status" in result) || result.status !== "ok") throw new Error(JSON.stringify(result));
  const take = (result as Extract<DeckKitBuildResult, { status: "ok" }>).takes[0];
  expect(take?.open).toContain("0 eligible cards have the Badger type printed.");
  expect(take?.open.join(" ")).not.toContain("no Badger cards fit");
  expect(take?.open.join(" ")).not.toContain("theme-few-cards");
});

it("lists all missing keeps in one sentence", () => {
  expect(
    openSentences([
      { code: "keep-missing", message: "required keep card is missing: Sol Ring" },
      { code: "keep-missing", message: "required keep card is missing: Opt" },
    ]),
  ).toEqual(["No room for: Sol Ring, Opt."]);
});

it("says they aren't counted when several required prices are unknown", () => {
  expect(openSentences([{ code: "price-unknown-required", message: "raw", unknown_cards: ["X", "Y"] }])).toEqual([
    "No price known for: X, Y. They aren't counted in the total.",
  ]);
});

it("names every commander colour without a land source in one sentence", () => {
  expect(
    openSentences([
      { code: "commander-color-sources", message: "raw", color: "U" },
      { code: "commander-color-sources", message: "raw", color: "R" },
    ]),
  ).toEqual(["No land makes blue or red mana."]);
});

it("mentions unknown prices only when a money limit is set", () => {
  const note = { code: "price-unknown", message: "raw" };
  expect(openSentences([note])).toEqual([]);
  expect(openSentences([note], { maxPerCard: 2 })).toEqual([
    "Some cards have no known price, so the total isn't certain.",
  ]);
});

it("keeps the fixed order and shows a sentence only once", () => {
  expect(
    openSentences(
      [
        { code: "legality", message: "raw" },
        { code: "count", message: "raw", actual: 95, needed: 100 },
        { code: "pool", message: "raw" },
        { code: "count", message: "raw", actual: 95, needed: 100 },
        { code: "pool-candidates", message: "raw" },
        { code: "no-go", message: "raw" },
        { code: "pool-basics", message: "Forest: 3 more owned copies needed" },
        { code: "keep-missing", message: "required keep card is missing: Sol Ring" },
        { code: "keep-missing", message: "required keep card is missing: Sol Ring" },
      ],
      { noGos: ["two-card-combos"] },
    ),
  ).toEqual([
    "The deck has 95 of 100 cards.",
    "No room for: Sol Ring.",
    "Your cards don't have enough fitting cards for the whole deck.",
    "You need more basic lands: Forest: 3.",
    "Couldn't keep out everything you didn't want: two-card combos.",
    "The deck breaks a format rule. Press Validate to see which.",
  ]);
});

it("omits sentences whose needed values are missing", () => {
  expect(
    openSentences(
      [
        { code: "count", message: "raw" },
        { code: "total-budget", message: "raw", actual: 10 },
        { code: "price-unknown-required", message: "raw" },
        { code: "keep-missing" },
        { code: "pool-basics" },
        { code: "commander-color-sources", message: "raw" },
        { code: "bracket", message: "raw" },
        { code: "bracket-unknown", message: "raw" },
        { code: "no-go", message: "raw" },
        { code: "no-go-unknown", message: "raw" },
      ],
      { bracket: null },
    ),
  ).toEqual([]);
});
