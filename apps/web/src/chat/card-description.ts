import { type CatalogExplorerFilter, type LocalAiAction, decimalStringSchema } from "@mtg-tool/shared";
import { formatMoney } from "../shared/formatting.js";

type Color = NonNullable<LocalAiAction["colors"]>[number];
type CardType = NonNullable<LocalAiAction["types"]>[number];
type Role = NonNullable<LocalAiAction["does"]>;
export type Price = Omit<Extract<CatalogExplorerFilter, { kind: "price" }>, "operator"> & {
  operator: "lt" | "lte" | "gt" | "gte";
};

const colorCodes = { white: "W", blue: "U", black: "B", red: "R", green: "G", colorless: null } as const;
const typeWords: Record<string, CardType> = {
  creature: "creature",
  creatures: "creature",
  instant: "instant",
  instants: "instant",
  sorcery: "sorcery",
  sorceries: "sorcery",
  artifact: "artifact",
  artifacts: "artifact",
  enchantment: "enchantment",
  enchantments: "enchantment",
  planeswalker: "planeswalker",
  planeswalkers: "planeswalker",
  land: "land",
  lands: "land",
  legendary: "legendary",
};
const rolePhrases: Record<Role, string[]> = {
  draw: [
    "draw a card",
    "draw two cards",
    "draw three cards",
    "draw cards",
    "draw x cards",
    "draw four cards",
    "draw seven cards",
  ],
  wipes: ["destroy all", "exile all", "damage to each creature", "all creatures get -", "return all creatures"],
  removal: [
    "destroy target",
    "exile target",
    "damage to any target",
    "damage to target creature",
    "return target creature",
  ],
  "artifact-enchantment-removal": [
    "destroy target artifact",
    "destroy target enchantment",
    "exile target artifact",
    "exile target enchantment",
  ],
  ramp: [
    "add {",
    "add one mana",
    "basic land card",
    "land card onto the battlefield",
    "land cards onto the battlefield",
    "create a treasure",
  ],
};
const roleLabels: Record<Role, string> = {
  draw: "draws cards",
  wipes: "board wipe",
  removal: "removal",
  ramp: "ramp",
  "artifact-enchantment-removal": "artifact or enchantment removal",
};
const priceLabels = { lt: "under", lte: "at most", gt: "over", gte: "at least" } as const;
const filler =
  /^(?:that|which|with|for|cards?|some|something|any|me|a|an|the|all|and|please|can|could|you|find|show)$/iu;
const modifier = /^(?:that|which|with|for)$/iu;
const amount = String.raw`(?:a\s+dollar|\$\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s+dollars?)`;
const pricePrefix = new RegExp(
  String.raw`^(under|below|less than|over|more than|at most|at least|up to)\s+(${amount})(?!\w|[.,]\d)`,
  "iu",
);
const priceSuffix = new RegExp(String.raw`^(${amount})\s+or less\b`, "iu");
const artifactRemoval =
  /^(?:(?:destroys?|exiles?|blows?\s+up)\s+(?:artifacts?|enchantments?)|(?:artifacts?|enchantments?)\s+removal)\b/iu;
const roles = /^(draws?\s+(?:a\s+)?cards?|card\s+draw|board\s+wipes?|wraths?|removal|(?:mana\s+)?ramp)\b/iu;

export type CardDescription = {
  filters: CatalogExplorerFilter[];
  label: string;
  name: string;
  unread: string;
  refine?: string;
};

