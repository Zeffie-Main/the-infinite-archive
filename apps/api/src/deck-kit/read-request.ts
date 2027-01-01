/// <reference path="./mana-kit-modules.d.ts" />

import { Worker } from "node:worker_threads";
import {
  type DeckKitBuildRequest,
  type DeckKitReadRequestQuestion,
  type DeckKitReadRequestResult,
  deckKitBuildRequestSchema,
} from "@mtg-tool/shared";
import type { KitCard } from "../../../../packages/deck-kit/lib/data.mjs";
import {
  describeColours,
  isColourWord,
  isRequestCommander,
  normalizeDeckRequest,
  parseDeckRequest,
  resolveDeckTextThemeTerm,
} from "../../../../packages/deck-kit/lib/deck-request.mjs";
import { isGivenName, REFUSES, respellRequest } from "./respell-request.js";
import type { CommanderIdeasWorkerData, CommanderIdeasWorkerResult } from "./commander-ideas-worker.js";
import { mostPlayedFirst, readTwoCommanders, restoreRespellPair } from "./commander-pair.js";

const FILE_MESSAGE = "I can't use files here. Name a commander, or open the deck you want to build.";
const MISSING_COMMANDER_MESSAGE = "Which commander should the deck have?";
const WHICH_COMMANDER_MESSAGE = "Which commander do you mean?";
const UNSUPPORTED_FORMAT_MESSAGE = "I can only build Commander decks.";
const MISSING_DECK_MESSAGE = "Which deck? Open it first, then ask again.";
const SUGGEST_MESSAGE = "I can only build whole decks. Open the deck and ask what it still needs.";
const GENERIC_WITHOUT_SPAN = "I can't build that yet. Try “Build a dragon deck for $50 total”.";
const NO_GO_COMBO_MESSAGE = "I can only rule out two-card combos. Use that?";
const NO_GO_COMBO_LABEL = "Rule out two-card combos";
const NO_GO_COMBO_TEXT = "no-go: two-card combos";

