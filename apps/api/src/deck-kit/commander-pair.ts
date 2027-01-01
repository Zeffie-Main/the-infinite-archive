import type { KitCard } from "../../../../packages/deck-kit/lib/data.mjs";
import {
  cardNames,
  commandersMayPair,
  isRequestCommander,
  normalizeName,
  resolveDeckTextThemeTerm,
} from "../../../../packages/deck-kit/lib/deck-request.mjs";
import { isGivenName, REFUSES } from "./respell-request.js";

export type TwoCommanderOutcome =
  | { kind: "rewrite"; text: string }
  | { kind: "question"; message: string; choices: { label: string; text: string }[] }
  | null;

export function mostPlayedFirst(left: KitCard, right: KitCard): number {
  const [leftRank, rightRank] = [
    left.edhrec_rank || Number.MAX_SAFE_INTEGER,
    right.edhrec_rank || Number.MAX_SAFE_INTEGER,
  ];
  return leftRank - rightRank || (left.name < right.name ? -1 : 1);
}

interface Token {
  type: "word" | "quoted" | "joiner";
  text: string;
  start: number;
  end: number;
  closed?: boolean;
  lower?: string;
}

const JOINER_WORDS = new Set(["and", "with"]);
const LEAD_WORDS = new Set(["around", "with", "for"]);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      let closed = false;
      while (end < text.length) {
        if (text[end] === "\\" && text[end + 1] === '"') {
          end += 2;
          continue;
        }
        if (text[end] === '"') {
          closed = true;
          break;
        }
        end += 1;
      }
      const content = text.slice(index + 1, closed ? end : text.length).replace(/\\"/g, '"');
      const endPos = closed ? end + 1 : text.length;
      tokens.push({ type: "quoted", text: content, start: index, end: endPos, closed });
      index = endPos;
      continue;
    }
    if (char === "/" && text[index + 1] === "/") {
      tokens.push({ type: "joiner", text: "//", start: index, end: index + 2, lower: "//" });
      index += 2;
      continue;
    }
    if (char === "&" || char === "+") {
      tokens.push({ type: "joiner", text: char, start: index, end: index + 1, lower: char });
      index += 1;
      continue;
    }
    let end = index;
    while (end < text.length) {
      const next = text[end]!;
      if (/\s/.test(next) || next === '"' || next === "&" || next === "+") break;
      if (next === "/" && text[end + 1] === "/") break;
      end += 1;
    }
    const raw = text.slice(index, end);
    index = end;
    if (/^[,.;:!?]+$/.test(raw)) continue;
    const lower = raw.toLowerCase().replace(/[.,;:!?]+$/, "");
    if (JOINER_WORDS.has(lower)) {
      tokens.push({ type: "joiner", text: lower, start: end - raw.length, end, lower });
      continue;
    }
    tokens.push({ type: "word", text: raw, start: end - raw.length, end, lower, closed: true });
  }
  return tokens;
}

function runValue(source: string, slice: Token[]): string {
  if (slice.length === 1 && slice[0]!.type === "quoted") return slice[0]!.text;
  if (slice.some((token) => token.type === "quoted")) return slice.map((token) => token.text).join(" ");
  return source.slice(slice[0]!.start, slice[slice.length - 1]!.end);
}

function cleanRun(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:!?]+/, "")
    .replace(/[\s,.;:!?]+$/, "");
}

