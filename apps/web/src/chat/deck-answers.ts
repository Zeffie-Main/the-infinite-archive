import {
  canonicalNamedCollectionNameKey,
  deckDocumentResponseSchema,
  deckEntryCatalogFactsResponseSchema,
  deckListResponseSchema,
  type DeckDocument,
  type DeckEntry,
  type DeckEntryCatalogFactsResponse,
  type DeckKitAnalyzeResult,
  type DeckKitBracketResult,
  type DeckKitManaColor,
  type DeckKitManaResult,
  type DeckKitPreconMetric,
  type DeckKitProposalsResult,
  type Finish,
  namedCollectionOverviewSchema,
  namedCollectionReviewPageSchema,
  type NamedCollectionCurrentValue,
  type PreconDetail,
  type PreconFactsResponse,
  storedDeckValidationResponseSchema,
  wishlistDeckEntry,
  wishlistListResponseSchema,
  wishlistResponseSchema,
  type WishlistResponse,
} from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { DEFAULT_BINDER_SORT } from "../collection/collection-display-preferences.js";
import { computeDeckStats, deckEntryMatchesStatFocus, isDeckStatsEntry } from "../decks/deck-stats.js";
import { compareDeckEntries } from "../decks/deck-organization.js";
import { assertValidationResponseTarget, deckValidationUrl, validationReasons } from "../decks/validation.js";
import { MANA_COLOR_NAMES, MANA_ORDER } from "../mana-symbols.js";
import { collectionMainHash, deckHash, namedCollectionHash, preconExploreHash, wishlistHash } from "../navigation.js";
import { formatCondition, formatMoney } from "../shared/formatting.js";
import type { ChatAnswer, ChatBlock, ChatCard, ChatContext, ChatTableRow } from "./answer-types.js";
import type { ChatIntent, ChatTarget, DeckFactKind } from "./intent.js";
import { loadChatCard } from "./resolve-card.js";

type FactsIntent = Extract<ChatIntent, { kind: "facts" }>;
type PriceIntent = Extract<ChatIntent, { kind: "price" }>;
type EntryFact = DeckEntryCatalogFactsResponse["facts"][number];

const cardsLimit = 12;
const priceCardsLimit = 15;
const wishlistPriceLimit = 60;
const priceScaleDigits = 8;

const boardOrder: Record<DeckEntry["board"], number> = {
  commander: 0,
  mainboard: 1,
  sideboard: 2,
  companion: 3,
  considering: 4,
  maybeboard: 4,
};

const priceTypeLabels = [
  "Creature",
  "Planeswalker",
  "Instant",
  "Sorcery",
  "Artifact",
  "Enchantment",
  "Battle",
  "Land",
  "Other",
] as const;
const priceTypePriority = [
  "Land",
  "Creature",
  "Planeswalker",
  "Battle",
  "Artifact",
  "Enchantment",
  "Instant",
  "Sorcery",
] as const;
const detailTypePriority = [
  "Land",
  "Creature",
  "Planeswalker",
  "Battle",
  "Instant",
  "Sorcery",
  "Artifact",
  "Enchantment",
] as const;

const metricLabels: Record<string, string> = {
  lands: "Lands",
  tappedAlwaysFetch: "Tapped lands",
  tappedFirstThree: "P(tapped in first three lands)",
  nonlandAverageMv: "Average mana value",
  ramp: "Ramp",
  draw: "Card draw",
  removal: "Removal",
  wipes: "Board wipes",
};

const roleMetricKeys = new Set(["ramp", "draw", "removal", "wipes"]);

function textBlock(text: string): ChatBlock {
  return { kind: "text", text };
}

function moneyText(amount: string, currency: string): string {
  return formatMoney(amount, currency);
}

function amountUnits(amount: string): bigint {
  const [integer = "0", fraction = ""] = amount.split(".");
  return BigInt(`${integer}${fraction.padEnd(priceScaleDigits, "0")}`);
}

function amountText(units: bigint): string {
  const padded = units.toString().padStart(priceScaleDigits + 1, "0");
  const integer = padded.slice(0, -priceScaleDigits);
  const fraction = padded.slice(-priceScaleDigits).replace(/0+$/, "");
  return fraction ? `${integer}.${fraction}` : integer;
}

function pricedType(fact: EntryFact | undefined): (typeof priceTypeLabels)[number] {
  const typeLine = fact?.type.state === "known" && typeof fact.type.value === "string" ? fact.type.value : undefined;
  if (!typeLine) return "Other";
  for (const type of priceTypePriority) if (new RegExp(`\\b${type}\\b`, "i").test(typeLine)) return type;
  return "Other";
}

function detailType(fact: EntryFact | undefined): string | undefined {
  const typeLine = fact?.type.state === "known" && typeof fact.type.value === "string" ? fact.type.value : undefined;
  if (!typeLine) return undefined;
  return detailTypePriority.find((type) => new RegExp(`\\b${type}\\b`, "i").test(typeLine));
}

function entryDetail(entry: DeckEntry, fact: EntryFact | undefined, owned?: number): string {
  const parts: string[] = [];
  const type = detailType(fact);
  if (type !== "Land" && fact?.manaValue.state === "known" && typeof fact.manaValue.value === "number")
    parts.push(`${fact.manaValue.value} mana`);
  if (type) parts.push(type);
  if (owned !== undefined) parts.push(`own ${owned}`);
  return parts.join(" · ");
}

