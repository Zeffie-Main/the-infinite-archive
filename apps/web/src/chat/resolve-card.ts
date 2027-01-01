import {
  type CatalogExplorerFilter,
  cardSearchResponseSchema,
  namedCollectionOverviewSchema,
  namedCollectionReviewPageSchema,
  collectionPrintingCountsSchema,
  deckPrintingOptionsResponseSchema,
  normalizeCatalogName,
} from "@mtg-tool/shared";
import { ApiError, parseWire, readApiJson } from "../api/client.js";
import { groupPrintingVariants, preferredFinish } from "../printing-groups.js";
import { formatMoney } from "../shared/formatting.js";
import type { CardDirectoryPage } from "../shared/types.js";
import type { ChatCard, ChatContext } from "./answer-types.js";
import type { CardRef } from "./intent.js";

export type OwnedCounts = ReturnType<typeof collectionPrintingCountsSchema.parse>["counts"];
export type CardSearchMatch = ReturnType<typeof cardSearchResponseSchema.parse>["matches"][number];

export type DetailedChatCard = { card: ChatCard; amount: string | null; counts?: OwnedCounts };
export type ResolveCardResult =
  | { card: DetailedChatCard }
  | { choices: ChatCard[]; more: number }
  | { missing: string };

const SEARCH_LIMIT = 50;

export async function searchCardMatches(
  query: string,
  signal: AbortSignal,
  options: { owned?: boolean; limit?: number } = {},
): Promise<CardSearchMatch[]> {
  const limit = options.limit ?? SEARCH_LIMIT;
  const extra = options.owned ? "&collectionOnly=1" : "";
  const body = await readApiJson<unknown>(`/api/cards/search?q=${encodeURIComponent(query)}&limit=${limit}${extra}`, {
    signal,
  });
  return parseWire(cardSearchResponseSchema, body).matches;
}

export async function readOwnedSearchBinders(signal: AbortSignal): Promise<string[]> {
  const raw = await readApiJson("/api/collection/named/collections?owned=1", { signal });
  const overview = parseWire(namedCollectionOverviewSchema, raw);
  if (overview.state !== "available") throw new Error("Binders are unavailable.");
  return overview.collections.filter((binder) => binder.totalQuantity > 0).map((binder) => binder.collectionId);
}

export async function searchOwnedDescriptions(
  binders: string[],
  query: string,
  filters: CatalogExplorerFilter[],
  signal: AbortSignal,
): Promise<Omit<CardDirectoryPage, "totalCards"> & { totalCards: number | null }> {
  const params = new URLSearchParams({
    group: "card",
    limit: "100",
    owned: "1",
    direction: "asc",
    filters: JSON.stringify(filters),
  });
  if (query) params.set("q", query);
  const prices = filters.filter((filter) => filter.kind === "price");
  const cheapestMatch = prices.some(({ operator }) => operator === "lt" || operator === "lte");
  const matches = new Map<string, CardDirectoryPage["cards"][number]>();
  const pages = await Promise.all(
    binders.map(async (id) =>
      parseWire(
        namedCollectionReviewPageSchema,
        await readApiJson(`/api/collection/named/collections/${encodeURIComponent(id)}?${params}`, { signal }),
      ),
    ),
  );
  for (const page of pages) {
    for (const item of page.items) {
      if (!item.oracleId) continue;
      const price = item.comparisonPrice;
      const priceMatch =
        prices.length && item.printingId && item.finish && price.state === "known"
          ? { printingId: item.printingId, finish: item.finish, amount: price.amount }
          : undefined;
      if (prices.length && !priceMatch) continue;
      const prior = matches.get(item.oracleId);
      const difference = Number(priceMatch?.amount) - Number(prior?.priceMatch?.amount);
      if (!prior || (cheapestMatch ? difference < 0 : difference > 0))
        matches.set(item.oracleId, {
          oracleId: item.oracleId,
          canonicalName: item.cardName,
          matchedName: item.cardName,
          matchKind: "primary",
          ...(item.printingId ? { printingId: item.printingId } : {}),
          ...(priceMatch ? { priceMatch } : {}),
        });
    }
  }
  const cards = [...matches.values()].sort((a, b) => a.canonicalName.localeCompare(b.canonicalName, "en-US"));
  const complete = pages.every(
    (page) =>
      page.matchingCards !== undefined &&
      page.items.length >= page.matchingCards &&
      page.items.every((item) => item.oracleId),
  );
  const single = pages.length === 1 && !prices.length && pages[0]!.items.every((item) => item.oracleId);
  const totalCards = complete ? cards.length : single ? (pages[0]!.matchingCards ?? null) : null;
  return { offset: 0, limit: 8, totalCards, cards: cards.slice(0, 8) };
}

