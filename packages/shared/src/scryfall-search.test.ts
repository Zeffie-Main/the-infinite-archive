import { describe, expect, it } from "vitest";
import { catalogExplorerFiltersSchema, collectionExplorerFiltersSchema } from "./explorer-filters.js";
import { describeSearchFilter, parseScryfallSearch, planSearch, removeSearchSpan } from "./scryfall-search.js";

const plan = planSearch;

describe("plain name search keeps working", () => {
  it("passes a bare name through untouched", () => {
    const result = plan("lightning bolt");
    expect(result.nameQuery).toBe("lightning bolt");
    expect(result.filters).toEqual([]);
    expect(result.chips).toEqual([]);
    expect(result.structured).toBe(false);
  });

  it("treats a quoted phrase as name text", () => {
    expect(plan('"jace, the mind sculptor"').nameQuery).toBe("jace, the mind sculptor");
  });

  it("keeps a split card's face-joined name as one plain name", () => {
    const result = plan("Fire // Ice");
    expect(result.nameQuery).toBe("Fire // Ice");
    expect(result.chips).toEqual([]);
    expect(result.structured).toBe(false);
  });

  it("keeps names with apostrophes, hyphens and a trailing colon as name text", () => {
    expect(plan("Urza's Saga").nameQuery).toBe("Urza's Saga");
    expect(plan("Lim-Dûl's Vault").nameQuery).toBe("Lim-Dûl's Vault");
    expect(plan("Circle of Protection: Red").nameQuery).toBe("Circle of Protection: Red");
    expect(plan("Circle of Protection: Red").chips).toEqual([]);
  });

  it("keeps and/or inside names as name words", () => {
    expect(plan("Sword of Fire and Ice").nameQuery).toBe("Sword of Fire and Ice");
    expect(plan("Fire or Ice").nameQuery).toBe("Fire or Ice");
    expect(plan("Fire or Ice").chips).toEqual([]);
  });

  it("rejects keywords with an empty value rather than sending an invalid filter", () => {
    for (const text of ['o:""', 't:" "']) expect(plan(text).chips[0]?.status, text).toBe("unsupported");
  });

  it("returns an empty plan for empty or blank input", () => {
    for (const text of ["", "   "]) {
      expect(plan(text)).toEqual({ nameQuery: "", filters: [], chips: [], structured: false });
    }
  });
});