const COMMANDER_SUFFIX = /^\s+as\s+(?:(?:my|the)\s+)?commander\b/i;
const NAME_START = /^[\p{L}'’-]{4,}/u;

const VALUE_QUESTIONS = [
  "ambiguous-budget-phrase",
  "ambiguous-casual",
  "ambiguous-competitive",
  "ambiguous-spicy",
  "ambiguous-beginner",
  "ambiguous-fast",
  "ambiguous-removal-kind",
];
const AMOUNT_JOBS = ["ramp", "draw", "removal", "wipes", "tutors"] as const;
const AMOUNT_TYPES = [
  "creatures",
  "artifacts",
  "enchantments",
  "instants",
  "sorceries",
  "spells",
  "planeswalkers",
  "counterspells",
  "mana-rocks",
  "sac-outlets",
] as const;
const TYPE_IDEA_THEMES: Partial<Record<(typeof AMOUNT_TYPES)[number], string>> = {
  artifacts: "artifacts",
  enchantments: "enchantments",
  planeswalkers: "planeswalkers",
};
const LIMIT_QUESTIONS = [
  "invalid-land-count",
  "conflicting-land-count",
  "invalid-role-count",
  "conflicting-role-count",
  "invalid-average-mana-value",
  "ambiguous-rarity",
  "ambiguous-limit-list",
  "rarities-required",
  "lands-required",
  "lands-only",
];

type Question = DeckKitReadRequestQuestion;
type ParsedRequest = ReturnType<typeof normalizeDeckRequest>;
type ParsedReader = ReturnType<typeof parseDeckRequest> & {
  fields?: {
    "budget.maxTotal"?: { start: number; end: number };
    commanders?: { start: number; end: number };
  };
};

type CommanderIdeasRunner = (
  cards: KitCard[],
  options: { theme: string | null; colors: string | null },
  signal?: AbortSignal,
) => Promise<CommanderIdeasWorkerResult>;

export interface ReadDeckRequestOptions {
  text: string;
  openDeck: boolean;
  cards: KitCard[];
  resolveCommander: (name: string) => { name: string; oracleId: string } | null;
  signal?: AbortSignal;
  commanderIdeas?: CommanderIdeasRunner;
}

interface MappedQuestion {
  question: Question;
  code: string;
  priority: number;
  span?: { start: number; end: number };
}

function unknownQuestionsSpans(parsed: ParsedReader) {
  return parsed.questions.flatMap(({ code, span }) =>
    (code === "unknown-phrase" || code === "unclear-preference") && span ? [span] : [],
  );
}

function leftOver(text: string, parsed: ParsedReader, cards: KitCard[], strict = false): boolean {
  const name = strict ? null : namedCommander(text, parsed, cards);
  const spans = [
    ...unknownQuestionsSpans(parsed),
    ...parsed.unparsed.filter(
      (span) => !parsed.questions.some(({ span: other }) => other && spansOverlap(other, span)),
    ),
  ];
  return spans.some((span) => !name || !spansOverlap(name.span, span));
}

function joinUnknownSpans(text: string, parsed: ParsedReader): { start: number; end: number }[] {
  const joined: { start: number; end: number }[] = [];
  for (const span of unknownQuestionsSpans(parsed).sort((left, right) => left.start - right.start)) {
    const last = joined.at(-1);
    const gap = last && { start: last.end, end: span.start };
    if (
      last &&
      gap &&
      !/[,.!?;:"“”]/.test(text.slice(gap.start, gap.end)) &&
      !parsed.recognized.some((entry) => spansOverlap(entry, gap)) &&
      !parsed.questions.some(({ span: other }) => other && spansOverlap(other, gap))
    ) {
      last.end = Math.max(last.end, span.end);
    } else joined.push({ start: span.start, end: span.end });
  }
  return joined;
}

function openPieces(text: string, parsed: ParsedReader): number {
  const asked = parsed.questions.filter(({ code }) => !code.startsWith("intake-")).length;
  return asked - unknownQuestionsSpans(parsed).length + joinUnknownSpans(text, parsed).length;
}

function hasFileReference(text: string): boolean {
  if (/[A-Za-z]:[\\/]/.test(text)) return true;
  if (/(^|\s)\\\\/.test(text)) return true;
  if (text.includes("./") || text.includes("../")) return true;
  return /\b[\w.-]+\.(?:txt|csv|json|dec|dek|mjs|js)\b/i.test(text);
}

function outsideNames(text: string, rewrite: (phrase: string) => string): string {
  return text.replace(/"[^"]*"|“[^”]*”|[^"“]+/g, (chunk) => (/^["“]/.test(chunk) ? chunk : rewrite(chunk)));
}

function prepareText(text: string, openDeck: boolean): string {
  let prepared = outsideNames(text, (chunk) =>
    chunk
      .replace(
        /\b(?:cards? (?:that )?I (?:already )?(?:own|have)|owned cards|cards (?:in|from) my collection)\b/gi,
        "my collection",
      )
      .replace(
        /\b(?:only using|using (?:only|just)) my collection\b|\busing my collection only\b/gi,
        "using only my collection",
      ),
  );
  if (openDeck) {
    prepared = prepared.replace(/\b(build|fill|finish|complete)\s+(?:this|it)\b(?!\s+deck\b)/gi, "$1 this deck");
  }
  prepared = prepared.replace(/\bdeck\s+from\s+my\s+(?:collection|binders?|cards)\b/gi, "deck using my collection");
  return prepared;
}

function mentionsCollection(text: string): boolean {
  return /\b(?:collection|binders?|cards\s+i\s+own)\b/i.test(text);
}

function replaceSpan(text: string, span: { start: number; end: number } | undefined, replacement: string): string {
  if (!span) return replacement;
  const before = text.slice(0, span.start);
  const after = text.slice(span.end);
  const trimmedBefore = before.trimEnd();
  const left = fixedArticle(trimmedBefore, replacement + after.trimStart());
  const gap = trimmedBefore.length < before.length ? " " : "";
  return left + gap + replacement + after;
}

function fixedArticle(left: string, right: string): string {
  if (!right || !/^[\p{L}]/u.test(right)) return left;
  const match = /\b(a|an)$/i.exec(left);
  if (!match) return left;
  const word = right.match(/^[\p{L}]+/u)?.[0] ?? "";
  const article = /^[aeiou]/i.test(word) ? "an" : "a";
  const replacement = /^[A-Z]/.test(match[1] ?? "") ? (article === "an" ? "An" : "A") : article;
  return left.slice(0, match.index) + replacement;
}

function trimDanglingTail(text: string): string {
  let result = text;
  for (;;) {
    const next = result
      .replace(/(?:[\s,;.]+)(?:it|the|under|with|for|at|of|to|and|or|but|a|an)$/i, "")
      .replace(/[\s,;]+$/g, "");
    if (next === result) break;
    result = next;
  }
  return result;
}

function withoutPiece(text: string, span: { start: number; end: number } | undefined, amountConflict = false): string {
  if (!span) return text;
  if (amountConflict) {
    const before = text.slice(0, span.start).replace(/\s+(?:with|and|or|but)\s+$/i, "");
    const after = text.slice(span.end).replace(/^\s*(?:,\s*)?[,;]/, "");
    return before.trimEnd() + after;
  }
  const before = text
    .slice(0, span.start)
    .replace(/(?:\s+|^)(?:(?:with(?: an?)?|and|but|that|for(?: (?:an?|my))?)\s+)+$/i, " ");
  const after = text
    .slice(span.end)
    .replace(/^\s*\b(?:with|and|but|that|for an?)\b(?=\s*[,.;!?]|\s*$)/i, "")
    .replace(/^\s*\band\b\s+/i, " ")
    .replace(/^\s*\bbut\b\s+/i, " ");
  const left = fixedArticle(before.trimEnd(), after.trimStart());
  return trimDanglingTail(
    outsideNames(`${left} ${after.trimStart()}`, (chunk) =>
      chunk
        .replace(/\s{2,}/g, " ")
        .replace(/\s+([,.;!?])/g, "$1")
        .replace(/,\s*,/g, ","),
    ).replace(/^[,\s]+|[,\s]+$/g, ""),
  );
}

function spanText(text: string, span: { start: number; end: number; text?: string } | undefined): string | undefined {
  if (!span) return undefined;
  return span.text ?? text.slice(span.start, span.end);
}

function plainName(path: string): string {
  const names: Record<string, string> = {
    "themes.plan": "theme plan",
    socialPolicy: "social policy",
    "complexity.printedBefore": "print dates",
    "complexity.printedAfter": "print dates",
    "complexity.manaValues": "exact mana values",
  };
  if (names[path]) return names[path];
  if (path.startsWith("complexity.")) return "that limit";
  return path
    .replace(/\./g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function readConstraints(parsed: ParsedReader) {
  const request = parsed.request ?? parsed.partial_request;
  return {
    intent: request?.intent ?? null,
    deck: request?.deck ?? null,
    commanders: request?.commanders ?? [],
    themes: request?.themes,
    keep: request?.keep ?? [],
    excluded: request?.socialPolicy?.excludedCards ?? [],
    noGos: request?.noGos ?? [],
    budget: request?.budget,
    bracket: request?.bracket ?? null,
    pool: request?.pool?.kind === "not-requested" ? null : (request?.pool ?? null),
    complexity: request?.complexity ?? {},
    socialPreferences: request?.socialPreferences ?? [],
    colours: parsed.colour_identity,
  };
}

/** Everything the first reading understood is still there in the second one. */
function keeps(before: unknown, after: unknown): boolean {
  if (before == null) return true;
  if (Array.isArray(before))
    return Array.isArray(after) && before.every((item) => after.some((other) => stable(other) === stable(item)));
  if (typeof before === "object")
    return Object.entries(before).every(([key, value]) =>
      keeps(value, (after as Record<string, unknown> | null)?.[key]),
    );
  return before === after;
}

function extraKeyNames(request: ParsedRequest, baseline: ParsedRequest): string[] {
  const allowed = new Set([
    "schema_version",
    "intent",
    "format",
    "commanders",
    "deck",
    "pool",
    "budget",
    "keep",
    "bracket",
    "noGos",
  ]);
  const differences: string[] = [];
  const record = request as Record<string, unknown>;
  const baselineRecord = baseline as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (allowed.has(key)) continue;
    if (key === "complexity") {
      const complexity = request.complexity ?? {};
      const baseComplexity = baseline.complexity ?? {};
      const supported = [
        "minLands",
        "maxLands",
        "maxNonlandAverageMv",
        "onlyTypes",
        "excludeTypes",
        "rarities",
        "roleCounts",
        "typeCounts",
      ];
      for (const field of new Set([...Object.keys(complexity), ...Object.keys(baseComplexity)])) {
        if (!supported.includes(field) && stable(complexity[field]) !== stable(baseComplexity[field])) {
          differences.push(`complexity.${field}`);
        }
      }
      continue;
    }
    if (key === "themes") {
      const themes = (record.themes ?? {}) as Record<string, unknown>;
      const baseThemes = (baselineRecord.themes ?? {}) as Record<string, unknown>;
      const keys = new Set([...Object.keys(themes), ...Object.keys(baseThemes)]);
      for (const themeKey of keys) {
        if (themeKey === "preferred" || themeKey === "avoid") continue;
        if (stable(themes[themeKey]) !== stable(baseThemes[themeKey])) differences.push(`themes.${themeKey}`);
      }
      continue;
    }
    if (key === "socialPolicy") {
      const policy = (record.socialPolicy ?? {}) as Record<string, unknown>;
      const basePolicy = (baselineRecord.socialPolicy ?? {}) as Record<string, unknown>;
      const keys = new Set([...Object.keys(policy), ...Object.keys(basePolicy)]);
      let differs = false;
      for (const field of keys) {
        if (field === "schema_version" || field === "state" || field === "excludedCards") continue;
        if (stable(policy[field]) !== stable(basePolicy[field])) differs = true;
      }
      if (differs) differences.push("socialPolicy");
      continue;
    }
    if (stable(record[key]) !== stable(baselineRecord[key])) differences.push(key);
  }
  return differences;
}

function budgetAmount(text: string): string {
  const dollar = text.match(/\$\s*[0-9][0-9,]*(?:\.[0-9]+)?/);
  if (dollar) return dollar[0].replace(/\s+/g, "");
  const spelled = text.match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:dollars?|usd)\b/i);
  if (spelled) return `$${spelled[1]}`;
  return text.trim();
}

function priorityFor(code: string): number {
  if (code === "missing-commander" || code === "ambiguous-commander" || code === "colour-conflict") return 0;
  if (code === "ambiguous-budget") return 1;
  return 2;
}

function uniqueQuestions(mapped: MappedQuestion[], showFollowUps: boolean): Question[] {
  const inside = ({ span, code }: MappedQuestion) =>
    span &&
    !LIMIT_QUESTIONS.includes(code) &&
    mapped.some(
      ({ span: other }) =>
        other && other.start <= span.start && other.end >= span.end && other.end - other.start > span.end - span.start,
    );
  const ordered = mapped
    .filter((entry) => !inside(entry))
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => left.entry.priority - right.entry.priority || left.index - right.index)
    .map(({ entry }) => entry.question);
  // A choice sends a new sentence, which brings the other questions back one at a time.
  if (ordered[0]?.choices.length && !showFollowUps) return [ordered[0]];
  const seen = new Set<string>();
  const questions: Question[] = [];
  for (const question of ordered) {
    if (seen.has(question.message)) continue;
    seen.add(question.message);
    questions.push(question);
    if (questions.length === 3) break;
  }
  return questions;
}

function spansOverlap(left: { start: number; end: number }, right: { start: number; end: number }): boolean {
  return left.start < right.end && right.start < left.end;
}

function withoutCommander(text: string, span: { start: number; end: number }): string {
  const before = text
    .slice(0, span.start)
    .trimEnd()
    .replace(/\b(?:with|around|led by|headed by)$/i, "")
    .trimEnd();
  const after = text.slice(span.end).replace(COMMANDER_SUFFIX, "");
  return `${before} ${after.trimStart()}`.trim();
}

/** Commanders whose name starts with a word the reader could not place, such as "krenko". */
function commandersByFirstWord(
  text: string,
  spans: { start: number; end: number }[],
  cards: KitCard[],
): { span: { start: number; end: number }; prompt: string; exact: boolean; choices: Question["choices"] } | null {
  for (const span of spans) {
    const unknown = text.slice(span.start, span.end);
    const quoted = /^"([\p{L}'’-]{4,})"$/u.exec(unknown);
    const word = quoted?.[1] ?? NAME_START.exec(unknown)?.[0];
    if (!word) continue;
    const wordEnd = quoted ? span.end : span.start + word.length;
    const start = word.toLowerCase();
    const matches = cards
      .filter((card) => {
        const name = card.name.toLowerCase();
        if (!name.startsWith(start) || /[\p{L}'’-]/u.test(name.charAt(start.length)) || !isRequestCommander(card))
          return false;
        return (
          !isColourWord(start) ||
          name.slice(start.length).match(/[\p{L}\p{N}'’-]+/u)?.[0] ===
            text
              .slice(wordEnd)
              .toLowerCase()
              .match(/^\s*[,]?\s*([\p{L}\p{N}'’-]+)/u)?.[1]
        );
      })
      .sort(mostPlayedFirst);
    if (!matches.length) continue;
    const rest = text.slice(span.start).toLowerCase();
    const compactName = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const typed = compactName(unknown);
    const fullName = matches.filter(({ name }) => compactName(name) === typed);
    const written = fullName.length ? fullName : matches.filter(({ name }) => rest.startsWith(name.toLowerCase()));
    const described = !written.length && matches.length === 1 && !isGivenName(start, matches[0]?.name ?? "");
    if (described && REFUSES.test(text)) continue;
    return {
      span,
      prompt: withoutCommander(text, { start: span.start, end: fullName.length ? span.end : wordEnd }),
      exact:
        written.length === 1 ||
        (!quoted && matches.length === 1 && !described && !cards.some((card) => card.name.toLowerCase() === start)),
      choices: (written.length ? written : matches).slice(0, 5).map(({ name }) => {
        const end = fullName.length
          ? span.end
          : rest.startsWith(name.toLowerCase())
            ? span.start + name.length
            : wordEnd;
        const others = withoutCommander(text, { start: span.start, end }).replace(
          /^build(?=\s*(?:$|,|for\b|with\b))\s*/i,
          "build a deck ",
        );
        return { label: name, text: `${others} around "${name}"` };
      }),
    };
  }
  return null;
}

const respellNamesByCards = new WeakMap<KitCard[], readonly string[]>();

function respellNames(cards: KitCard[]): readonly string[] {
  const cached = respellNamesByCards.get(cards);
  if (cached) return cached;
  const names = cards
    .filter((card) => /[, ]/.test(card.name) && isRequestCommander(card))
    .map(({ name }) => name)
    .sort((left, right) => right.length - left.length);
  respellNamesByCards.set(cards, names);
  return names;
}

function namedCommander(text: string, parsed: ParsedReader, cards: KitCard[]) {
  if (!parsed.questions.some(({ code }) => code === "missing-commander")) return null;
  // "strong" is asked as a power level, so it is not the commander Strong as well.
  const asked = parsed.questions.filter(({ code }) => VALUE_QUESTIONS.includes(code));
  const spans = [...unknownQuestionsSpans(parsed), ...parsed.unparsed].filter(
    (span) => !asked.some(({ span: other }) => other && spansOverlap(other, span)),
  );
  if (spans.some(({ start, end }) => /^or\b/i.test(text.slice(start, end)))) return null;
  return commandersByFirstWord(text, spans, cards);
}

async function runCommanderIdeasWorker(
  cards: KitCard[],
  { theme, colors }: { theme: string | null; colors: string | null },
  signal?: AbortSignal,
): Promise<CommanderIdeasWorkerResult> {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return new Promise<CommanderIdeasWorkerResult>((resolve, reject) => {
    const worker = new Worker(new URL(`./commander-ideas-worker.${extension}`, import.meta.url), {
      execArgv: [],
      workerData: { cards, theme, colors } satisfies CommanderIdeasWorkerData,
    });
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (result: CommanderIdeasWorkerResult = { names: [], fitsTheme: false }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        names: Array.isArray(result?.names) ? result.names.slice(0, 5) : [],
        fitsTheme: Boolean(result?.fitsTheme),
      });
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      reject(signal?.reason ?? new Error("Deck request was cancelled"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: CommanderIdeasWorkerResult) => finish(message));
    worker.once("error", () => finish());
    worker.once("exit", () => finish());
  });
}

export async function readDeckRequest(
  { text, openDeck, cards, resolveCommander, signal, commanderIdeas = runCommanderIdeasWorker }: ReadDeckRequestOptions,
  skipRespell = false,
  pairChecked = false,
): Promise<DeckKitReadRequestResult> {
  const trimmed = text.trim();
  if (hasFileReference(trimmed)) {
    return { status: "question", questions: [{ message: FILE_MESSAGE, choices: [] }] };
  }
  const readText = prepareText(trimmed, openDeck);
  const collection = mentionsCollection(readText);
  const parse = (value: string, known = cards) =>
    parseDeckRequest(value, {
      cards: known,
      openDeck,
      ...(mentionsCollection(value) ? { context: { pool: { kind: "csv", path: "binder" } } } : {}),
    }) as ParsedReader;
  const parsed = parse(readText);
  const openReference = openDeck && /\b(?:this|my|the\s+open)\s+deck\b/i.test(readText);
  const partial = parsed.partial_request;
  const mapped: MappedQuestion[] = [];
  const coveredSpans: { start: number; end: number }[] = [];
  let themeListShown = false;

  if (openReference && partial?.intent === "suggest") {
    return { status: "question", questions: [{ message: SUGGEST_MESSAGE, choices: [] }] };
  }

  if (parsed.questions.some(({ code }) => code === "unsupported-format")) {
    return { status: "question", questions: [{ message: UNSUPPORTED_FORMAT_MESSAGE, choices: [] }] };
  }

  let pairTried = pairChecked;
  if (
    !pairTried &&
    !openReference &&
    parsed.status !== "ready" &&
    !((partial?.commanders?.length ?? 0) >= 2 && partial?.intent != null)
  ) {
    pairTried = true;
    const pair = readTwoCommanders(readText, cards);
    if (pair?.kind === "rewrite") {
      return readDeckRequest(
        { text: pair.text, openDeck, cards, resolveCommander, signal, commanderIdeas },
        skipRespell,
        true,
      );
    }
    if (pair?.kind === "question") {
      return { status: "question", questions: [{ message: pair.message, choices: pair.choices }] };
    }
  }

  const ambiguousCommander = parsed.questions.some(({ code }) => code === "ambiguous-commander");
  const named = namedCommander(readText, parsed, cards);
  // A full name, or a word only one commander starts with, needs no question; the rewritten sentence has a commander, so this runs once.
  if (named?.exact && named.choices[0]) {
    return readDeckRequest(
      { text: named.choices[0].text, openDeck, cards, resolveCommander, signal, commanderIdeas },
      skipRespell,
      pairTried,
    );
  }

  if (
    !skipRespell &&
    !openDeck &&
    parsed.status !== "ready" &&
    (leftOver(readText, parsed, cards) || !partial?.intent)
  ) {
    const respelled = restoreRespellPair(
      respellRequest(readText, {
        names: respellNames(cards),
        isTheme: (phrase) => resolveDeckTextThemeTerm(phrase) != null,
        isColour: isColourWord,
        reads: (sentence, withCards) => !leftOver(sentence, parse(sentence, withCards ? cards : []), cards, true),
      }),
      cards,
    );
    const again = respelled === readText ? null : parse(respelled);
    const wish = again && readConstraints(again);
    const hadCommander = ((parsed.request ?? partial)?.commanders ?? []).length > 0;
    const gainedPreference =
      wish &&
      (wish.themes?.preferred.length ||
        wish.colours != null ||
        wish.budget?.maxTotal != null ||
        wish.budget?.maxPerCard != null ||
        wish.bracket != null ||
        wish.complexity.roleCounts != null ||
        wish.complexity.typeCounts != null ||
        wish.noGos.length);
    const gained = partial?.intent
      ? again && openPieces(respelled, again) < openPieces(readText, parsed)
      : wish &&
        (!REFUSES.test(readText) || !leftOver(respelled, again, cards)) &&
        (wish.commanders.length ||
          gainedPreference ||
          namedCommander(respelled, again, cards) ||
          parsed.questions.some(({ code }) => VALUE_QUESTIONS.includes(code))) &&
        (again?.status !== "ready" || hadCommander || gainedPreference);
    if (again && gained && keeps(readConstraints(parsed), readConstraints(again)))
      return readDeckRequest(
        { text: respelled, openDeck, cards, resolveCommander, signal, commanderIdeas },
        true,
        pairTried,
      );
  }

  // A total on the collection pool is a buying allowance. Never infer that permission from "only".
  const allowPurchases = (value: string) =>
    outsideNames(value, (chunk) => chunk.replace(/\b(?:only my collection|collection[- ]only)\b/gi, "my collection"));
  const onlyOwned = allowPurchases(readText) !== readText;
  const ambiguous = parsed.questions.find((q) => q.code === "ambiguous-budget");
  const total = (parsed.request ?? partial)?.budget?.maxTotal;
  if (onlyOwned && (ambiguous || total != null)) {
    const span = ambiguous?.span ?? parsed.fields?.["budget.maxTotal"];
    const choices: Question["choices"] = [];
    if (span) {
      const amount = readText.slice(span.start, span.end);
      const buying = ambiguous ? replaceSpan(readText, span, amount + " total") : readText;
      choices.push(
        { label: "Only my collection", text: replaceSpan(readText, span, "").trim() },
        { label: "Allow buying new cards", text: allowPurchases(buying) },
      );
    }
    return {
      status: "question",
      questions: [
        {
          message:
            "You asked for only cards you own. Should I ignore the total budget or allow buying new cards within it?",
          choices,
        },
      ],
    };
  }

  for (const raw of parsed.questions) {
    if (raw.code.startsWith("intake-")) continue;
    if (raw.span && (raw.code === "unknown-phrase" || raw.code === "unclear-preference")) continue;
    if (ambiguousCommander && raw.code === "missing-commander") continue;
    if (openReference && (raw.code === "missing-commander" || raw.code === "missing-deck")) continue;
    const textForQuestion = spanText(readText, raw.span);
    let question: Question;
    if (raw.options?.length && raw.options.every((option) => /^bracket [1-5]$/i.test(option)) && textForQuestion) {
      const phrase = textForQuestion.replace(/[,.;!?]+$/, "").replace(/^make it\s+/i, "");
      const trimmedBase = withoutPiece(readText, raw.span).trim();
      const base = trimmedBase || "build a deck";
      question = {
        message:
          raw.code === "ambiguous-beginner" ? "How strong should the deck be?" : `What does “${phrase}” mean for you?`,
        choices: raw.options.map((option) => ({
          label: `Bracket ${option.at(-1)}`,
          text: `${base.replace(/[.!?]$/, "")} at ${option}`,
        })),
      };
    } else if (raw.code === "ambiguous-fast") {
      question = {
        message: "Should the deck use mostly cheap cards?",
        choices: [{ label: "Low curve", text: replaceSpan(readText, raw.span, "low curve") }],
      };
    } else if (raw.code === "ambiguous-removal-kind" && raw.span) {
      const piece = readText.slice(raw.span.start, raw.span.end);
      const cleaned = piece
        .replace(/\b(?:creature|artifact|enchantment)\b/i, "")
        .replace(/\s+/g, " ")
        .trim();
      question = {
        message: "I can only plan removal in general. Use that?",
        choices: [{ label: "Use removal", text: replaceSpan(readText, raw.span, cleaned) }],
      };
    } else if (raw.code === "ambiguous-budget-phrase") {
      const praiseBefore = raw.span
        ? /(?:\b(?:nice|good|really|very|pretty)\s+)+$/i.exec(readText.slice(0, raw.span.start))
        : null;
      const budgetSpan =
        raw.span && praiseBefore ? { start: raw.span.start - praiseBefore[0].length, end: raw.span.end } : raw.span;
      const base = withoutPiece(readText, budgetSpan).replace(/[.!?]$/, "");
      question = {
        message: collection ? "How much may the new cards cost?" : "How much may the deck cost?",
        choices: [50, 100, 200].map((amount) => ({
          label: `Up to $${amount}`,
          text: `${base}, under $${amount} total`,
        })),
      };
    } else if (raw.code === "ambiguous-budget") {
      const spanValue = textForQuestion ?? "";
      const amount = budgetAmount(spanValue);
      const collectionBudget =
        collection ||
        partial?.pool?.kind === "csv" ||
        partial?.pool?.kind === "csv-plus-buys" ||
        parsed.request?.pool?.kind === "csv" ||
        parsed.request?.pool?.kind === "csv-plus-buys";
      const message = collectionBudget
        ? `Is ${amount} for all the new cards or for each card?`
        : `Is ${amount} for the whole deck or for each card?`;
      const firstLabel = collectionBudget ? "All new cards" : "Whole deck";
      const totalText = replaceSpan(readText, raw.span, `${spanValue} total`);
      const perCardText = replaceSpan(readText, raw.span, `${spanValue} per card`);
      question = {
        message,
        choices: [
          { label: firstLabel, text: totalText },
          { label: "Each card", text: perCardText },
        ],
      };
    } else if (raw.code === "missing-commander") {
      const colours = parsed.colour_identity ?? null;
      const rampDeck = colours == null && parsed.recognized.some(({ kind }) => kind === "ramp-deck");
      const typeCounts = partial?.complexity?.typeCounts ?? {};
      const typeTheme = AMOUNT_TYPES.find((type) => TYPE_IDEA_THEMES[type] && (typeCounts[type]?.min ?? 0) > 0);
      const theme = partial?.themes?.preferred?.[0] ?? (typeTheme ? TYPE_IDEA_THEMES[typeTheme] : null) ?? null;
      if (named) {
        question = { message: WHICH_COMMANDER_MESSAGE, choices: named.choices };
      } else if ((theme || colours != null || rampDeck) && !themeListShown) {
        themeListShown = true;
        let ideas: CommanderIdeasWorkerResult = { names: [], fitsTheme: false };
        try {
          ideas = await commanderIdeas(cards, { theme, colors: colours }, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          ideas = { names: [], fitsTheme: false };
        }
        if (signal?.aborted) signal.throwIfAborted();
        const names = Array.isArray(ideas?.names) ? ideas.names : [];
        if (names.length) {
          let message: string;
          if (theme && colours != null) {
            const described = describeColours(colours);
            message = ideas.fitsTheme
              ? `Which commander? These are ${described} and fit ${theme}.`
              : `I don't know a ${described} commander that fits ${theme}. These ${described} ones are popular.`;
          } else if (theme) {
            message = `Which commander? These fit ${theme}.`;
          } else if (colours != null) {
            message = `Which commander? These are ${describeColours(colours)}.`;
          } else {
            message = MISSING_COMMANDER_MESSAGE;
          }
          question = {
            message,
            choices: names.slice(0, 5).map((name) => ({
              label: name,
              text: `${readText} around "${name}"`,
            })),
          };
        } else {
          question = { message: MISSING_COMMANDER_MESSAGE, choices: [] };
        }
      } else {
        question = { message: MISSING_COMMANDER_MESSAGE, choices: [] };
      }
      // Replace just a failed name, never silently discard other unparsed constraints.
      const previousName = [...unknownQuestionsSpans(parsed), ...parsed.unparsed].find(
        ({ start, end }) =>
          /\bwith\s+$/i.test(readText.slice(0, start)) &&
          (/^"[^"]+"$/.test(readText.slice(start, end)) || COMMANDER_SUFFIX.test(readText.slice(end))),
      );
      question.commanderPrompt =
        named?.prompt || (previousName && withoutCommander(readText, previousName)) || readText;
    } else if (raw.code === "ambiguous-commander" && raw.options?.length) {
      const options = new Set(raw.options);
      question = {
        message: WHICH_COMMANDER_MESSAGE,
        ...(raw.span ? { commanderPrompt: withoutCommander(readText, raw.span) || readText } : {}),
        choices: cards
          .filter(({ name }) => options.has(name))
          .sort(mostPlayedFirst)
          .slice(0, 5)
          .map(({ name }) => ({ label: name, text: replaceSpan(readText, raw.span, name) })),
      };
    } else if (raw.code === "unsupported-combo-scope") {
      question = {
        message: NO_GO_COMBO_MESSAGE,
        choices: [
          {
            label: NO_GO_COMBO_LABEL,
            text: replaceSpan(readText, raw.span, NO_GO_COMBO_TEXT),
          },
        ],
      };
    } else if (raw.code === "colour-conflict") {
      const commanderNames = (parsed.request ?? partial)?.commanders ?? [];
      const colourlessText = raw.span ? replaceSpan(readText, raw.span, "") : readText;
      const tidyText = colourlessText.replace(/\s+/g, " ").replace(/\s+,/g, ",").trim().replace(/,+$/, "").trim();
      const commanderSpan = parsed.fields?.commanders;
      question = {
        message: raw.message,
        choices: [{ label: `Keep ${commanderNames.join(" and ")}`, text: tidyText }],
        ...(commanderSpan ? { commanderPrompt: withoutCommander(readText, commanderSpan) } : {}),
      };
    } else if (raw.code === "missing-deck") {
      question = { message: MISSING_DECK_MESSAGE, choices: [] };
    } else if (LIMIT_QUESTIONS.includes(raw.code)) {
      question = {
        message: raw.message,
        choices: (raw.options ?? []).map((option) => {
          const edits = [...(raw.amountEdits ?? [])].sort((left, right) => right.start - left.start);
          const first = edits.at(-1);
          return {
            label: option.charAt(0).toUpperCase() + option.slice(1),
            text: edits.length
              ? edits.reduce((text, edit) => {
                  if (raw.code === "conflicting-role-count" && edit !== first) {
                    return edit.suffix ? replaceSpan(text, edit, edit.suffix) : withoutPiece(text, edit, true);
                  }
                  return replaceSpan(text, edit, `${edit.prefix ?? ""}${option}${edit.suffix ?? ""}`);
                }, readText)
              : replaceSpan(readText, raw.span, option),
          };
        }),
      };
    } else if (textForQuestion) {
      question = {
        message: `I can't build with “${textForQuestion}”. Say it another way, or leave it out.`,
        choices: [],
      };
    } else {
      question = { message: GENERIC_WITHOUT_SPAN, choices: [] };
    }
    mapped.push({ question, code: raw.code, priority: priorityFor(raw.code), span: raw.span });
    if (raw.span) coveredSpans.push(raw.span);
  }

  for (const span of joinUnknownSpans(readText, parsed)) {
    coveredSpans.push(span);
    if (named && spansOverlap(named.span, span)) continue;
    const followingNoun = /^\s+cards?\b/i.exec(readText.slice(span.end));
    const amountSpan = /\d/.test(readText.slice(span.start, span.end));
    const displaySpan =
      followingNoun && !amountSpan ? { start: span.start, end: span.end + followingNoun[0].length } : span;
    const piece = readText.slice(displaySpan.start, displaySpan.end).replace(/[,]+$/, "");
    const clauseStart = readText.lastIndexOf(",", span.start - 1) + 1;
    const comma = readText.indexOf(",", span.end);
    const clause = readText.slice(clauseStart, comma === -1 ? undefined : comma);
    const choices: Question["choices"] = [];
    if (
      (parsed.request ?? partial)?.intent &&
      !/\b(?:against|beats?|beating|handles?|handling|fewer|less|at least|at most|than)\b/i.test(clause)
    ) {
      const candidateSpan = displaySpan;
      const candidate = withoutPiece(readText, candidateSpan);
      const preparedCandidate = prepareText(candidate, openDeck);
      const checked = parse(preparedCandidate);
      if (
        candidate &&
        stable(readConstraints(checked)) === stable(readConstraints(parsed)) &&
        openPieces(preparedCandidate, checked) < openPieces(readText, parsed) &&
        !namedCommander(preparedCandidate, checked, cards)
      ) {
        choices.push({ label: "Leave that out", text: candidate });
      }
    }
    mapped.push({
      question: { message: `I can't build with “${piece}”. Say it another way, or leave it out.`, choices },
      code: "unknown-phrase",
      priority: priorityFor("unknown-phrase"),
      span,
    });
  }

  for (const span of parsed.unparsed) {
    const spanValue = spanText(readText, span);
    if (!spanValue) continue;
    if (named && spansOverlap(named.span, span)) continue;
    if (coveredSpans.some((covered) => spansOverlap(covered, span))) continue;
    const piece = spanValue.replace(/[,]+$/, "");
    const question: Question = {
      message: `I can't build with “${piece}”. Say it another way, or leave it out.`,
      choices: [],
    };
    mapped.push({ question, code: "unparsed", priority: 2, span });
  }

  if (mapped.length === 0 && parsed.status !== "ready" && openReference && partial && partial.intent !== "suggest") {
    try {
      const normalized = normalizeDeckRequest({ ...partial, intent: "fill", deck: "open" });
      return readyResult(normalized, openDeck, resolveCommander);
    } catch {
      // Fall through to the generic question below.
    }
  }

  const showsColourQuestion =
    parsed.colour_identity != null &&
    !named &&
    mapped.some(({ code }) => code === "missing-commander") &&
    mapped.some(({ code }) => code === "unknown-phrase");
  const showsValueChoices = mapped.some(({ code }) => VALUE_QUESTIONS.includes(code));
  const questions = uniqueQuestions(mapped, showsColourQuestion || showsValueChoices);
  if (questions.length > 0) return { status: "question", questions };

  if (parsed.status !== "ready" || !parsed.request) {
    return { status: "question", questions: [{ message: GENERIC_WITHOUT_SPAN, choices: [] }] };
  }

  return readyResult(parsed.request, openDeck, resolveCommander);
}

function readyResult(
  request: ParsedRequest,
  openDeck: boolean,
  resolveCommander: (name: string) => { name: string; oracleId: string } | null,
): DeckKitReadRequestResult {
  if (request.deck != null && request.deck !== "open") {
    return { status: "question", questions: [{ message: FILE_MESSAGE, choices: [] }] };
  }
  if (request.intent === "suggest") {
    return { status: "question", questions: [{ message: SUGGEST_MESSAGE, choices: [] }] };
  }
  const deck: DeckKitBuildRequest["deck"] =
    request.deck === "open" || (request.intent === "fill" && openDeck) ? "open" : "new";
  const commanderNames = Array.isArray(request.commanders) ? request.commanders : [];
  if (deck === "new" && commanderNames.length === 0) {
    return { status: "question", questions: [{ message: MISSING_COMMANDER_MESSAGE, choices: [] }] };
  }
  const commanders: { name: string; oracleId: string }[] = [];
  for (const name of commanderNames) {
    const resolved = resolveCommander(name);
    if (!resolved) {
      return { status: "question", questions: [{ message: MISSING_COMMANDER_MESSAGE, choices: [] }] };
    }
    commanders.push(resolved);
  }

  const baseline = normalizeDeckRequest({
    intent: "build",
    commanders: commanderNames.length ? commanderNames : ["__baseline__"],
  });
  const extraNames = extraKeyNames(request, baseline);
  if (extraNames.length > 0) {
    const messages = [...new Set(extraNames.map((name) => plainName(name)))];
    return {
      status: "question",
      questions: messages.slice(0, 3).map((name) => ({
        message: `I can't use ${name} yet. Leave it out and ask again.`,
        choices: [],
      })),
    };
  }

  const pool = request.pool?.kind === "csv" || request.pool?.kind === "csv-plus-buys" ? "collection" : "any";
  const bracket = request.bracket;
  const excluded = request.socialPolicy?.excludedCards;
  const complexity = request.complexity ?? {};
  const roleCounts = complexity.roleCounts ?? {};
  const amounts = AMOUNT_JOBS.flatMap((job) => {
    const amount = roleCounts[job];
    if (!amount || typeof amount !== "object") return [];
    return [
      {
        job,
        ...(amount.min != null ? { min: amount.min } : {}),
        ...(amount.max != null ? { max: amount.max } : {}),
      },
    ];
  });
  const typeCounts = complexity.typeCounts ?? {};
  const orderedTypes = [
    ...AMOUNT_TYPES,
    ...Object.keys(typeCounts).filter((type) => !(AMOUNT_TYPES as readonly string[]).includes(type)),
  ];
  const typeAmounts = orderedTypes.flatMap((type) => {
    const amount = typeCounts[type];
    if (!amount || typeof amount !== "object") return [];
    return [
      {
        type,
        ...(amount.min != null ? { min: amount.min } : {}),
        ...(amount.max != null ? { max: amount.max } : {}),
      },
    ];
  });
  return {
    status: "ready",
    request: deckKitBuildRequestSchema.parse({
      deck,
      commanders,
      pool,
      bracket: bracket === 1 || bracket === 2 || bracket === 3 || bracket === 4 || bracket === 5 ? bracket : null,
      maxTotal: request.budget?.maxTotal ?? null,
      maxPerCard: request.budget?.maxPerCard ?? null,
      themes: request.themes?.preferred ?? [],
      avoid: request.themes?.avoid ?? [],
      keep: request.keep ?? [],
      exclude: Array.isArray(excluded) ? excluded.filter((name): name is string => typeof name === "string") : [],
      noGos: request.noGos ?? [],
      minLands: complexity.minLands ?? null,
      maxLands: complexity.maxLands ?? null,
      maxAverageManaValue: complexity.maxNonlandAverageMv ?? null,
      onlyTypes: complexity.onlyTypes ?? [],
      leaveOutTypes: complexity.excludeTypes ?? [],
      rarities: complexity.rarities ?? [],
      amounts,
      ...(typeAmounts.length ? { typeAmounts } : {}),
    }),
  };
}