function chatCardForEntry(
  entry: DeckEntry,
  fact: EntryFact | undefined,
  options: { owned?: number; price?: string } = {},
): ChatCard {
  const card: ChatCard = {
    oracleId: entry.identity.state === "known" ? entry.identity.oracleId : "",
    name: fact?.displayName ?? entry.name,
    detail: entryDetail(entry, fact, options.owned),
    quantity: entry.quantity,
  };
  if (entry.printing.state === "printing") {
    card.printingId = entry.printing.printingId;
    if (entry.printing.finish.state === "exact") card.finish = entry.printing.finish.value;
  }
  if (options.price !== undefined) card.price = options.price;
  return card;
}

function orderDeckEntries(entries: readonly DeckEntry[], factsByEntry: ReadonlyMap<string, EntryFact>): DeckEntry[] {
  return [...entries].sort(
    (left, right) =>
      boardOrder[left.board] - boardOrder[right.board] || compareDeckEntries(left, right, "name", "asc", factsByEntry),
  );
}

function factsMap(facts: readonly EntryFact[]): Map<string, EntryFact> {
  return new Map(facts.map((fact) => [fact.entryId, fact]));
}

function cardsBlock(
  entries: readonly DeckEntry[],
  factsByEntry: ReadonlyMap<string, EntryFact>,
  limit: number,
): ChatBlock {
  const shown = entries.slice(0, limit).map((entry) => chatCardForEntry(entry, factsByEntry.get(entry.entryId)));
  return { kind: "cards", cards: shown, more: Math.max(0, entries.length - shown.length) };
}

function sizeSentence(entries: readonly DeckEntry[]): string {
  const playable = entries.filter(isDeckStatsEntry);
  const commanderQuantity = playable
    .filter((entry) => entry.board === "commander")
    .reduce((total, entry) => total + entry.quantity, 0);
  const playableQuantity = playable.reduce((total, entry) => total + entry.quantity, 0);
  if (commanderQuantity === 0) return `${playableQuantity} cards.`;
  const others = playableQuantity - commanderQuantity;
  const commanderText = commanderQuantity === 1 ? "the commander" : `${commanderQuantity} commanders`;
  return `${others} cards plus ${commanderText}.`;
}

function sortedEntriesWithFacts(
  entries: readonly DeckEntry[],
  facts: readonly EntryFact[],
): [DeckEntry[], Map<string, EntryFact>] {
  const byEntry = factsMap(facts);
  return [orderDeckEntries(entries, byEntry), byEntry];
}

async function readDeckDocument(deckId: string, context: ChatContext): Promise<DeckDocument> {
  const value = await readApiJson(`/api/decks/${encodeURIComponent(deckId)}`, { signal: context.signal });
  return parseWire(deckDocumentResponseSchema, value).document;
}

async function readDeckFacts(
  deckId: string,
  versionId: string,
  context: ChatContext,
): Promise<DeckEntryCatalogFactsResponse> {
  const value = await readApiJson(
    `/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(versionId)}/facts`,
    { signal: context.signal },
  );
  return parseWire(deckEntryCatalogFactsResponseSchema, value);
}

async function readChecks(deckId: string, versionId: string, context: ChatContext) {
  return readApiJson<DeckKitAnalyzeResult>(`/api/decks/${encodeURIComponent(deckId)}/checks`, {
    params: { versionId },
    signal: context.signal,
  });
}

async function readBracket(deckId: string, versionId: string, context: ChatContext) {
  return readApiJson<DeckKitBracketResult>(`/api/decks/${encodeURIComponent(deckId)}/bracket`, {
    params: { versionId },
    signal: context.signal,
  });
}

async function readMana(deckId: string, versionId: string, context: ChatContext) {
  return readApiJson<DeckKitManaResult>(`/api/decks/${encodeURIComponent(deckId)}/mana`, {
    params: { versionId },
    signal: context.signal,
  });
}

async function readProposals(deckId: string, versionId: string, context: ChatContext) {
  return readApiJson<DeckKitProposalsResult>(`/api/decks/${encodeURIComponent(deckId)}/proposals`, {
    params: { versionId },
    signal: context.signal,
  });
}

type BinderItemLike = {
  cardName: string;
  displayName?: string;
  quantity: number;
  condition: string;
  setCode?: string;
  collectorNumber?: string;
  oracleId?: string;
  printingId?: string;
  finish?: Finish;
  comparisonPrice?:
    | { state: "known"; amount: string; currency: string }
    | { state: "unknown"; reason: string }
    | { state: "missing" };
  group?: { quantity: number };
};

type BinderPageLike = {
  displayName?: string;
  totalLots: number;
  totalQuantity: number;
  matchingLots: number;
  matchingCards?: number;
  currentValue: NamedCollectionCurrentValue;
  items: BinderItemLike[];
};

async function readBinderPage(
  collectionId: string | null,
  limit: number,
  context: ChatContext,
): Promise<BinderPageLike> {
  const params = {
    mode: "card",
    sort: DEFAULT_BINDER_SORT.sort,
    direction: DEFAULT_BINDER_SORT.direction,
    limit,
    offset: 0,
  };
  if (collectionId) {
    const value = await readApiJson(`/api/collection/named/collections/${encodeURIComponent(collectionId)}`, {
      params,
      signal: context.signal,
    });
    const page = parseWire(namedCollectionReviewPageSchema, value);
    return {
      displayName: page.displayName,
      totalLots: page.totalLots,
      totalQuantity: page.totalQuantity,
      matchingLots: page.matchingLots,
      ...(page.matchingCards === undefined ? {} : { matchingCards: page.matchingCards }),
      currentValue: page.currentValue,
      items: page.items,
    };
  }
  // The legacy Main alias has no shared response schema; CollectionScreen reads it with the same typed request.
  const page = await readApiJson<BinderPageLike>("/api/collection", { params, signal: context.signal });
  return page;
}

