import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeDeck } from "../../../../packages/deck-kit/lib/analysis.mjs";
import { spellbookDeckHash } from "../../../../packages/deck-kit/lib/combos.mjs";
import { loadCards } from "../../../../packages/deck-kit/lib/data.mjs";
import { parseDeckText, resolveDeck } from "../../../../packages/deck-kit/lib/deck.mjs";
import { COMMANDER_PROFILE } from "../../../../packages/deck-kit/lib/format-profile.mjs";
import { analyzeCommanderList, bracketEvidenceIdentity, bracketForList, manaLedgerForList } from "./analyze.js";

const fixtures = fileURLToPath(new URL("../../../../packages/deck-kit/test/fixtures/", import.meta.url));

const listText = [
  "Commander",
  "1 Atraxa, Grand Unifier",
  "Deck",
  "1 Sol Ring",
  "1 Arcane Signet",
  "1 Command Tower",
  "1 Fabled Passage",
  "1 Evolving Wilds",
  "1 Nature's Lore",
  "1 Cultivate",
  "1 Swords to Plowshares",
  "1 Wrath of God",
  "1 Counterspell",
  "1 Rhystic Study",
  "1 Definitely Not a Card",
].join("\n");

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "deck-kit-adapter-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("deck-kit API adapter", () => {
  it("uses fresh cEDH overlap evidence and leaves missing or stale evidence unknown", async () => {
    const dir = await tempDir();
    const cards = JSON.parse(await readFile(join(fixtures, "cards.json"), "utf8")) as Record<string, unknown>[];
    const names = ["Fierce Guardianship", "Arcane Signet", "Counterspell", "Rhystic Study"];
    const selected = cards.filter((card) => names.includes(String(card.name)));
    for (const card of selected) card.game_changer = true;
    await writeFile(join(dir, "cards.json"), JSON.stringify(cards));
    const input = { listText: names.map((name) => `1 ${name}`).join("\n"), profileId: "commander", cardDataDir: dir };
    const check = async (firm: number, unknown: boolean) => {
      const result = await bracketForList(input);
      if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
      // Without mass land denial evidence, 5 is the first unrestricted bracket.
      expect(result.bracket.high).toBe(5);
      expect(result.bracket.firm?.bracket).toBe(firm);
      expect(result.bracket.unknowns.some((item) => item.includes("cEDH overlap signal missing"))).toBe(unknown);
    };
    await check(4, true);
    const now = new Date().toISOString();
    const signal = {
      staples: selected.map((card) => card.oracle_id),
      threshold: 0.5,
      source: "fixture",
      date: now.slice(0, 10),
      built_at: now,
      training_dates: { topdeck: now },
    };
    await writeFile(join(dir, "cedh-signal.json"), JSON.stringify(signal));
    await check(5, false);
    signal.training_dates.topdeck = new Date(Date.now() - 181 * 86_400_000).toISOString();
    await writeFile(join(dir, "cedh-signal.json"), JSON.stringify(signal));
    await check(4, true);
  });
  it("analyzes an authored Commander list with the kit's own result and pinned inputs", async () => {
    const result = await analyzeCommanderList({ listText, profileId: "commander", cardDataDir: fixtures });
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);

    const cards = await loadCards(fixtures);
    const direct = analyzeDeck(resolveDeck(parseDeckText(listText), cards), {
      profile: COMMANDER_PROFILE,
      speed: false,
    });

    expect(result.analysis.total).toBe(12);
    expect(result.analysis.lands).toBe(3);
    expect(result.analysis.commanders).toEqual(["Atraxa, Grand Unifier"]);
    expect(result.analysis.unknownNames).toEqual(["Definitely Not a Card"]);
    expect(result.analysis.gaps).toContainEqual({
      kind: "unknown-card",
      name: "Definitely Not a Card",
      reason: "card not found in the card data",
      source: "analysis",
    });
    expect(result.analysis.total).toBe(direct.total);
    expect(result.analysis.lands).toBe(direct.lands);
    expect(result.analysis.nonlandAverageMv).toBe(direct.nonlandAverageMv);
    expect(result.analysis.counts).toEqual(direct.counts);
    expect(result.analysis.tapped).toEqual({
      always: direct.tapped.always,
      conditional: direct.tapped.conditional,
      fetch: direct.tapped.fetch,
      probability: direct.tapped.probability,
    });
    expect(result.analysis.precon.metrics.map(({ key, value, status }) => ({ key, value, status }))).toEqual(
      direct.precon.metrics.map(({ key, value, status }) => ({ key, value, status })),
    );
    expect(result.analysis.combosKnown).toBe(false);

    expect(result.pins.profile).toEqual({
      id: COMMANDER_PROFILE.id,
      version: COMMANDER_PROFILE.version,
      hash: COMMANDER_PROFILE.hash,
    });
    expect(result.pins.kit.libSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    const cardsJson = await readFile(join(fixtures, "cards.json"));
    expect(result.pins.cardData.sha256).toBe(`sha256:${createHash("sha256").update(cardsJson).digest("hex")}`);
  });

  it("keeps the kit gap fields in the API mana payload (D127)", async () => {
    const result = await manaLedgerForList({ listText, profileId: "commander", cardDataDir: fixtures });
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    expect(result.ledger.unknownNames).toEqual(["Definitely Not a Card"]);
    expect(Array.isArray(result.ledger.unclassifiedSources)).toBe(true);
    expect(Array.isArray(result.ledger.unclassifiedDemand)).toBe(true);
    expect(Array.isArray(result.ledger.conditionalSources)).toBe(true);
    expect(typeof result.ledger.identityKnown).toBe("boolean");
  });

  it("accepts structured entries instead of list text", async () => {
    const result = await analyzeCommanderList({
      entries: [
        { inputName: "Atraxa, Grand Unifier", quantity: 1, section: "commander" },
        { inputName: "Sol Ring", quantity: 1 },
      ],
      profileId: "commander",
      cardDataDir: fixtures,
    });
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    expect(result.analysis.total).toBe(2);
    expect(result.analysis.commanders).toEqual(["Atraxa, Grand Unifier"]);
  });

  it("exposes a firm mass land denial count and leaves it out when the check is not firm", async () => {
    const dir = await tempDir();
    const cards = JSON.parse(await readFile(join(fixtures, "cards.json"), "utf8")) as Record<string, unknown>[];
    cards.push(
      {
        oracle_id: "00000000-0000-0000-0000-0000000000ff",
        name: "Armageddon",
        mana_cost: "{3}{W}",
        cmc: 4,
        type_line: "Sorcery",
        oracle_text: "Destroy all lands.",
        colors: ["W"],
        color_identity: ["W"],
        keywords: [],
        legalities: { commander: "legal" },
        game_changer: false,
      },
      {
        oracle_id: "00000000-0000-0000-0000-0000000000fe",
        name: "Stone Rain",
        mana_cost: "{2}{R}",
        cmc: 3,
        type_line: "Sorcery",
        oracle_text: "Destroy target land.",
        colors: ["R"],
        color_identity: ["R"],
        keywords: [],
        legalities: { commander: "legal" },
        game_changer: false,
      },
    );
    await writeFile(join(dir, "cards.json"), JSON.stringify(cards), "utf8");

    const flagged = await bracketForList({
      listText: "Commander\n1 Atraxa, Grand Unifier\nDeck\n1 Armageddon\n1 Stone Rain",
      profileId: "commander",
      cardDataDir: dir,
    });
    if (flagged.status !== "ok") throw new Error(`expected ok, got ${flagged.status}`);
    // Targeted land hate is land interference, not mass land denial, so it is not counted here.
    expect(flagged.bracket.massLandDenialCount).toBe(1);

    const unknown = await bracketForList({ listText, profileId: "commander", cardDataDir: fixtures });
    if (unknown.status !== "ok") throw new Error(`expected ok, got ${unknown.status}`);
    expect(unknown.bracket.massLandDenialCount).toBeUndefined();
  });

  const scenarios = ["clear", "single-turn", "flagged", "stale"] as const;
  it.each(scenarios)("projects %s exact-deck Spellbook evidence", async (scenario) => {
    const dir = await tempDir();
    await writeFile(join(dir, "cards.json"), await readFile(join(fixtures, "cards.json")));
    const names = ["Atraxa, Grand Unifier", "Sol Ring", "Counterspell"];
    const text = `Commander\n1 ${names[0]}\nDeck\n1 ${names[1]}\n1 ${names[2]}`;
    const hash = spellbookDeckHash(resolveDeck(parseDeckText(text), await loadCards(dir)));
    const fetchedAt = new Date(Date.now() - (scenario === "stale" ? 8 * 86_400_000 : 0)).toISOString();
    const detected = scenario === "flagged";
    const combo = {
      id: "fixture-combo",
      cards: names.slice(1),
      relevant: true,
      definitelyTwoCard: true,
      arguablyTwoCard: false,
      speed: 5,
      lock: true,
      skipTurns: false,
      controlSomeOpponents: false,
      controlAllOpponents: false,
      massLandDenial: false,
      extraTurn: true,
      features: ["Infinite mana"],
    };
    await writeFile(
      join(dir, "spellbook-brackets.json"),
      JSON.stringify({
        entries: {
          [hash]: {
            fetched_at: fetchedAt,
            result: {
              tag: "E",
              bracket: 1,
              cards: {
                checked: names,
                massLandDenial: detected ? [names[1]] : [],
                extraTurn: detected || scenario === "single-turn" ? [names[2]] : [],
              },
              combos: detected ? [combo] : [],
            },
            find_my_combos: {
              fetched_at: fetchedAt,
              result: { identity: "WUBG", included: detected ? [{ ...combo, count: 2 }] : [], almostIncluded: [] },
            },
          },
        },
      }),
    );
    const input = { listText: text, profileId: "commander", cardDataDir: dir };
    const result = await bracketForList(input);
    const analysis = await analyzeCommanderList(input);
    if (result.status !== "ok" || analysis.status !== "ok") throw new Error("expected a resolved deck");
    const ids = ["mass_land_denial", "extra_turns", "two_card_combos", "combo_warp"];
    const expected = scenario === "stale" ? "unknown" : detected ? "flagged" : "clear";
    const rules = result.bracket.levels[0]?.rules.filter(({ id }) => ids.includes(id));
    expect(rules?.map(({ status }) => status)).toEqual(ids.map(() => expected));
    if (scenario !== "stale") expect(rules?.every(({ source }) => source?.includes("Commander Spellbook"))).toBe(true);
    const count = scenario === "stale" ? undefined : Number(detected);
    expect(result.bracket.massLandDenialCount).toBe(count);
    expect(result.bracket.extraTurnCount).toBe(scenario === "single-turn" ? 1 : count);
    expect(result.bracket.twoCardComboCount).toBe(count);
    // #2425: the kit's reasons still turn into plain sentences, so a change of its wording fails here.
    if (detected) {
      expect(result.bracket.firm?.bracket).toBe(5);
      expect(result.bracket.why).toEqual([
        "It can destroy or shut down many lands at once: Sol Ring. That belongs in bracket 5.",
      ]);
      expect(result.bracket.combos).toEqual([{ cards: ["Sol Ring", "Counterspell"], result: "endless mana" }]);
    }
    expect(analysis.analysis.combosKnown).toBe(scenario !== "stale");
    expect(analysis.analysis.gaps.some(({ kind }) => kind === "unchecked-bracket-rule")).toBe(scenario === "stale");
  });

  it("returns missing-card-cache when the card-data location has no cache", async () => {
    const result = await analyzeCommanderList({ listText, profileId: "commander", cardDataDir: await tempDir() });
    expect(result).toEqual({ status: "missing-card-cache" });
  });

  it("returns ambiguous-card when a name matches two cache cards", async () => {
    const dir = await tempDir();
    const card = (oracleId: string, name: string) => ({
      oracle_id: oracleId,
      name,
      type_line: "Creature — Human",
      legalities: { commander: "legal" },
    });
    await writeFile(
      join(dir, "cards.json"),
      JSON.stringify([card("twin-a", "Twin Card"), card("twin-b", "twin card")]),
      "utf8",
    );
    const result = await analyzeCommanderList({ listText: "1 Twin Card", profileId: "commander", cardDataDir: dir });
    expect(result).toEqual({
      status: "ambiguous-card",
      cards: [{ name: "Twin Card", matches: ["Twin Card", "twin card"] }],
    });
  });

  it("returns unsupported-profile for a non-Commander profile", async () => {
    const result = await analyzeCommanderList({ listText, profileId: "modern", cardDataDir: fixtures });
    expect(result).toEqual({ status: "unsupported-profile", profileId: "modern" });
  });

  it("hashes bracket evidence files without parsing them", async () => {
    const dir = await tempDir();
    const missing = JSON.parse(await bracketEvidenceIdentity(dir)) as [string, string, string | null];
    expect(missing.slice(0, 2)).toEqual(["missing", "missing"]);
    expect(missing[2]).toBeNull();
    await writeFile(join(dir, "oracle-tags.json"), "{ not json");
    const corrupt = JSON.parse(await bracketEvidenceIdentity(dir)) as [string, string, string | null];
    expect(corrupt[0]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(corrupt[1]).toBe("missing");
    expect(await bracketEvidenceIdentity(dir)).toBe(JSON.stringify(corrupt));
    await writeFile(join(dir, "oracle-tags.json"), "{ not json!");
    const changed = JSON.parse(await bracketEvidenceIdentity(dir)) as [string, string, string | null];
    expect(changed[0]).not.toBe(corrupt[0]);
  });

  it("fails bracketForList loudly when authored evidence is corrupt", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "cards.json"), await readFile(join(fixtures, "cards.json")));
    await writeFile(join(dir, "forge-lists.json"), "{ not json");
    await expect(bracketForList({ listText, profileId: "commander", cardDataDir: dir })).rejects.toThrow();
  });
});
