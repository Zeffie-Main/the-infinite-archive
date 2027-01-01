import type { DeckKitBracketCombo } from "@mtg-tool/shared";

/** A combo record as the deck kit returns it: the cards it names and what it produces, in the source's words. */
export interface KitCombo {
  cards: string[];
  features?: string[];
  requires?: number;
}

// {E} is "endless", or "almost endless" when the source calls the result near-infinite. First match wins the first place.
const MAIN_RESULTS: readonly [RegExp, string][] = [
  [/^(?:win the game|each opponent loses the game)$/, "you win the game"],
  [/^target opponent loses the game$/, "one opponent loses the game"],
  [/\bturns$/, "{E} extra turns"],
  [/\block$/, "opponents can't play"],
  [/\bcombat phases\b/, "{E} attacks"],
  [/\b(?:damage|lifeloss)\b/, "{E} damage"],
  [/\bcreature tokens\b/, "{E} creatures"],
  [/^mill$/, "an opponent's library is emptied"],
  [/\bmana\b/, "{E} mana"],
  [/^card draw$/, "{E} card draw"],
  [/\b(?:storm count|magecraft triggers)\b/, "{E} spells"],
  [/^lifegain$/, "{E} life"],
  [/\btreasure tokens\b/, "{E} Treasures"],
  [/\btokens\b/, "{E} tokens"],
  [/\+1\/\+1 counters|\blarge\b|\bpower\b/, "a creature as big as you like"],
  [/^exile your library$/, "your whole library is exiled"],
  [/^self-mill$/, "your whole library goes to your graveyard"],
];

// Side effects of a combo, named only when it does nothing listed above.
const SIDE_RESULTS: readonly [RegExp, string][] = [
  [/\b(?:death|creature sacrifice) triggers\b/, "creatures die again and again"],
  [/\b(?:etb|ltb|blinking)\b/, "permanents enter and leave again and again"],
  [/\buntap\b/, "permanents untap again and again"],
];

const RESULTS = [...MAIN_RESULTS, ...SIDE_RESULTS];

/** What a combo does in our own words, at most two results. Nothing when no known result fits. */
export function comboResult(features: readonly string[] = []): string | undefined {
  const found = new Map<number, string>();
  for (const feature of features) {
    const near = /^near-infinite /i.test(feature);
    const text = feature
      .toLowerCase()
      .replace(/^(?:near-)?infinite(?:ly)? /, "")
      .trim();
    const index = RESULTS.findIndex(([pattern]) => pattern.test(text));
    if (index < 0 || (near && found.has(index))) continue;
    found.set(index, RESULTS[index]![1].replace("{E}", near ? "almost endless" : "endless"));
  }
  const best = [...found].sort(([left], [right]) => left - right);
  return (
    best
      .slice(0, 2)
      .filter(([index], place) => place === 0 || (best[0]![0] > 0 && index < MAIN_RESULTS.length))
      .map(([, text]) => text)
      .join(" and ") || undefined
  );
}