async function readWishlistDetail(wishlistId: string, context: ChatContext): Promise<WishlistResponse> {
  const value = await readApiJson(`/api/wishlists/${encodeURIComponent(wishlistId)}`, { signal: context.signal });
  return parseWire(wishlistResponseSchema, value);
}

async function readNamedOverview(context: ChatContext) {
  const value = await readApiJson("/api/collection/named/collections", { signal: context.signal });
  return parseWire(namedCollectionOverviewSchema, value);
}

type ResolvedTarget =
  | { ok: true; kind: "deck"; deckId: string }
  | { ok: true; kind: "precon"; preconId: string }
  | { ok: true; kind: "wishlist"; wishlistId: string }
  | { ok: true; kind: "binder"; collectionId: string | null }
  | { ok: false; answer: ChatAnswer };

function messageAnswer(text: string): ChatAnswer {
  return { blocks: [textBlock(text)] };
}

function whichNamedAnswer(kind: "deck" | "wishlist" | "binder", names: readonly string[]): ChatAnswer {
  const shown = names.slice(0, 5);
  const list =
    names.length > 5
      ? `${shown.join(", ")}, or another one`
      : `${shown.slice(0, -1).join(", ")} or ${shown[shown.length - 1]}`;
  return messageAnswer(`Which ${kind} do you mean: ${list}?`);
}

function matchNamed<T>(
  kind: "deck" | "wishlist" | "binder",
  asked: string,
  records: readonly T[],
  nameOf: (record: T) => string,
): { ok: true; record: T } | { ok: false; answer: ChatAnswer } {
  const key = canonicalNamedCollectionNameKey(asked);
  const exact = records.filter((record) => canonicalNamedCollectionNameKey(nameOf(record)) === key);
  if (exact.length > 1) {
    return {
      ok: false,
      answer: messageAnswer(
        `You have ${exact.length === 2 ? "two" : exact.length} ${kind}s called ${asked}. Open the one you mean.`,
      ),
    };
  }
  if (exact.length === 1) return { ok: true, record: exact[0]! };
  const askedWords = key.split(" ").filter(Boolean);
  const partial =
    askedWords.length > 0 && askedWords.every((word) => word.length >= 3)
      ? records.filter((record) => {
          const words = canonicalNamedCollectionNameKey(nameOf(record)).split(" ").filter(Boolean);
          return askedWords.every((word) => words.some((candidate) => candidate.startsWith(word)));
        })
      : [];
  if (partial.length === 1) return { ok: true, record: partial[0]! };
  if (partial.length > 1) return { ok: false, answer: whichNamedAnswer(kind, partial.map(nameOf)) };
  return {
    ok: false,
    answer: { ...messageAnswer(`I can't find a ${kind} called ${asked}.`), foundNothing: true },
  };
}

async function noOpenTarget(kind: "deck" | "wishlist" | "binder", context: ChatContext): Promise<ChatAnswer> {
  if (kind === "wishlist") return messageAnswer("Open a wishlist first, or name one.");
  if (kind === "binder") return messageAnswer("Open a binder first, or name one.");
  const value = await readApiJson("/api/decks", { signal: context.signal });
  const decks = parseWire(deckListResponseSchema, value).decks;
  const example = decks[0]?.title;
  return messageAnswer(
    example ? `Open a deck first, or name one: “how many lands in ${example}?”` : "Open a deck first, or name one.",
  );
}

export async function resolveTarget(of: ChatTarget, context: ChatContext): Promise<ResolvedTarget> {
  if (of.kind === "open") {
    const place = context.place;
    if (!place) return { ok: false, answer: await noOpenTarget("deck", context) };
    if (place.kind === "deck") return { ok: true, kind: "deck", deckId: place.deckId };
    if (place.kind === "precon") return { ok: true, kind: "precon", preconId: place.preconId };
    if (place.kind === "wishlist") return { ok: true, kind: "wishlist", wishlistId: place.wishlistId };
    return { ok: true, kind: "binder", collectionId: place.collectionId };
  }
  if (of.name === null) {
    const place = context.place;
    if (of.kind === "deck") {
      if (place?.kind === "deck") return { ok: true, kind: "deck", deckId: place.deckId };
      if (place?.kind === "precon") return { ok: true, kind: "precon", preconId: place.preconId };
    }
    if (of.kind === "wishlist" && place?.kind === "wishlist")
      return { ok: true, kind: "wishlist", wishlistId: place.wishlistId };
    if (of.kind === "binder" && place?.kind === "binder")
      return { ok: true, kind: "binder", collectionId: place.collectionId };
    return { ok: false, answer: await noOpenTarget(of.kind, context) };
  }
  if (of.kind === "deck") {
    const value = await readApiJson("/api/decks", { signal: context.signal });
    const found = matchNamed("deck", of.name, parseWire(deckListResponseSchema, value).decks, (deck) => deck.title);
    if (!found.ok) return found;
    return { ok: true, kind: "deck", deckId: found.record.deckId };
  }
  if (of.kind === "wishlist") {
    const value = await readApiJson("/api/wishlists", { signal: context.signal });
    const found = matchNamed(
      "wishlist",
      of.name,
      parseWire(wishlistListResponseSchema, value).wishlists,
      (wishlist) => wishlist.name,
    );
    if (!found.ok) return found;
    return { ok: true, kind: "wishlist", wishlistId: found.record.wishlistId };
  }
  const overview = await readNamedOverview(context);
  const binders = overview.state === "available" ? overview.collections : [];
  const found = matchNamed("binder", of.name, binders, (binder) => binder.displayName);
  if (!found.ok) return found;
  return { ok: true, kind: "binder", collectionId: found.record.collectionId };
}