function startsAtBoundary(nameLower: string, runLower: string): boolean {
  if (!nameLower.startsWith(runLower)) return false;
  const next = nameLower.charAt(runLower.length);
  return !next || !/[\p{L}\p{N}_'’\-]/u.test(next);
}

interface QualifiedName {
  raw: string;
  normalized: string;
  lower: string;
}

interface QualifiedCard {
  card: KitCard;
  commander: boolean;
  names: QualifiedName[];
}

interface PairCache {
  qualified: QualifiedCard[];
  loose: Map<string, KitCard[]>;
  given: Map<string, KitCard[]>;
  givenCapital: Map<string, KitCard[]>;
}

const caches = new WeakMap<readonly KitCard[], PairCache>();

function getCache(cards: readonly KitCard[]): PairCache {
  const cached = caches.get(cards);
  if (cached) return cached;
  const qualified: QualifiedCard[] = [];
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card || typeof card.name !== "string") continue;
    const commander = isRequestCommander(card);
    const background = /\bBackground\b/i.test((card as KitCard & { type_line?: string | null }).type_line ?? "");
    if (!commander && !background) continue;
    qualified.push({
      card,
      commander,
      names: cardNames(card).map((name) => ({
        raw: name,
        normalized: normalizeName(name),
        lower: name.toLowerCase(),
      })),
    });
  }
  const cache: PairCache = {
    qualified,
    loose: new Map(),
    given: new Map(),
    givenCapital: new Map(),
  };
  caches.set(cards, cache);
  return cache;
}

function uniqueCards(cards: KitCard[]): KitCard[] {
  const seen = new Set<string>();
  const result: KitCard[] = [];
  for (const card of cards) {
    const key = typeof card.oracle_id === "string" && card.oracle_id ? card.oracle_id : card.name;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(card);
  }
  return result;
}

function exactCards(cleaned: string, cache: PairCache): KitCard[] {
  const wanted = normalizeName(cleaned);
  return uniqueCards(
    cache.qualified.filter(({ names }) => names.some((name) => name.normalized === wanted)).map(({ card }) => card),
  );
}

function givenCards(run: string, cache: PairCache, requireCapital: boolean): KitCard[] {
  const cleaned = cleanRun(run);
  if (!cleaned) return [];
  const map = requireCapital ? cache.givenCapital : cache.given;
  const cached = map.get(cleaned);
  if (cached) return cached;
  let result = exactCards(cleaned, cache);
  if (!result.length && (!requireCapital || /^\p{Lu}/u.test(cleaned))) {
    const lower = cleaned.toLowerCase();
    result = uniqueCards(
      cache.qualified
        .filter(({ names }) =>
          names.some((name) => startsAtBoundary(name.lower, lower) && isGivenName(cleaned, name.raw)),
        )
        .map(({ card }) => card),
    );
  }
  map.set(cleaned, result);
  return result;
}

function looseCards(run: string, cache: PairCache): KitCard[] {
  const cleaned = cleanRun(run);
  // "the elves" is no start of "The Second Doctor".
  if (!cleaned || /^(?:the|an?)$/i.test(cleaned)) return [];
  const cached = cache.loose.get(cleaned);
  if (cached) return cached;
  const wanted = normalizeName(cleaned);
  const lower = cleaned.toLowerCase();
  const result = uniqueCards(
    cache.qualified
      .filter(({ names }) => names.some((name) => name.normalized === wanted || startsAtBoundary(name.lower, lower)))
      .map(({ card }) => card),
  );
  cache.loose.set(cleaned, result);
  return result;
}

function pairCombos(
  leftCards: KitCard[],
  rightCards: KitCard[],
  cards: readonly KitCard[],
): { left: KitCard; right: KitCard }[] {
  const allowed: { left: KitCard; right: KitCard }[] = [];
  for (const left of leftCards) {
    for (const right of rightCards) {
      if (commandersMayPair(cards, left.name, right.name)) allowed.push({ left, right });
    }
  }
  return allowed;
}

interface Run {
  text: string;
  start: number;
  end: number;
  firstToken: number;
}

function leftRuns(source: string, tokens: Token[], joinerIndex: number): Run[] {
  const runs: Run[] = [];
  const maxLength = Math.min(8, joinerIndex);
  for (let length = 1; length <= maxLength; length += 1) {
    const from = joinerIndex - length;
    const slice = tokens.slice(from, joinerIndex);
    if (slice.some((token) => token.type === "joiner")) break;
    if (length > 1 && slice.some((token) => token.type === "quoted")) break;
    runs.push({
      text: runValue(source, slice),
      start: slice[0]!.start,
      end: slice[slice.length - 1]!.end,
      firstToken: from,
    });
  }
  return runs.reverse();
}