export async function searchDescribedCards(
  query: string,
  filters: CatalogExplorerFilter[],
  signal: AbortSignal,
  offset: number,
  limit: number,
): Promise<CardDirectoryPage> {
  const params = new URLSearchParams({
    groupPrintings: "1",
    offset: String(offset),
    limit: String(limit),
    filters: JSON.stringify(filters),
  });
  if (query) params.set("q", query);
  if (filters.some(({ kind }) => kind === "price")) params.set("priceMatch", "1");
  return readApiJson<CardDirectoryPage>(`/api/cards/directory?${params}`, { signal });
}

function exactNameKey(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC\uFF07`\u00B4]/gu, "'")
    .toLocaleLowerCase("en-US")
    .replace(/\s+/gu, " ")
    .trim();
}

function cardNames(match: CardSearchMatch): string[] {
  return [match.canonicalName, ...match.canonicalName.split(" // "), match.matchedName];
}

export function isExactMatch(match: CardSearchMatch, query: string): boolean {
  const target = exactNameKey(query);
  if (!target) return false;
  return cardNames(match).some((name) => exactNameKey(name) === target);
}

/** "Lightning Bolt" is that card, not also a two-sided card with a face of the same name. */
function exactMatches(matches: CardSearchMatch[], query: string): CardSearchMatch[] {
  const exact = matches.filter((match) => isExactMatch(match, query));
  const whole = exact.filter((match) => exactNameKey(match.canonicalName) === exactNameKey(query));
  return whole.length > 0 ? whole : exact;
}

function nameContainsWords(match: CardSearchMatch, query: string): boolean {
  const target = normalizeCatalogName(query);
  if (!target) return false;
  return cardNames(match).some((name) => normalizeCatalogName(name).includes(target));
}

function uniqueMatches(matches: readonly CardSearchMatch[]): CardSearchMatch[] {
  const seen = new Set<string>();
  return matches.filter((match) => {
    if (seen.has(match.oracleId)) return false;
    seen.add(match.oracleId);
    return true;
  });
}

function manaValueOf(manaCost: string | null | undefined): number | null {
  if (manaCost === null || manaCost === undefined) return null;
  if (manaCost.trim() === "") return 0;
  const symbols = [...manaCost.matchAll(/\{([^}]*)\}/g)].map((match) => match[1] ?? "");
  if (symbols.length === 0) return null;
  let total = 0;
  for (const symbol of symbols) {
    const numeric = /^(\d+)$/u.exec(symbol);
    if (numeric) {
      total += Number(numeric[1]);
      continue;
    }
    const hybrid = /^(\d+)\//u.exec(symbol);
    if (hybrid) {
      total += Number(hybrid[1]);
      continue;
    }
    if (symbol.toUpperCase() === "X") continue;
    total += 1;
  }
  return total;
}

const mainTypeOrder = [
  "Creature",
  "Planeswalker",
  "Land",
  "Instant",
  "Sorcery",
  "Artifact",
  "Enchantment",
  "Battle",
  "Kindred",
  "Tribal",
];

function cardTypeLabel(typeLine: string | null | undefined): string | null {
  if (!typeLine) return null;
  const firstFace = typeLine.split(" // ")[0] ?? "";
  const beforeDash = (firstFace.split("—")[0] ?? "").toLowerCase();
  const words = beforeDash.trim().split(/\s+/u).filter(Boolean);
  for (const label of mainTypeOrder) {
    if (words.includes(label.toLowerCase())) return label;
  }
  const supertypes = new Set(["basic", "legendary", "snow", "world", "ongoing", "host"]);
  const kept = words.filter((word) => !supertypes.has(word));
  if (kept.length === 0) return null;
  return kept.map((word) => `${word[0]!.toUpperCase()}${word.slice(1)}`).join(" ");
}

function parsePicker(
  result: ReturnType<typeof deckPrintingOptionsResponseSchema.parse>,
  requestedPrintingId?: string,
  requestedFinish?: NonNullable<ChatCard["finish"]>,
) {
  const variants = result.variants;
  if (variants.length === 0) return null;
  const groups = groupPrintingVariants(variants);
  const group =
    (requestedPrintingId
      ? groups.find(
          (candidate) =>
            candidate.printingId === requestedPrintingId ||
            candidate.variants.some((variant) => variant.printingId === requestedPrintingId),
        )
      : undefined) ?? groups[0]!;
  const finish =
    requestedFinish && group.variants.some((variant) => variant.finish === requestedFinish)
      ? requestedFinish
      : (preferredFinish(group.variants) ?? preferredFinish(variants));
  const variant =
    group.variants.find((candidate) => candidate.finish === finish) ??
    variants.find((candidate) => candidate.finish === finish) ??
    group.variants[0] ??
    variants[0]!;
  const rawPrice = (variant as { comparisonPrice?: unknown }).comparisonPrice;
  const price =
    rawPrice && typeof rawPrice === "object" && (rawPrice as { state?: unknown }).state === "known"
      ? (rawPrice as { amount?: unknown }).amount
      : undefined;
  return {
    printingId: group.printingId,
    finish: variant.finish ?? undefined,
    amount: typeof price === "string" ? price : null,
  };
}

export async function readOwnedCounts(oracleId: string, signal: AbortSignal): Promise<OwnedCounts> {
  const body = await readApiJson<unknown>(`/api/collection/printing-counts?oracleId=${encodeURIComponent(oracleId)}`, {
    signal,
  });
  return parseWire(collectionPrintingCountsSchema, body).counts;
}

export async function loadChatCard(
  oracleId: string,
  signal: AbortSignal,
  options: {
    name?: string;
    printingId?: string;
    finish?: NonNullable<ChatCard["finish"]>;
    counts?: Promise<OwnedCounts>;
  } = {},
): Promise<DetailedChatCard | null> {
  const pickerPromise = readApiJson<unknown>(`/api/cards/printing-picker?oracleId=${encodeURIComponent(oracleId)}`, {
    signal,
  }).catch((error) => {
    if (error instanceof ApiError && [400, 404, 409].includes(error.status)) return null;
    throw error;
  });
  const [pickerBody, counts] = await Promise.all([pickerPromise, options.counts ?? readOwnedCounts(oracleId, signal)]);
  if (pickerBody === null) return null;
  const picker = parseWire(deckPrintingOptionsResponseSchema, pickerBody);
  const selected = parsePicker(picker, options.printingId, options.finish);
  const faces = picker.faces ?? [];
  const firstFace = faces[0];
  const name = options.name?.trim() || firstFace?.name || picker.variants[0]?.canonicalName || oracleId;
  const owned = counts.reduce((total, row) => total + row.quantity, 0);
  const manaValue = manaValueOf(firstFace?.manaCost);
  const type = cardTypeLabel(firstFace?.typeLine);
  const parts: string[] = [];
  if (manaValue !== null && type !== "Land") parts.push(`${manaValue} mana`);
  if (type) parts.push(type);
  parts.push(`own ${owned}`);
  const card: ChatCard = {
    oracleId,
    name,
    ...(selected?.printingId ? { printingId: selected.printingId } : {}),
    ...(selected?.finish ? { finish: selected.finish } : {}),
    detail: parts.join(" · "),
    ...(selected?.amount ? { price: formatMoney(selected.amount, "USD") } : {}),
  };
  return { card, amount: selected?.amount ?? null, counts };
}

function amountFromPrice(price: string | undefined): string | null {
  if (!price) return null;
  const cleaned = price.replace(/[^0-9.]/g, "");
  return cleaned || null;
}

async function exactOrChoices(
  matches: CardSearchMatch[],
  query: string,
  signal: AbortSignal,
): Promise<ResolveCardResult> {
  if (matches.length === 1) {
    const card = await loadChatCard(matches[0]!.oracleId, signal, { name: matches[0]!.canonicalName });
    return card ? { card } : { missing: query };
  }
  const shown = matches.slice(0, 6);
  const cards = (
    await Promise.all(shown.map((match) => loadChatCard(match.oracleId, signal, { name: match.canonicalName })))
  ).flatMap((card) => (card ? [card.card] : []));
  if (cards.length === 0) return { missing: query };
  return { choices: cards, more: Math.max(0, matches.length - shown.length) };
}

async function resolveByName(
  name: string,
  phrase: string | undefined,
  context: ChatContext,
): Promise<ResolveCardResult> {
  const signal = context.signal;
  if (phrase?.trim()) {
    const phraseMatches = uniqueMatches(await searchCardMatches(phrase.trim(), signal));
    const exact = exactMatches(phraseMatches, phrase);
    if (exact.length > 0) return exactOrChoices(exact, phrase.trim(), signal);
  }

  const trimmed = name.trim();
  if (!trimmed) return { missing: name };
  const matches = uniqueMatches(await searchCardMatches(trimmed, signal));
  const exact = exactMatches(matches, trimmed);
  if (exact.length > 0) return exactOrChoices(exact, trimmed, signal);

  if (/s$/iu.test(trimmed) && trimmed.length > 1) {
    const singular = trimmed.slice(0, -1).trim();
    if (singular && singular !== trimmed) {
      const singularMatches = uniqueMatches(await searchCardMatches(singular, signal));
      const singularExact = exactMatches(singularMatches, singular);
      if (singularExact.length > 0) return exactOrChoices(singularExact, singular, signal);
    }
  }

  const candidates = matches.filter((match) => nameContainsWords(match, trimmed));
  if (candidates.length === 0) return { missing: trimmed };
  const shown = candidates.slice(0, 6);
  const cards = (
    await Promise.all(shown.map((match) => loadChatCard(match.oracleId, signal, { name: match.canonicalName })))
  ).flatMap((card) => (card ? [card.card] : []));
  if (cards.length === 0) return { missing: trimmed };
  return { choices: cards, more: Math.max(0, candidates.length - shown.length) };
}

export async function resolveCardDetailed(
  ref: CardRef,
  context: ChatContext,
  phrase?: string,
): Promise<ResolveCardResult> {
  if (ref.by === "result") {
    const card = context.cards[ref.position - 1];
    if (!card) return { missing: `#${ref.position}` };
    return { card: { card, amount: amountFromPrice(card.price) } };
  }
  if (ref.by === "last") {
    if (context.cards.length === 1) {
      const card = context.cards[0]!;
      return { card: { card, amount: amountFromPrice(card.price) } };
    }
    if (context.cards.length === 0) return { missing: "that card" };
    const shown = context.cards.slice(0, 6);
    return { choices: shown, more: Math.max(0, context.cards.length - shown.length) };
  }
  if (ref.by === "id") {
    const card = await loadChatCard(ref.oracleId, context.signal, {
      ...(ref.name ? { name: ref.name } : {}),
      ...(ref.printingId ? { printingId: ref.printingId } : {}),
      ...(ref.finish ? { finish: ref.finish } : {}),
    });
    return card ? { card } : { missing: ref.name };
  }
  return resolveByName(ref.name, phrase, context);
}

export async function resolveCard(
  ref: CardRef,
  context: ChatContext,
  phrase?: string,
): Promise<{ card: ChatCard } | { choices: ChatCard[]; more: number } | { missing: string }> {
  const result = await resolveCardDetailed(ref, context, phrase);
  if ("card" in result) return { card: result.card.card };
  return result;
}