function withUnsaved(answer: ChatAnswer, resolved: ResolvedTarget, context: ChatContext): ChatAnswer {
  if (!resolved.ok || resolved.kind !== "deck") return answer;
  const place = context.place;
  if (place?.kind !== "deck" || place.deckId !== resolved.deckId || !place.unsaved) return answer;
  return { ...answer, blocks: [...answer.blocks, textBlock("Your unsaved changes aren't counted yet.")] };
}

function countSentence(about: DeckFactKind, count: number): string {
  switch (about) {
    case "lands":
      return `${count} ${count === 1 ? "land" : "lands"}.`;
    case "ramp":
      return `${count} ramp ${count === 1 ? "card" : "cards"}.`;
    case "draw":
      return `${count} draw ${count === 1 ? "card" : "cards"}.`;
    case "removal":
      return `${count} removal ${count === 1 ? "card" : "cards"}.`;
    case "wipes":
      return `${count} board ${count === 1 ? "wipe" : "wipes"}.`;
    default:
      return `${count}.`;
  }
}

function formatMetricNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, "");
}

function metricGoal(
  metric: DeckKitPreconMetric,
  averageMv: number | undefined,
): { min?: number; max?: number } | undefined {
  const target = metric.target?.trim();
  if (!target) return undefined;
  const range =
    /^(\d+(?:\.\d+)?)[–-](\d+(?:\.\d+)?)\s*\((\d+(?:\.\d+)?)\s+with average MV under\s+(\d+(?:\.\d+)?)\)$/.exec(target);
  if (range) {
    const [, min = "", max = "", lowCurveMin = "", threshold = ""] = range;
    const below = averageMv !== undefined && averageMv < Number(threshold);
    return { min: Number(below ? lowCurveMin : min), max: Number(max) };
  }
  const minimumWithCurve = /^≥\s*(\d+(?:\.\d+)?)\s*\((\d+(?:\.\d+)?)\s+with average MV under\s+(\d+(?:\.\d+)?)\)$/.exec(
    target,
  );
  if (minimumWithCurve) {
    const [, min = "", lowCurveMin = "", threshold = ""] = minimumWithCurve;
    const below = averageMv !== undefined && averageMv < Number(threshold);
    return { min: Number(below ? lowCurveMin : min) };
  }
  const minimum = /^≥\s*(\d+(?:\.\d+)?)$/.exec(target);
  if (minimum) return { min: Number(minimum[1]) };
  const maximum = /^≤\s*(\d+(?:\.\d+)?)$/.exec(target);
  if (maximum) return { max: Number(maximum[1]) };
  return undefined;
}

function averageManaValueOf(metrics: readonly DeckKitPreconMetric[]): number | undefined {
  const metric = metrics.find((candidate) => candidate.key === "nonlandAverageMv");
  return metric && (metric.status === "pass" || metric.status === "fail") && typeof metric.value === "number"
    ? metric.value
    : undefined;
}

function metricValue(metric: DeckKitPreconMetric | undefined): number | undefined {
  return metric && typeof metric.value === "number" ? metric.value : undefined;
}

function landsAnswer(entries: readonly DeckEntry[], facts: readonly EntryFact[]): ChatAnswer {
  const [ordered, byEntry] = sortedEntriesWithFacts(entries, facts);
  const stats = computeDeckStats(ordered, byEntry);
  if (stats.total === 0 || stats.unknown > 0) return messageAnswer("I can't tell that for this deck.");
  const landEntries = ordered.filter((entry) =>
    deckEntryMatchesStatFocus(entry, byEntry.get(entry.entryId), { kind: "type", value: "Land" }),
  );
  const blocks: ChatBlock[] = [textBlock(`${stats.types.Land} ${stats.types.Land === 1 ? "land" : "lands"}.`)];
  if (landEntries.length > 0) blocks.push(cardsBlock(landEntries, byEntry, cardsLimit));
  return { blocks };
}

function listAnswer(
  entries: readonly DeckEntry[],
  facts: readonly EntryFact[],
  link: { label: string; hash: string },
): ChatAnswer {
  const [ordered, byEntry] = sortedEntriesWithFacts(entries, facts);
  return {
    blocks: [cardsBlock(ordered, byEntry, cardsLimit), { kind: "link", label: link.label, hash: link.hash }],
  };
}