function rightRuns(source: string, tokens: Token[], joinerIndex: number): Run[] {
  const runs: Run[] = [];
  const maxLength = Math.min(8, tokens.length - joinerIndex - 1);
  for (let length = 1; length <= maxLength; length += 1) {
    const to = joinerIndex + 1 + length;
    const slice = tokens.slice(joinerIndex + 1, to);
    if (slice.some((token) => token.type === "joiner")) break;
    if (length > 1 && slice.some((token) => token.type === "quoted")) break;
    runs.push({
      text: runValue(source, slice),
      start: slice[0]!.start,
      end: slice[slice.length - 1]!.end,
      firstToken: joinerIndex + 1,
    });
  }
  return runs.reverse();
}

interface SingleCandidate {
  card: KitCard;
  fullTyped: boolean;
  left: Run;
  right: Run;
}

function singleCardCandidate(leftRunsList: Run[], rightRunsList: Run[], cache: PairCache): SingleCandidate | null {
  const found = new Map<string, { card: KitCard; length: number; fullTyped: boolean; left: Run; right: Run }>();
  for (const left of leftRunsList) {
    for (const right of rightRunsList) {
      const combined = cleanRun(`${left.text} and ${right.text}`);
      if (!combined) continue;
      const wanted = normalizeName(combined);
      const lower = combined.toLowerCase();
      const matches = uniqueCards(
        cache.qualified
          .filter(
            ({ commander, names }) =>
              commander && names.some((name) => name.normalized === wanted || startsAtBoundary(name.lower, lower)),
          )
          .map(({ card }) => card),
      );
      if (matches.length !== 1) continue;
      const card = matches[0]!;
      const fullTyped = cardNames(card).some((name) => normalizeName(name) === wanted);
      const key = typeof card.oracle_id === "string" && card.oracle_id ? card.oracle_id : card.name;
      const previous = found.get(key);
      const length = combined.length;
      if (!previous || length > previous.length || (length === previous.length && fullTyped && !previous.fullTyped)) {
        found.set(key, { card, length, fullTyped, left, right });
      }
    }
  }
  if (found.size !== 1) return null;
  const only = [...found.values()][0]!;
  return { card: only.card, fullTyped: only.fullTyped, left: only.left, right: only.right };
}

const CLAUSE_BOUNDARY =
  /[,;.!?]|(?:^|\s+)(?=(?:but|without|no|not|never|instead|except|avoid|against|beats?|beating|handles?|less|fewer|than|hates?)\b)/gi;

function clauseHolding(text: string, start: number, end: number): string {
  let clauseStart = 0;
  let clauseEnd = text.length;
  CLAUSE_BOUNDARY.lastIndex = 0;
  for (const match of text.matchAll(CLAUSE_BOUNDARY)) {
    const index = match.index ?? 0;
    const boundary = index + match[0].length;
    if (boundary <= start && boundary > clauseStart) clauseStart = boundary;
    else if (boundary > start && boundary < clauseEnd) clauseEnd = boundary;
  }
  return text.slice(clauseStart, clauseEnd);
}

const KEEP_AFTER =
  /^(?:[,.;:!?]|(?:for|under|below|bracket|at|with|in|on|using|only|without|no|not|min|max|maximum|and|or|but|led|headed|of|to|per|budget|from|around|by|about|roughly|prefer|avoid|keep|against)\b)/i;