function title(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function buildDescription(
  colors: Iterable<Color>,
  types: Iterable<CardType>,
  prices: readonly Price[],
  roles: Iterable<Role>,
  name = "",
  unread = "",
): CardDescription {
  const filters: CatalogExplorerFilter[] = [];
  const labels: string[] = [];
  const selectedColors = [...new Set(colors)];
  const codes = selectedColors.flatMap((color) => colorCodes[color] ?? []);
  if (selectedColors.includes("colorless")) {
    const colorless: CatalogExplorerFilter = { kind: "card-color", mode: "exact", colors: [] };
    filters.push(
      codes.length
        ? {
            kind: "any-of",
            branches: [[colorless], [{ kind: "card-color", mode: "including", colors: codes }]],
          }
        : colorless,
    );
  } else if (codes.length) {
    filters.push({ kind: "card-color", mode: "including", colors: codes });
  }
  if (selectedColors.length)
    labels.push(selectedColors.map(title).join(selectedColors.includes("colorless") ? " / " : " + "));
  for (const type of new Set(types)) {
    filters.push({ kind: "type-line", value: type });
    labels.push(title(type));
  }
  for (const price of prices) {
    filters.push(price);
    const prefix = priceLabels[price.operator];
    labels.push(`${prefix} ${formatMoney(price.value, "USD")}`);
  }
  for (const role of new Set(roles)) {
    const phrases = rolePhrases[role];
    filters.push({
      kind: "any-of",
      branches: phrases.map((value) => {
        const branch: Extract<CatalogExplorerFilter, { kind: "oracle-text" }>[] = [{ kind: "oracle-text", value }];
        if (role === "wipes" && value === "destroy all") {
          branch.push({ kind: "oracle-text", value: "creatures blocking or blocked by", negated: true });
        }
        if (role === "wipes" && value === "exile all") {
          branch.push({ kind: "oracle-text", value: "exile all suns' dawn", negated: true });
        }
        return branch;
      }),
    });
    labels.push(`${roleLabels[role]} (by rules text)`);
  }
  if (name && filters.length) labels.push(`name matches "${name}"`);
  return { filters, label: labels.join(" · "), name, unread };
}

function priceBound(text: string): { price: Price; length: number } | undefined {
  const prefix = pricePrefix.exec(text);
  const suffix = priceSuffix.exec(text);
  const cheap = /^cheap\b/iu.exec(text);
  const match = prefix ?? suffix ?? cheap;
  if (!match) return undefined;
  const raw = prefix?.[2] ?? suffix?.[1] ?? "1";
  const value = raw.match(/\d+(?:\.\d+)?/u)?.[0].replace(/^0+(?=\d)/u, "") ?? "1";
  if (!decimalStringSchema.safeParse(value).success) return undefined;
  const word = prefix?.[1]?.toLowerCase();
  const operator: Price["operator"] = prefix
    ? /^(?:over|more than)$/u.test(word!)
      ? "gt"
      : /^at least$/u.test(word!)
        ? "gte"
        : /^(?:at most|up to)$/u.test(word!)
          ? "lte"
          : "lt"
    : "lte";
  return { price: { kind: "price", operator, value }, length: match[0].length };
}

export function readCardDescription(text: string, explicitPrices?: readonly Price[]): CardDescription {
  const colors = new Set<Color>();
  const types = new Set<CardType>();
  const prices: Price[] = [];
  const effects = new Set<Role>();
  const name: string[] = [];
  const qualifiers: string[] = [];
  const unread: string[] = [];
  let modifierText: "qualifier" | "for" | null = null;
  let rest = text.trim();
  while (rest) {
    const costLead = /^cost(?:s|ing)?\s+/iu.exec(rest);
    const price = priceBound(costLead ? rest.slice(costLead[0].length) : rest);
    const singlePermanent = artifactRemoval.exec(rest);
    const role = singlePermanent ?? roles.exec(rest);
    if (price) {
      prices.push(price.price);
      rest = rest.slice((costLead?.[0].length ?? 0) + price.length).trimStart();
      continue;
    }
    if (role) {
      const phrase = role[0].toLowerCase();
      effects.add(
        singlePermanent
          ? "artifact-enchantment-removal"
          : phrase.includes("draw")
            ? "draw"
            : phrase.includes("ramp")
              ? "ramp"
              : phrase === "removal"
                ? "removal"
                : "wipes",
      );
      rest = rest.slice(role[0].length).trimStart();
      continue;
    }
    const written = /^\S+/u.exec(rest)![0];
    rest = rest.slice(written.length).trimStart();
    const word = written.replace(/^[,;:]+|[,;:!?.]+$/gu, "").toLowerCase();
    if (Object.hasOwn(colorCodes, word)) colors.add(word as Color);
    else if (Object.hasOwn(typeWords, word)) types.add(typeWords[word]!);
    else if (word === "for") modifierText = "for";
    else if (modifier.test(word) && modifierText !== "for") modifierText = "qualifier";
    else if (word && !filler.test(word)) {
      const words = modifierText === "for" || word === "or" ? unread : modifierText ? qualifiers : name;
      words.push(written);
    }
  }
  const residual = [...name, ...qualifiers];
  const refine = residual.length <= 2 ? residual.join(" ") : "";
  if (!refine) unread.unshift(...qualifiers);
  const description = buildDescription(
    colors,
    types,
    explicitPrices ?? prices,
    effects,
    refine ? "" : name.join(" "),
    unread.join(" "),
  );
  return refine ? { ...description, refine } : description;
}

export function singularSubtype(text: string): string {
  return text.toLowerCase().replace(/\b(?:elves|dwarves|wolves|[a-z]+ies|[a-z]+s)\b/gu, (word) => {
    if (word === "elves" || word === "dwarves" || word === "wolves") return word.slice(0, -3) + "f";
    if (word === "zombies" || word === "faeries") return word.slice(0, -1);
    return word.endsWith("ies") ? word.slice(0, -3) + "y" : word.slice(0, -1);
  });
}

export function describeAiFind(
  action: LocalAiAction,
  name: string,
  textPrices: readonly Price[] = [],
): CardDescription {
  const prices = [...textPrices];
  if (!prices.length) {
    if (action.maxPrice != null && decimalStringSchema.safeParse(action.maxPrice).success)
      prices.push({ kind: "price", operator: "lte", value: action.maxPrice });
    if (action.minPrice != null && decimalStringSchema.safeParse(action.minPrice).success)
      prices.push({ kind: "price", operator: "gte", value: action.minPrice });
  }
  return buildDescription(action.colors ?? [], action.types ?? [], prices, action.does ? [action.does] : [], name);
}