async function deckFactsAnswer(intent: FactsIntent, deckId: string, context: ChatContext): Promise<ChatAnswer> {
  const document = await readDeckDocument(deckId, context);
  const versionId = document.version.versionId;
  const entries = document.version.entries;
  switch (intent.about) {
    case "size":
      return messageAnswer(sizeSentence(entries));
    case "list": {
      const factsResponse = await readDeckFacts(deckId, versionId, context);
      return listAnswer(entries, factsResponse.facts, { label: "Open deck", hash: deckHash(deckId) });
    }
    case "lands": {
      const factsResponse = await readDeckFacts(deckId, versionId, context);
      return landsAnswer(entries, factsResponse.facts);
    }
    case "ramp":
    case "draw":
    case "removal":
    case "wipes": {
      const checks = await readChecks(deckId, versionId, context);
      if (checks.status !== "ok") return messageAnswer("I can't tell that for this deck.");
      const metrics = checks.analysis.precon.metrics;
      const metric = metrics.find((candidate) => candidate.key === intent.about);
      const value = metricValue(metric);
      if (!metric || value === undefined) return messageAnswer("I can't tell that for this deck.");
      const sentence = countSentence(intent.about, value);
      const goal = metricGoal(metric, averageManaValueOf(metrics));
      return messageAnswer(
        goal?.min === undefined ? sentence : `${sentence} You want about ${formatMetricNumber(goal.min)}.`,
      );
    }
    case "legality": {
      const value = await readApiJson(deckValidationUrl(deckId, versionId), { signal: context.signal });
      const response = parseWire(storedDeckValidationResponseSchema, value);
      if (response.state === "not-validated") return messageAnswer("I can't tell that for this deck.");
      const checked = assertValidationResponseTarget(response, deckId, versionId);
      if (checked.state !== "evaluated") return messageAnswer("I can't tell that for this deck.");
      const result = checked.result;
      if (result.state === "valid") return messageAnswer("Legal in Commander.");
      if (result.state === "invalid") {
        const reasons = validationReasons(result.state, result.issues);
        return messageAnswer(`Not legal in Commander: ${reasons.join(" ")}`);
      }
      if (result.state === "in-progress")
        return messageAnswer(validationReasons(result.state, result.issues).join(" "));
      return messageAnswer("I can't tell that for this deck.");
    }
    case "bracket": {
      const result = await readBracket(deckId, versionId, context);
      if (result.status !== "ok") return messageAnswer("I can't tell that for this deck.");
      const bracket = result.bracket;
      const firm = bracket.firm;
      const label = firm ? `Bracket ${firm.bracket}.` : bracket.text ? `Bracket ${bracket.text}.` : "";
      if (!label) return messageAnswer("I can't tell that for this deck.");
      return messageAnswer([label, bracket.why?.[0]].filter(Boolean).join(" "));
    }
    case "mana": {
      const result = await readMana(deckId, versionId, context);
      if (result.status !== "ok") return messageAnswer("I can't tell that for this deck.");
      const { ledger } = result;
      if (ledger.unknownNames.length > 0 || ledger.unclassifiedSources.length > 0)
        return messageAnswer("I can't tell that for this deck.");
      const colors = MANA_ORDER.filter(
        (color): color is DeckKitManaColor => color !== "C" && Boolean(ledger.colors[color]),
      );
      if (colors.length === 0) return messageAnswer("I can't tell that for this deck.");
      const rows: ChatTableRow[] = colors.map((color) => {
        const bucket = ledger.colors[color]!;
        const sources = bucket.landSources + bucket.early.reduce((total, card) => total + card.quantity, 0);
        const turns = Object.values(ledger.by_cast_turn[color] ?? {});
        const checked = turns.reduce((total, demand) => total + demand.checked, 0);
        const onTime = turns.reduce((total, demand) => total + demand.on_time, 0);
        const note = `${sources} ${sources === 1 ? "source" : "sources"}${checked > 0 ? ` · ${onTime} of ${checked} on time` : ""}`;
        return { label: MANA_COLOR_NAMES[color], value: note };
      });
      return { blocks: [{ kind: "table", caption: "Mana", rows }] };
    }
    case "needs": {
      const checks = await readChecks(deckId, versionId, context);
      if (checks.status !== "ok") return messageAnswer("I can't tell that for this deck.");
      const metrics = checks.analysis.precon.metrics;
      const averageMv = averageManaValueOf(metrics);
      const rows: ChatTableRow[] = [];
      let unknown = false;
      for (const metric of metrics) {
        if (metric.key === "tappedFirstThree") continue;
        if (metric.value === null || metric.status === "unknown") unknown = true;
        const value = metricValue(metric);
        if (value === undefined) continue;
        const goal = metricGoal(metric, averageMv);
        if (!goal) continue;
        if (!roleMetricKeys.has(metric.key) && metric.status !== "fail") continue;
        const belowMin = goal.min !== undefined && value < goal.min;
        const aboveMax = goal.max !== undefined && value > goal.max;
        if (!belowMin && !aboveMax) continue;
        const label = metricLabels[metric.key] ?? metric.label;
        if (belowMin && goal.min !== undefined) {
          rows.push({
            label,
            value: `${formatMetricNumber(value)} of ${formatMetricNumber(goal.min)}`,
          });
        } else if (aboveMax && goal.max !== undefined) {
          rows.push({
            label,
            value: `${formatMetricNumber(value)}, at most ${formatMetricNumber(goal.max)}`,
          });
        }
      }
      if (rows.length > 0) return { blocks: [{ kind: "table", caption: "What it still needs", rows }] };
      if (unknown) return messageAnswer("I can't tell that for this deck.");
      return messageAnswer("It meets all its targets.");
    }
    case "upgrades": {
      const result = await readProposals(deckId, versionId, context);
      if (result.status !== "ok") return messageAnswer("I can't tell that for this deck.");
      if (result.proposals.length === 0) return messageAnswer("I have no swap to suggest right now.");
      // Several proposals can replace the same card; one idea per card is enough here.
      const ideas = result.proposals.filter(
        (proposal, index, all) => all.findIndex((other) => other.cut.name === proposal.cut.name) === index,
      );
      const rows: ChatTableRow[] = ideas.slice(0, 5).map((proposal) => {
        const price = proposal.add.priceUsd === null ? "" : formatMoney(proposal.add.priceUsd, "USD");
        const card: ChatCard = {
          oracleId: proposal.add.oracleId ?? "",
          name: proposal.add.name,
          detail: "",
          ...(proposal.add.printingId ? { printingId: proposal.add.printingId } : {}),
          ...(price ? { price } : {}),
        };
        return { label: `Swap ${proposal.cut.name} for ${proposal.add.name}`, value: price, card };
      });
      const blocks: ChatBlock[] = [{ kind: "table", caption: "Untested ideas", rows }];
      const why = ideas.length === 1 ? ideas[0]!.reasonSummary : null;
      if (why) blocks.push(textBlock(why));
      return { blocks };
    }
  }
}