describe("supported keywords", () => {
  it("maps t: and o: to contains filters, with quotes", () => {
    const result = plan('t:legendary o:"draw a card"');
    expect(result.filters).toEqual([
      { kind: "type-line", value: "legendary" },
      { kind: "oracle-text", value: "draw a card" },
    ]);
    expect(result.chips.map((chip) => chip.status)).toEqual(["applied", "applied"]);
    expect(result.chips[1]?.source).toBe('o:"draw a card"');
  });

  it("accepts keyword aliases case-insensitively", () => {
    expect(plan("TYPE:Elf").filters).toEqual([{ kind: "type-line", value: "Elf" }]);
    expect(plan("oracle:flying").filters).toEqual([{ kind: "oracle-text", value: "flying" }]);
  });

  it("maps mana value comparisons for mv, cmc and manavalue", () => {
    expect(plan("mv>=3").filters).toEqual([{ kind: "mana-value", operator: "gte", value: 3 }]);
    expect(plan("cmc<2").filters).toEqual([{ kind: "mana-value", operator: "lt", value: 2 }]);
    expect(plan("manavalue:0").filters).toEqual([{ kind: "mana-value", operator: "eq", value: 0 }]);
    expect(plan("mv!=4").filters).toEqual([{ kind: "mana-value", operator: "ne", value: 4 }]);
    expect(plan("mv<=1.5").filters).toEqual([{ kind: "mana-value", operator: "lte", value: 1.5 }]);
  });

  it("rejects a non-numeric mana value", () => {
    const result = plan("mv:even");
    expect(result.filters).toEqual([]);
    expect(result.chips[0]?.status).toBe("unsupported");
  });

  it("maps color identity operators, names and guilds", () => {
    expect(plan("id:wub").filters).toEqual([{ kind: "color-identity", mode: "at-most", colors: ["W", "U", "B"] }]);
    expect(plan("id<=esper").filters).toEqual([{ kind: "color-identity", mode: "at-most", colors: ["W", "U", "B"] }]);
    expect(plan("ci>=rg").filters).toEqual([{ kind: "color-identity", mode: "including", colors: ["R", "G"] }]);
    expect(plan("identity=green").filters).toEqual([{ kind: "color-identity", mode: "exact", colors: ["G"] }]);
    expect(plan("id:c").filters).toEqual([{ kind: "color-identity", mode: "at-most", colors: [] }]);
    expect(plan("id=colorless").filters).toEqual([{ kind: "color-identity", mode: "exact", colors: [] }]);
  });

  it("de-duplicates repeated identity letters", () => {
    expect(plan("id>=ww").filters).toEqual([{ kind: "color-identity", mode: "including", colors: ["W"] }]);
  });

  it("marks strict identity comparisons and unknown colors unsupported", () => {
    expect(plan("id<wub").chips[0]?.status).toBe("unsupported");
    expect(plan("id:xyz").chips[0]?.status).toBe("unsupported");
    expect(plan("id:wc").chips[0]?.status).toBe("unsupported");
  });

  it("maps rarity words and one-letter forms", () => {
    expect(plan("r:mythic").filters).toEqual([{ kind: "rarity", value: "mythic" }]);
    expect(plan("rarity:u").filters).toEqual([{ kind: "rarity", value: "uncommon" }]);
    expect(plan("r!=common").filters).toEqual([{ kind: "rarity", value: "common", negated: true }]);
  });

  it("does not guess at rarity comparisons or unknown rarities", () => {
    expect(plan("r>=rare").chips[0]).toMatchObject({ status: "unsupported" });
    expect(plan("r:legendary").chips[0]).toMatchObject({ status: "unsupported" });
  });

  it("maps set codes and aliases", () => {
    expect(plan("s:FDN").filters).toEqual([{ kind: "set", value: "FDN" }]);
    expect(plan("e:m21").filters).toEqual([{ kind: "set", value: "m21" }]);
    expect(plan("set:not-a-code").chips[0]?.status).toBe("unsupported");
  });

  it("maps is: finishes and lang:", () => {
    expect(plan("is:foil").filters).toEqual([{ kind: "finish", value: "foil" }]);
    expect(plan("is:etched").filters).toEqual([{ kind: "finish", value: "etched" }]);
    expect(plan("lang:japanese").filters).toEqual([{ kind: "language", value: "ja" }]);
    expect(plan("l:es").filters).toEqual([{ kind: "language", value: "es" }]);
  });

  it("combines name text with filters in any order", () => {
    const result = plan("t:creature goblin mv<=2 guide");
    expect(result.nameQuery).toBe("goblin guide");
    expect(result.filters).toHaveLength(2);
    expect(result.structured).toBe(true);
  });

  it("supports name: as name text", () => {
    expect(plan('name:"lightning bolt"').nameQuery).toBe("lightning bolt");
  });
});

describe("card color (c:)", () => {
  it("reads c: with : and >= as including, = as exact, <= as within", () => {
    expect(plan("c:rg").filters).toEqual([{ kind: "card-color", mode: "including", colors: ["R", "G"] }]);
    expect(plan("c>=r").filters).toEqual([{ kind: "card-color", mode: "including", colors: ["R"] }]);
    expect(plan("color=jund").filters).toEqual([{ kind: "card-color", mode: "exact", colors: ["B", "R", "G"] }]);
    expect(plan("c<=w").filters).toEqual([{ kind: "card-color", mode: "at-most", colors: ["W"] }]);
    expect(plan("c:c").filters).toEqual([{ kind: "card-color", mode: "exact", colors: [] }]);
  });

  it("negates, flips != and refuses strict comparisons and multicolor shorthand", () => {
    expect(plan("-c:r").filters).toEqual([{ kind: "card-color", mode: "including", colors: ["R"], negated: true }]);
    expect(plan("c!=r").filters).toEqual([{ kind: "card-color", mode: "exact", colors: ["R"], negated: true }]);
    expect(plan("c<rg").chips[0]?.status).toBe("unsupported");
    expect(plan("c:m").chips[0]?.status).toBe("unsupported");
  });

  it("says in its label that only single-faced cards are matched", () => {
    expect(plan("c:r").chips[0]?.label).toMatch(/single-faced/);
  });
});

describe("negation", () => {
  it("negates supported keywords", () => {
    expect(plan("-t:land").filters).toEqual([{ kind: "type-line", value: "land", negated: true }]);
    expect(plan("-mv>3").filters).toEqual([{ kind: "mana-value", operator: "gt", value: 3, negated: true }]);
    expect(plan("-is:foil").filters).toEqual([{ kind: "finish", value: "foil", negated: true }]);
    expect(plan("-id:w").filters).toEqual([{ kind: "color-identity", mode: "at-most", colors: ["W"], negated: true }]);
  });

  it("cancels a != against a leading -", () => {
    expect(plan("-r!=rare").filters).toEqual([{ kind: "rarity", value: "rare" }]);
  });

  it("rejects negated names, groups and double negation rather than ignoring them", () => {
    for (const text of ["-bolt", "-(t:land mv=1)", "--t:land"]) {
      const result = plan(text);
      expect(result.filters, text).toEqual([]);
      expect(result.nameQuery, text).toBe("");
      expect(result.chips[0]?.status, text).toBe("unsupported");
    }
  });

  it("treats a lone dash as name text", () => {
    expect(plan("- ").nameQuery).toBe("-");
  });
});