const OPENING_ONLY =
  /^(?:(?:i\s+want(?:\s+to\s+(?:play|build))?|i['’]d\s+like(?:\s+to\s+(?:play|build))?|give\s+me|make\s+me)(?:\s+(?:a|an|the))?|a|an|the)$/i;

const BUILD_DECK_PREFIX =
  /^(?:(?:please\s+|let['’]s\s+)?(?:build|make|create|brew)(?:\s+(?:me|us))?|give\s+me|i\s+want(?:\s+to\s+(?:play|build))?|i['’]d\s+like(?:\s+to\s+(?:play|build))?)\s+(?:(?:a|an|the)\s+)?(?:[\p{L}\p{N}'’-]+\s+){0,4}deck\s*,?$/iu;

function startsWithTheme(after: string): boolean {
  const words = after.trim().split(/\s+/).slice(0, 3);
  for (let count = words.length; count >= 1; count -= 1) {
    const phrase = words
      .slice(0, count)
      .join(" ")
      .replace(/[,.;:!?]+$/, "");
    if (resolveDeckTextThemeTerm(phrase)) return true;
  }
  return false;
}

function rewriteSentence(text: string, spanStart: number, spanEnd: number, names: string[]): string | null {
  const before = text.slice(0, spanStart);
  const trimmed = before.trim();
  let prefix: string;
  let addedBuild = false;
  if (/^\s*build\s*$/i.test(before)) {
    prefix = before.replace(/\bbuild\b/i, (word) => `${word} a deck`);
    addedBuild = true;
  } else if (trimmed === "") {
    prefix = `${before}build a deck `;
    addedBuild = true;
  } else if (OPENING_ONLY.test(trimmed)) {
    prefix = "build a deck ";
    addedBuild = true;
  } else if (BUILD_DECK_PREFIX.test(trimmed)) {
    prefix = before;
  } else {
    return null;
  }
  const quoted = names.map((name) => `"${name}"`).join(" and ");
  const replacement = `around ${quoted}`;
  let suffix = text.slice(spanEnd);
  if (addedBuild) suffix = suffix.replace(/^\s+deck\b(?=[\s,.;:!?]|$)/i, "");
  const trimmedSuffix = suffix.trimStart();
  if (trimmedSuffix && !KEEP_AFTER.test(trimmedSuffix) && startsWithTheme(trimmedSuffix)) {
    suffix = ` with ${trimmedSuffix}`;
  }
  return `${prefix}${replacement}${suffix}`;
}

function leadStart(tokens: Token[], run: Run): number {
  const beforeIndex = run.firstToken - 1;
  if (beforeIndex < 0) return run.start;
  const token = tokens[beforeIndex]!;
  const word = token.type === "quoted" ? null : (token.lower ?? token.text.toLowerCase());
  if (word && LEAD_WORDS.has(word)) return token.start;
  if (word === "by" && beforeIndex > 0) {
    const previous = tokens[beforeIndex - 1]!;
    const previousWord = previous.type === "word" || previous.type === "joiner" ? (previous.lower ?? "") : "";
    if (previousWord === "led" || previousWord === "headed") return previous.start;
  }
  return run.start;
}

function findQualified(cache: PairCache, name: string): QualifiedCard | null {
  const wanted = normalizeName(name);
  return cache.qualified.find(({ names }) => names.some((entry) => entry.normalized === wanted)) ?? null;
}

export function restoreRespellPair(text: string, cards: readonly KitCard[]): string {
  const cache = getCache(cards);
  return text.replace(/with\s+"([^"]+)"\s*,\s*with\s+"([^"]+)"/gi, (match: string, first: string, second: string) => {
    const left = findQualified(cache, first);
    const right = findQualified(cache, second);
    if (!left || !right || !commandersMayPair(cards, left.card.name, right.card.name)) return match;
    return `around "${left.card.name}" and "${right.card.name}"`;
  });
}

export function readTwoCommanders(text: string, cards: readonly KitCard[]): TwoCommanderOutcome {
  const tokens = tokenize(text);
  if (tokens.some((token) => token.type === "quoted" && !token.closed)) return null;
  const cache = getCache(cards);
  for (let index = 0; index < tokens.length; index += 1) {
    const joiner = tokens[index]!;
    if (joiner.type !== "joiner") continue;
    const leftRunsList = leftRuns(text, tokens, index);
    if (!leftRunsList.length) continue;
    const rightRunsList = rightRuns(text, tokens, index);
    if (!rightRunsList.length) continue;
    const single = joiner.text === "and" ? singleCardCandidate(leftRunsList, rightRunsList, cache) : null;
    const leftRun = leftRunsList.find((run) => looseCards(run.text, cache).length > 0) ?? null;
    const rightRun = leftRun ? (rightRunsList.find((run) => looseCards(run.text, cache).length > 0) ?? null) : null;
    if (!single && (!leftRun || !rightRun)) continue;
    const namesLeft = leftRun && rightRun ? leftRun : (single?.left ?? null);
    const namesRight = leftRun && rightRun ? rightRun : (single?.right ?? null);
    if (namesLeft && namesRight && REFUSES.test(clauseHolding(text, namesLeft.start, namesRight.end))) continue;
    if (single && REFUSES.test(clauseHolding(text, single.left.start, single.right.end))) continue;

    let pairAllowed: { left: KitCard; right: KitCard }[] = [];
    let pairSpanStart = 0;
    let pairSpanEnd = 0;
    if (leftRun && rightRun) {
      const givenLeft = givenCards(leftRun.text, cache, false).slice().sort(mostPlayedFirst);
      const givenRight = givenCards(rightRun.text, cache, false).slice().sort(mostPlayedFirst);
      pairAllowed = pairCombos(givenLeft, givenRight, cards);
      if (!pairAllowed.length) {
        const looseLeft = looseCards(leftRun.text, cache).slice().sort(mostPlayedFirst);
        const looseRight = looseCards(rightRun.text, cache).slice().sort(mostPlayedFirst);
        pairAllowed = pairCombos(looseLeft, looseRight, cards);
      }
      pairSpanStart = leadStart(tokens, leftRun);
      pairSpanEnd = rightRun.end;
    }

    let singleText: string | null = null;
    let activeSingle = single;
    if (activeSingle) {
      singleText = rewriteSentence(text, leadStart(tokens, activeSingle.left), activeSingle.right.end, [
        activeSingle.card.name,
      ]);
      if (singleText == null) activeSingle = null;
    }

    if (activeSingle?.fullTyped && singleText != null) return { kind: "rewrite", text: singleText };
    if (pairAllowed.length > 0) {
      const pairChoices: { label: string; text: string }[] = [];
      for (const { left, right } of pairAllowed.slice(0, 5)) {
        const rewritten = rewriteSentence(text, pairSpanStart, pairSpanEnd, [left.name, right.name]);
        if (rewritten == null) return null;
        pairChoices.push({ label: `${left.name} and ${right.name}`, text: rewritten });
      }
      if (activeSingle && singleText != null) {
        return {
          kind: "question",
          message: "Which commander do you mean?",
          choices: [...pairChoices.slice(0, 4), { label: activeSingle.card.name, text: singleText }],
        };
      }
      if (pairChoices.length === 1) return { kind: "rewrite", text: pairChoices[0]!.text };
      return { kind: "question", message: "Which two commanders do you mean?", choices: pairChoices };
    }
    if (activeSingle && singleText != null) return { kind: "rewrite", text: singleText };
    if (!leftRun || !rightRun || joiner.text === "with") continue;
    const realLeft = givenCards(leftRun.text, cache, true)
      .filter((card) => isRequestCommander(card))
      .sort(mostPlayedFirst);
    const realRight = givenCards(rightRun.text, cache, true)
      .filter((card) => isRequestCommander(card))
      .sort(mostPlayedFirst);
    if (!realLeft.length || !realRight.length) continue;
    const leftCard = realLeft[0]!;
    const rightCard = realRight[0]!;
    const leftText = rewriteSentence(text, pairSpanStart, pairSpanEnd, [leftCard.name]);
    const rightText = rewriteSentence(text, pairSpanStart, pairSpanEnd, [rightCard.name]);
    if (leftText == null || rightText == null) continue;
    return {
      kind: "question",
      message: `${leftCard.name} and ${rightCard.name} can't both lead a deck. Which one should be the commander? The other one is left out.`,
      choices: [
        { label: leftCard.name, text: leftText },
        { label: rightCard.name, text: rightText },
      ],
    };
  }
  return null;
}