async function preconFactsAnswer(intent: FactsIntent, preconId: string, context: ChatContext): Promise<ChatAnswer> {
  if (intent.about !== "size" && intent.about !== "list" && intent.about !== "lands")
    return messageAnswer("Add this precon to your decks first.");
  const response = await readApiJson<PreconFactsResponse>(`/api/precons/${encodeURIComponent(preconId)}/facts`, {
    signal: context.signal,
  });
  if (intent.about === "size") return messageAnswer(sizeSentence(response.entries));
  if (intent.about === "lands") return landsAnswer(response.entries, response.facts);
  return listAnswer(response.entries, response.facts, {
    label: "Open deck",
    hash: preconExploreHash(preconId),
  });
}

function wishlistCards(response: WishlistResponse, limit: number): ChatBlock {
  const entries = response.items.map(wishlistDeckEntry);
  const byEntry = factsMap(response.facts);
  const ordered = [...entries].sort((left, right) => compareDeckEntries(left, right, "name", "asc", byEntry));
  const shown = ordered.slice(0, limit).map((entry) => {
    const fact = byEntry.get(entry.entryId);
    const owned = entry.identity.state === "known" ? response.owned[entry.identity.oracleId] : undefined;
    return chatCardForEntry(entry, fact, owned === undefined ? {} : { owned });
  });
  return { kind: "cards", cards: shown, more: Math.max(0, ordered.length - shown.length) };
}

async function wishlistFactsAnswer(intent: FactsIntent, wishlistId: string, context: ChatContext): Promise<ChatAnswer> {
  if (intent.about !== "size" && intent.about !== "list") return messageAnswer("That only works for a deck.");
  const response = await readWishlistDetail(wishlistId, context);
  if (intent.about === "size")
    return messageAnswer(
      `${response.copies.toLocaleString("en-US")} ${response.copies === 1 ? "card" : "cards"} in ${response.name}.`,
    );
  return {
    blocks: [
      wishlistCards(response, cardsLimit),
      { kind: "link", label: "Open wishlist", hash: wishlistHash(wishlistId) },
    ],
  };
}

function binderDetail(item: BinderItemLike): string {
  const parts = [formatCondition(item.condition)];
  const set = [item.setCode?.toUpperCase(), item.collectorNumber].filter(Boolean).join(" ");
  if (set) parts.push(set);
  return parts.join(" · ");
}

function binderCard(item: BinderItemLike): ChatCard {
  const quantity = item.group?.quantity ?? item.quantity;
  const card: ChatCard = {
    oracleId: item.oracleId ?? "",
    name: item.displayName ?? item.cardName,
    detail: binderDetail(item),
    quantity,
  };
  if (item.printingId) card.printingId = item.printingId;
  if (item.finish) card.finish = item.finish;
  if (item.comparisonPrice?.state === "known")
    card.price = formatMoney(item.comparisonPrice.amount, item.comparisonPrice.currency);
  return card;
}

async function binderFactsAnswer(
  intent: FactsIntent,
  collectionId: string | null,
  context: ChatContext,
): Promise<ChatAnswer> {
  if (intent.about !== "size" && intent.about !== "list") return messageAnswer("That only works for a deck.");
  if (intent.about === "size") {
    const page = await readBinderPage(collectionId, 1, context);
    const name = page.displayName ?? "your collection";
    return messageAnswer(
      `${page.totalQuantity.toLocaleString("en-US")} ${page.totalQuantity === 1 ? "card" : "cards"} in ${name}.`,
    );
  }
  const page = await readBinderPage(collectionId, cardsLimit, context);
  const total = page.matchingCards ?? page.matchingLots;
  return {
    blocks: [
      { kind: "cards", cards: page.items.map(binderCard), more: Math.max(0, total - page.items.length) },
      {
        kind: "link",
        label: "Open binder",
        hash: collectionId ? namedCollectionHash(collectionId) : collectionMainHash(),
      },
    ],
  };
}

/** Explicit ownership questions always refer to the collection, even inside a deck. */
export async function ownedSizeAnswer(context: ChatContext): Promise<ChatAnswer> {
  const overview = await readNamedOverview(context);
  if (overview.state !== "available") return messageAnswer("I can't tell how many cards you own right now.");
  const binders = overview.collections;
  if (binders.length === 0) return messageAnswer("You have no binders yet.");
  const total = binders.reduce((sum, binder) => sum + binder.totalQuantity, 0);
  return messageAnswer(
    `${total.toLocaleString("en-US")} ${total === 1 ? "card" : "cards"} in your ${binders.length === 1 ? "binder" : `${binders.length.toLocaleString("en-US")} binders`}.`,
  );
}