describe("OR and groups", () => {
  it("applies OR as one any-of filter with one chip", () => {
    const result = plan("t:elf OR t:goblin");
    expect(result.filters).toEqual([
      {
        kind: "any-of",
        branches: [[{ kind: "type-line", value: "elf" }], [{ kind: "type-line", value: "goblin" }]],
      },
    ]);
    expect(result.chips).toHaveLength(1);
    expect(result.chips[0]).toMatchObject({
      status: "applied",
      source: "t:elf OR t:goblin",
      label: "type contains elf OR type contains goblin",
    });
  });

  it("keeps AND groups, negation and multiple ORs inside branches", () => {
    const result = plan("(r:rare -t:land) OR (r:mythic mv<=2) OR is:foil");
    expect(result.filters).toEqual([
      {
        kind: "any-of",
        branches: [
          [
            { kind: "rarity", value: "rare" },
            { kind: "type-line", value: "land", negated: true },
          ],
          [
            { kind: "rarity", value: "mythic" },
            { kind: "mana-value", operator: "lte", value: 2 },
          ],
          [{ kind: "finish", value: "foil" }],
        ],
      },
    ]);
    expect(result.chips).toHaveLength(1);
  });

  it("flattens nested ORs", () => {
    const result = plan("r:rare OR (r:mythic OR r:common)");
    expect(result.filters[0]).toMatchObject({ kind: "any-of" });
    expect((result.filters[0] as { branches: unknown[] }).branches).toHaveLength(3);
  });

  it("refuses the whole OR, with the inner reason, when any side cannot be applied", () => {
    for (const [text, reason] of [
      ["t:elf OR usd<1", /usd/],
      ["t:elf OR goblin", /names/],
      ["t:elf OR (t:goblin (r:rare OR r:common))", /plain terms/],
      ["t:elf OR o:/x/", /regular/],
    ] as const) {
      const result = plan(text);
      expect(result.filters, text).toEqual([]);
      expect(result.chips, text).toHaveLength(1);
      expect(result.chips[0]?.status, text).toBe("unsupported");
      expect(result.chips[0]?.reason, text).toMatch(reason);
    }
  });

  it("does not negate an OR group", () => {
    expect(plan("-(t:elf OR t:goblin)").chips[0]).toMatchObject({ status: "unsupported" });
  });

  it("limits OR groups to 6 branches", () => {
    const text = Array.from({ length: 7 }, (_, index) => `mv=${index}`).join(" OR ");
    expect(plan(text).chips[0]).toMatchObject({ status: "unsupported" });
  });

  it("gives AND higher precedence than OR", () => {
    const tree = parseScryfallSearch("a b OR c");
    expect(tree).toHaveLength(1);
    expect(tree[0]?.type).toBe("or");
    expect(tree[0]?.type === "or" && tree[0].nodes.map((node) => node.type)).toEqual(["and", "term"]);
  });

  it("accepts lowercase or between keyword terms and ignores an explicit AND", () => {
    expect(plan("t:elf or t:goblin").filters[0]).toMatchObject({ kind: "any-of" });
    expect(plan("t:elf AND mv<3").filters).toHaveLength(2);
  });

  it("flattens a plain AND group and applies its terms", () => {
    const result = plan("(t:elf mv<3) r:rare");
    expect(result.filters.map((filter) => filter.kind)).toEqual(["type-line", "mana-value", "rarity"]);
  });

  it("keeps filters outside an OR group applied", () => {
    const result = plan("r:rare (t:elf OR t:goblin)");
    expect(result.filters.map((filter) => filter.kind)).toEqual(["rarity", "any-of"]);
    expect(result.chips.map((chip) => chip.status)).toEqual(["applied", "applied"]);
  });
});