const list = (names: readonly string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
const plural = (count: number, one: string, many = `${one}s`) => (count === 1 ? `a ${one}` : `${count} ${many}`);
const comboKey = (cards: readonly string[]) => [...cards].sort().join("\n");

const COMBO_REASON = /^(?:Forge .*)?(two-card|lock|control-all-opponents|mass-land-denial|extra-turn) combo (.+)$/;
const COMBO_SENTENCES: Record<string, [one: string, many: string, rule: string]> = {
  "two-card": ["two-card combo", "two-card combos", "One is enough for bracket 4."],
  lock: [
    "combo that keeps an opponent from playing",
    "combos that keep an opponent from playing",
    "That starts at bracket 3.",
  ],
  "control-all-opponents": [
    "combo that takes control of every opponent",
    "combos that take control of every opponent",
    "That starts at bracket 4.",
  ],
  "mass-land-denial": [
    "combo that shuts down everyone's lands",
    "combos that shut down everyone's lands",
    "That belongs in bracket 5.",
  ],
  "extra-turn": ["combo that gives extra turns", "combos that give extra turns", "That starts at bracket 4."],
};

export interface BracketWhyInput {
  bracket: number;
  /** The kit's own reasons for the number: `<fact> → <lowest bracket>`. */
  reasons: readonly string[];
  /** The deck shares most of its key cards with tournament decks. */
  tournament: boolean;
  fastMana: readonly string[];
  massLandDenial: readonly string[];
  extraTurns: readonly string[];
  twoCardCombos: readonly KitCombo[];
  allCombos: readonly KitCombo[];
}

/** Plain sentences for the facts that decide the bracket, and every combo with what it does (#2425). */
export function bracketWhy(input: BracketWhyInput): { why: string[]; combos: DeckKitBracketCombo[] } {
  const why: string[] = [];
  if (input.tournament) why.push("It shares most of its key cards with tournament (cEDH) decks.");
  // A tournament deck sits in bracket 5 on top of a bracket 4 fact, so that fact is named too.
  const decides = input.tournament ? 4 : Math.max(input.bracket, 2);
  const combos = new Map<string, KitCombo>(input.twoCardCombos.map((combo) => [comboKey(combo.cards), combo]));
  const known = new Map(input.allCombos.map((combo) => [comboKey(combo.cards), combo]));
  const found = new Map<string, Set<string>>();
  for (const reason of input.reasons) {
    const match = /^(.*) → (\d)$/.exec(reason);
    if (!match) continue;
    const fact = match[1]!;
    const minimum = Number(match[2]);
    if (minimum < decides) continue;
    const count = Number(/ (\d+)$/.exec(fact)?.[1] ?? 0);
    const combo = COMBO_REASON.exec(fact);
    if (combo) {
      const cards = combo[2]!.split(" + ");
      const key = comboKey(cards);
      found.set(combo[1]!, (found.get(combo[1]!) ?? new Set()).add(key));
      if (!combos.has(key)) combos.set(key, known.get(key) ?? { cards });
    } else if (fact.startsWith("Game Changers ")) {
      const rule =
        minimum === 3
          ? "Brackets 1 and 2 allow none, bracket 3 allows up to three."
          : minimum === 4
            ? "Bracket 3 allows up to three, bracket 4 up to six."
            : "Bracket 4 allows up to six.";
      why.push(`It plays ${plural(count, "Game Changer")}. ${rule}`);
    } else if (fact.startsWith("Permanent Fast Mana ")) {
      const names = input.fastMana.length ? `: ${list(input.fastMana)}` : "";
      const rule =
        minimum === 4 ? "Brackets 1 to 3 allow none, bracket 4 up to three." : "Bracket 4 allows up to three.";
      why.push(`It plays ${plural(count, "fast mana Game Changer")}${names}. ${rule}`);
    } else if (fact.startsWith("extra-turn cards ")) {
      const names = input.extraTurns.length === count ? `: ${list(input.extraTurns)}` : "";
      why.push(`It plays ${count} cards that give extra turns${names}. Brackets 1 to 3 allow one.`);
    } else if (/chained extra-turn|multiple extra turns/.test(fact)) {
      if (!input.reasons.some((other) => other.startsWith("extra-turn cards ")))
        why.push("It can take several extra turns in a row. That starts at bracket 4.");
    } else if (fact.startsWith("mass land denial")) {
      const names = input.massLandDenial.length ? `: ${list(input.massLandDenial)}` : "";
      why.push(`It can destroy or shut down many lands at once${names}. That belongs in bracket 5.`);
    }
  }
  for (const [kind, keys] of found) {
    const [one, many, rule] = COMBO_SENTENCES[kind]!;
    const shown = [...keys].slice(0, 2).map((key) => combos.get(key)!.cards.join(" + "));
    const rest = keys.size - shown.length;
    why.push(`It has ${plural(keys.size, one, many)}: ${list(rest > 0 ? [...shown, `${rest} more`] : shown)}. ${rule}`);
  }
  if (why.length === 0 && input.bracket === 1) why.push("Nothing in this deck pushes it above bracket 1.");
  return {
    why,
    combos: [...combos.values()].map(({ cards, features, requires }) => {
      const result = comboResult(features);
      return { cards, ...(result ? { result } : {}), ...(requires ? { needsMore: true as const } : {}) };
    }),
  };
}