function missingNamesText(names: readonly string[]): string {
  const unique = [...new Set(names)];
  return `No price for ${unique.join(", ")}.`;
}

function deckCardsPriceAnswer(document: DeckDocument, factsResponse: DeckEntryCatalogFactsResponse): ChatAnswer {
  const { priceSummary, entryPrices, facts } = factsResponse;
  if (priceSummary.state === "unavailable") return messageAnswer("None of these cards has a current price.");
  if (!entryPrices) return messageAnswer("I can't tell that for this deck.");
  const byEntry = factsMap(facts);
  const entriesById = new Map(document.version.entries.map((entry) => [entry.entryId, entry] as const));
  const priced = entryPrices.flatMap(({ entryId, amount }) => {
    if (amount === null) return [];
    const entry = entriesById.get(entryId);
    if (!entry) return [];
    const units = amountUnits(amount) * BigInt(entry.quantity);
    return [{ entry, fact: byEntry.get(entryId), quantity: entry.quantity, units }];
  });
  priced.sort((left, right) =>
    left.units === right.units
      ? left.entry.name.localeCompare(right.entry.name, "en-US", { sensitivity: "base" }) ||
        left.entry.entryId.localeCompare(right.entry.entryId)
      : left.units > right.units
        ? -1
        : 1,
  );
  const top = priced.slice(0, priceCardsLimit);
  const rows: ChatTableRow[] = top.map(({ entry, fact, quantity, units }) => ({
    label: `${quantity} × ${fact?.displayName ?? entry.name}`,
    value: moneyText(amountText(units), "USD"),
  }));
  const blocks: ChatBlock[] = [{ kind: "table", caption: "What this deck costs", rows }];
  const shownQuantity = top.reduce((total, card) => total + card.quantity, 0);
  const topUnits = top.reduce((total, card) => total + card.units, 0n);
  const totalUnits = amountUnits(priceSummary.amount);
  const remainingQuantity = Math.max(0, priceSummary.pricedQuantity - shownQuantity);
  const remainingUnits = totalUnits > topUnits ? totalUnits - topUnits : 0n;
  if (remainingQuantity > 0)
    blocks.push(
      textBlock(
        `And ${remainingQuantity} more ${remainingQuantity === 1 ? "card" : "cards"} for ${moneyText(amountText(remainingUnits), "USD")}.`,
      ),
    );
  if (priceSummary.state === "partial")
    blocks.push(textBlock(missingNamesText(priceSummary.unpriced.map((entry) => entry.name))));
  return { blocks };
}

async function deckPriceAnswer(intent: PriceIntent, deckId: string, context: ChatContext): Promise<ChatAnswer> {
  const document = await readDeckDocument(deckId, context);
  const versionId = document.version.versionId;
  const factsResponse = await readDeckFacts(deckId, versionId, context);
  const { priceSummary, entryPrices, facts } = factsResponse;
  if (intent.view === "missing") {
    if (priceSummary.state === "unavailable") return messageAnswer("None of these cards has a current price.");
    if (priceSummary.state === "complete") return messageAnswer("Every card has a price.");
    return messageAnswer(missingNamesText(priceSummary.unpriced.map((entry) => entry.name)));
  }
  if (intent.view === "cards") return deckCardsPriceAnswer(document, factsResponse);
  if (priceSummary.state === "unavailable") return messageAnswer("None of these cards has a current price.");
  const totalLabel =
    priceSummary.state === "partial"
      ? `Total for the ${priceSummary.pricedQuantity} of ${priceSummary.totalQuantity} cards with a price`
      : "Total";
  const total = { label: totalLabel, value: moneyText(priceSummary.amount, priceSummary.currency) };
  if (!entryPrices) {
    return { blocks: [{ kind: "table", caption: "What this deck costs", rows: [], total }] };
  }
  const byEntry = factsMap(facts);
  const entriesById = new Map(document.version.entries.map((entry) => [entry.entryId, entry] as const));
  const totals = new Map<string, bigint>();
  for (const { entryId, amount } of entryPrices) {
    if (amount === null) continue;
    const entry = entriesById.get(entryId);
    if (!entry) continue;
    const type = pricedType(byEntry.get(entryId));
    totals.set(type, (totals.get(type) ?? 0n) + amountUnits(amount) * BigInt(entry.quantity));
  }
  const totalUnits = amountUnits(priceSummary.amount);
  const rows: ChatTableRow[] = [...totals.entries()]
    .filter(([, units]) => units > 0n)
    .sort(([leftLabel, left], [rightLabel, right]) =>
      left === right ? leftLabel.localeCompare(rightLabel) : left > right ? -1 : 1,
    )
    .map(([label, units]) => ({
      label,
      value: moneyText(amountText(units), "USD"),
      share: totalUnits > 0n ? Number(units) / Number(totalUnits) : 0,
    }));
  const blocks: ChatBlock[] = [{ kind: "table", caption: "What this deck costs", rows, total }];
  if (priceSummary.state === "partial") {
    blocks.push({
      kind: "choices",
      choices: [{ label: "Which have no price?", intent: { ...intent, view: "missing" } }],
    });
  }
  return { blocks };
}