describe("unsupported syntax is explicit, never silent", () => {
  it.each([
    ["c:m", /color/],
    ["usd>5", /price/],
    ["pow>3", /power/],
    ["f:commander", /format/],
    ["a:rebecca", /artist/],
    ["m:{G}{G}", /mana cost/],
    ["otag:removal", /Tagger/],
  ])("%s yields a chip with a reason and no filter", (text, reason) => {
    const result = plan(text);
    expect(result.filters).toEqual([]);
    expect(result.nameQuery).toBe("");
    expect(result.chips).toHaveLength(1);
    expect(result.chips[0]?.status).toBe("unsupported");
    expect(result.chips[0]?.reason).toMatch(reason);
  });

  it("flags an unrecognized keyword instead of searching it as a name", () => {
    const result = plan("banana:split");
    expect(result.nameQuery).toBe("");
    expect(result.chips[0]).toMatchObject({ status: "unsupported", source: "banana:split" });
  });

  it("flags regular expressions and exact-name syntax", () => {
    expect(plan("o:/draw (a|two) cards?/").chips[0]).toMatchObject({ status: "unsupported" });
    expect(plan('!"Lightning Bolt"').chips[0]).toMatchObject({ status: "unsupported" });
    expect(plan("!Fire").nameQuery).toBe("");
  });

  it("flags unsupported operators on supported keywords", () => {
    expect(plan("t>=elf").chips[0]?.status).toBe("unsupported");
    expect(plan("o!=draw").chips[0]?.status).toBe("unsupported");
    expect(plan("is:commander").chips[0]?.status).toBe("unsupported");
    expect(plan("lang:klingon").chips[0]?.status).toBe("unsupported");
  });

  it("reports broken syntax as chips", () => {
    expect(plan('o:"draw a card').chips[0]).toMatchObject({ status: "unsupported" });
    expect(plan("t:elf)").chips.map((chip) => chip.status)).toEqual(["applied", "unsupported"]);
    expect(plan("(t:elf").chips.map((chip) => chip.status)).toEqual(["applied", "unsupported"]);
    expect(plan("t:elf OR").chips.some((chip) => chip.status === "unsupported")).toBe(true);
    expect(plan("OR t:elf").chips.some((chip) => chip.status === "unsupported")).toBe(true);
    expect(plan("()").chips[0]?.status).toBe("unsupported");
  });

  it("never drops a term: every token ends up in nameQuery, filters or an unsupported chip", () => {
    const text = "goblin t:creature -is:foil pow>1 usd<1 (r:rare OR r:mythic) mv>=2";
    const result = plan(text);
    expect(result.nameQuery).toBe("goblin");
    expect(result.filters).toHaveLength(4);
    const unsupported = result.chips.filter((chip) => chip.status === "unsupported").map((chip) => chip.source);
    expect(unsupported).toEqual(["pow>1", "usd<1"]);
  });

  it("caps applied filters and flags the overflow", () => {
    const text = Array.from({ length: 15 }, (_, index) => `mv>${index}`).join(" ");
    const result = plan(text);
    expect(result.filters).toHaveLength(12);
    expect(result.chips.filter((chip) => chip.status === "unsupported")).toHaveLength(3);
  });
});

describe("chips and plans", () => {
  it("records exact source spans and ids", () => {
    const result = plan("goblin t:creature");
    expect(result.chips[0]).toMatchObject({ span: { start: 7, end: 17 }, source: "t:creature", id: "7-17" });
  });

  it("removes a chip's span cleanly", () => {
    const text = "goblin t:creature mv<3";
    const chip = plan(text).chips[0];
    expect(chip && removeSearchSpan(text, chip.span)).toBe("goblin mv<3");
    const grouped = plan("(t:elf mv<3) r:rare").chips[0];
    expect(grouped).toBeDefined();
  });

  it("produces filters the Collection API schema accepts", () => {
    const result = plan("t:creature o:flying -r:common id<=wug mv>=2 s:fdn is:foil -lang:ja");
    expect(result.filters).toHaveLength(8);
    expect(collectionExplorerFiltersSchema.safeParse(result.filters).success).toBe(true);
    expect(catalogExplorerFiltersSchema.safeParse(result.filters).success).toBe(true);
  });

  it("produces OR and color filters both APIs accept", () => {
    const result = plan("c:rg (t:elf OR r:mythic mv<=2)");
    expect(collectionExplorerFiltersSchema.safeParse(result.filters).success).toBe(true);
    expect(catalogExplorerFiltersSchema.safeParse(result.filters).success).toBe(true);
  });

  it("is stable when planned twice", () => {
    const text = "goblin t:creature -mv>3 banana:split";
    expect(plan(text)).toEqual(plan(text));
  });
});

describe("describeSearchFilter", () => {
  it("words every filter kind the planner can emit", () => {
    const result = plan("-t:land o:flying mv>=2 -r:common s:fdn is:foil lang:ja id<=wu c:r (t:elf OR r:mythic)");
    expect(result.filters.map(describeSearchFilter)).toEqual([
      "not type contains land",
      "Oracle text contains flying",
      "mana value ≥ 2",
      "not rarity common",
      "set FDN",
      "finish foil",
      "language ja",
      "identity at-most WU",
      "color including R (single-faced cards)",
      "type contains elf and rarity mythic".replace(" and ", " OR "),
    ]);
  });
});