async function wishlistCardsPriceAnswer(response: WishlistResponse, context: ChatContext): Promise<ChatAnswer> {
  // shortcut: one request per card, add prices to the wishlist response if long lists need this.
  if (response.items.length > wishlistPriceLimit)
    return messageAnswer(`I can only compare prices for up to ${wishlistPriceLimit} cards.`);
  const loaded = await Promise.all(
    response.items.map(async (item) => {
      const found = await loadChatCard(item.oracleId, context.signal, {
        name: item.name,
        ...(item.printingId ? { printingId: item.printingId } : {}),
        ...(item.finish ? { finish: item.finish } : {}),
      });
      return found?.amount
        ? [{ card: { ...found.card, quantity: item.quantity }, units: amountUnits(found.amount) }]
        : [];
    }),
  );
  const priced = loaded
    .flat()
    .sort((left, right) => (left.units === right.units ? 0 : left.units > right.units ? -1 : 1));
  if (priced.length === 0) return messageAnswer("None of these cards has a current price.");
  const cards = priced.slice(0, cardsLimit).map(({ card }) => card);
  return { blocks: [{ kind: "cards", cards, more: priced.length - cards.length }] };
}

async function wishlistPriceAnswer(intent: PriceIntent, wishlistId: string, context: ChatContext): Promise<ChatAnswer> {
  const response = await readWishlistDetail(wishlistId, context);
  if (intent.view === "cards") return wishlistCardsPriceAnswer(response, context);
  if (intent.view === "missing") {
    if (response.value.unknownPrices === 0) return messageAnswer("Every card has a price.");
    if (response.value.amount === null) return messageAnswer(missingNamesText(response.items.map((item) => item.name)));
    const missing = response.value.unknownPrices;
    return messageAnswer(`${missing} ${missing === 1 ? "card has" : "cards have"} no price.`);
  }
  if (response.value.amount === null) return messageAnswer("None of these cards has a current price.");
  const blocks: ChatBlock[] = [
    {
      kind: "table",
      caption: "What this wishlist costs",
      rows: [],
      total: { label: "Total", value: moneyText(response.value.amount, response.value.currency) },
    },
  ];
  if (response.value.unknownPrices > 0) {
    const missing = response.value.unknownPrices;
    blocks.push(textBlock(`${missing} ${missing === 1 ? "card has" : "cards have"} no price.`));
  }
  return { blocks };
}

async function binderPriceAnswer(
  intent: PriceIntent,
  collectionId: string | null,
  context: ChatContext,
): Promise<ChatAnswer> {
  if (intent.view === "cards" || intent.view === "missing")
    return messageAnswer("Open the binder and sort by price to see that.");
  const page = await readBinderPage(collectionId, 1, context);
  const value = page.currentValue;
  if (value.state === "unknown") {
    if (value.pricedQuantity === 0) return messageAnswer("None of these cards has a current price.");
    return messageAnswer("I can't tell that for this binder.");
  }
  const blocks: ChatBlock[] = [
    {
      kind: "table",
      caption: "What this binder costs",
      rows: [],
      total: { label: "Total", value: moneyText(value.amount, value.currency) },
    },
  ];
  const missing = Math.max(0, page.totalQuantity - value.pricedQuantity);
  if (missing > 0)
    blocks.push(textBlock(`${missing.toLocaleString("en-US")} ${missing === 1 ? "card has" : "cards have"} no price.`));
  return { blocks };
}

async function preconPriceAnswer(intent: PriceIntent, preconId: string, context: ChatContext): Promise<ChatAnswer> {
  if (intent.view !== "total") return messageAnswer("Add this precon to your decks first.");
  const detail = await readApiJson<PreconDetail>(`/api/precons/${encodeURIComponent(preconId)}`, {
    signal: context.signal,
  });
  if (detail.marketPriceUsd === undefined) return messageAnswer("I can't tell that for this deck.");
  return {
    blocks: [
      {
        kind: "table",
        caption: "What this deck costs",
        rows: [],
        total: { label: "Total", value: moneyText(String(detail.marketPriceUsd), "USD") },
      },
    ],
  };
}

export async function answerFacts(
  intent: Extract<ChatIntent, { kind: "facts" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  if (intent.about === "size" && intent.of.kind === "open" && !context.place) return ownedSizeAnswer(context);
  const resolved = await resolveTarget(intent.of, context);
  if (!resolved.ok) return resolved.answer;
  if (resolved.kind === "wishlist") return wishlistFactsAnswer(intent, resolved.wishlistId, context);
  if (resolved.kind === "binder") return binderFactsAnswer(intent, resolved.collectionId, context);
  if (resolved.kind === "precon") return preconFactsAnswer(intent, resolved.preconId, context);
  return withUnsaved(await deckFactsAnswer(intent, resolved.deckId, context), resolved, context);
}

export async function answerPrice(
  intent: Extract<ChatIntent, { kind: "price" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  const resolved = await resolveTarget(intent.of, context);
  if (!resolved.ok) return resolved.answer;
  if (resolved.kind === "wishlist") return wishlistPriceAnswer(intent, resolved.wishlistId, context);
  if (resolved.kind === "binder") return binderPriceAnswer(intent, resolved.collectionId, context);
  if (resolved.kind === "precon") return preconPriceAnswer(intent, resolved.preconId, context);
  return withUnsaved(await deckPriceAnswer(intent, resolved.deckId, context), resolved, context);
}
