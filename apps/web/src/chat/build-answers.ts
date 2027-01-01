import {
  DECK_TITLE_MAX_LENGTH,
  type DeckKitBuildRequest,
  type DeckKitReadRequestResult,
  deckDocumentResponseSchema,
  deckKitReadRequestResultSchema,
  deckListResponseSchema,
} from "@mtg-tool/shared";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { buildLimitFacts, noGoText, requestDeckBuild } from "../decks/build/build-request.js";
import { buildConstructionEntry, type ConstructionCard } from "../decks/construction-entry.js";
import { deckHash } from "../navigation.js";
import { formatMoney } from "../shared/formatting.js";
import type { ChatAnswer, ChatBlock, ChatCard, ChatContext, ChatTableRow } from "./answer-types.js";
import type { ChatIntent } from "./intent.js";
import { searchCardMatches } from "./resolve-card.js";

const MISSING_CARD_CACHE =
  "The card data for building decks isn't here yet. In Settings, open Card updates and press Update now, then try again.";
/** Shared deckKitReadRequestInputSchema's text limit. */
const READ_REQUEST_MAX_LENGTH = 500;

const say = (text: string): ChatAnswer => ({ blocks: [{ kind: "text", text }] });
const usd = (amount: number) => formatMoney(String(amount), "USD");

function unquote(value: string): string {
  const trimmed = value.trim();
  const pairs: [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
  ];
  for (const [open, close] of pairs) {
    if (trimmed.length >= 2 && trimmed.startsWith(open) && trimmed.endsWith(close))
      return trimmed.slice(open.length, -close.length).trim();
  }
  return trimmed;
}

const commanderKey = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const questionStart =
  /^(?:who|what|which|when|where|why|how|is|are|was|were|do|does|did|can|could|should|would|shall|may|might|have|has|had|am|any|some|please|tell|give|suggest|recommend|pick|choose|show|find|open|build|make|create|start|play|use|maybe|perhaps|i|no|yes|ok|okay|actually|well|so|but|and|or)\b/i;

const ordinals = ["first", "second", "third", "fourth", "fifth"];

function nameChoices(request: string, suggested: string): ChatBlock {
  return {
    kind: "choices",
    choices: [{ label: suggested, intent: { kind: "build", request, title: suggested } }],
  };
}

/** A typed reply is the deck name unless it cancels, asks a question or reads as a command. Quotes always make it a name. */
export function nameReply(
  text: string,
  question: ChatAnswer["nameQuestion"],
  ruled: ChatIntent,
): Extract<ChatIntent, { kind: "build" }> | ChatAnswer | null {
  if (!question) return null;
  const trimmed = text.trim().replace(/^(?:(?:please|let's|let’s) )?(?:call|name) it /i, "");
  const quoted = unquote(trimmed);
  let name: string | null = null;
  if (quoted !== trimmed) {
    if (!quoted) return null;
    name = quoted;
  } else if (/^(?:cancel|stop|never mind|nevermind|forget it)[.!]*$/i.test(trimmed)) {
    return { blocks: [{ kind: "text", text: "OK. I didn't make a deck." }] };
  } else if (
    /^(?:yes|ok|okay|sure|whatever|you (?:choose|pick|decide)|i don['’]t (?:care|mind))[.!]*$/i.test(trimmed)
  ) {
    name = question.suggested;
  } else if (trimmed.endsWith("?")) {
    return null;
  } else if (
    ruled.kind !== "unclear" &&
    (questionStart.test(trimmed) || /^(?:add|put|remove|cut|delete|rename|compare|fill|finish)\b/i.test(trimmed))
  ) {
    return null;
  } else {
    name = trimmed.replace(/\s+/g, " ");
  }
  if (!name) return null;
  if (name.length > DECK_TITLE_MAX_LENGTH)
    return {
      blocks: [
        { kind: "text", text: `That name is too long. Use up to ${DECK_TITLE_MAX_LENGTH} characters.` },
        nameChoices(question.request, question.suggested),
      ],
      nameQuestion: question,
    };
  return { kind: "build", request: question.request, title: name };
}

/** A typed choice must replay exactly the request behind the corresponding button. */
export function buildReply(
  text: string,
  questions: ChatAnswer["buildQuestions"],
  ruled: ChatIntent,
): Extract<ChatIntent, { kind: "build" }> | ChatAnswer | null {
  if (!questions?.length) return null;
  const reply = text
    .trim()
    .replace(/[.!]+$/, "")
    .replace(/,?\s+please$/i, "")
    .replace(/^(?:please\s+)?(?:use|pick|choose|go with|let's go with)\s+/i, "");
  const name = unquote(reply.replace(/\s+as (?:my |the )?commander$/i, "")).replace(/\s+/g, " ");
  if (!name || /["“”]/u.test(name)) return null;
  const groups = questions.filter((q) => q.choices.length);
  const choices = groups.flatMap((q) => q.choices);
  const key = commanderKey(name);
  const matches = choices.filter((choice) => key && commanderKey(choice.label) === key);
  if (matches.length === 1) return { kind: "build", request: matches[0]!.text };
  const number = /^(?:(?:option|number|choice) )?#?(\d+)$/i.exec(name);
  const ordinal = ordinals.indexOf(name.toLowerCase().replace(/^the /, "").replace(/ one$/, ""));
  if (number || ordinal >= 0 || matches.length > 1) {
    const index = number ? Number(number[1]) - 1 : ordinal;
    const choice = groups.length === 1 ? choices[index] : undefined;
    if (choice) return { kind: "build", request: choice.text };
    return {
      blocks: [{ kind: "text", text: "Please choose one of the buttons above or type its full label." }],
      buildQuestions: questions,
    };
  }
  if (ruled.kind !== "unclear" || ruled.reason !== "what") return null;
  const prompt = questions.find((q) => q.commanderPrompt)?.commanderPrompt;
  if (
    !prompt ||
    /[?!]/.test(name) ||
    questionStart.test(name) ||
    /^(?:don't|do not|never|not|cancel|stop)\b/i.test(name)
  )
    return null;
  // The reader resolves unquoted first names and asks when more than one commander matches.
  const shortName = /^[\p{L}'’-]+$/u.test(name) && reply === name;
  const request = `${prompt} with ${shortName ? name : `"${name}"`}`;
  if (request.length > READ_REQUEST_MAX_LENGTH) return null;
  return { kind: "build", request };
}

async function readRequest(text: string, context: ChatContext): Promise<DeckKitReadRequestResult> {
  const openDeck = context.place?.kind === "deck" || context.place?.kind === "precon";
  const body = await writeApiJson<unknown>("/api/deck-kit/read-request", {
    method: "POST",
    writeToken: context.writeToken,
    signal: context.signal,
    body: { text, openDeck },
  });
  return parseWire(deckKitReadRequestResultSchema, body);
}

function commanderCard(name: string, oracleId: string, printingId?: string): ChatCard {
  return {
    oracleId,
    name,
    detail: "",
    ...(printingId ? { printingId } : {}),
  };
}

type CommanderRow = { name: string; oracleId?: string; printingId?: string };

function commanderFacts(commanders: readonly CommanderRow[]): ChatTableRow[] {
  return commanders.slice(0, 2).map((commander, index) => ({
    label: index === 0 ? "Commander" : "Partner",
    value: commander.name,
    ...(commander.oracleId
      ? { valueCard: commanderCard(commander.name, commander.oracleId, commander.printingId) }
      : {}),
  }));
}

function requestFacts(request: DeckKitBuildRequest, commanders: ChatTableRow[]): ChatTableRow[] {
  const rows = [...commanders];
  rows.push({ label: "Theme", value: request.themes.length ? request.themes.join(", ") : "Up to the commander" });
  const cardsFrom =
    request.pool === "any"
      ? "Any card"
      : request.maxTotal === null
        ? "Your collection"
        : `Your collection, plus up to ${usd(request.maxTotal)} of new cards`;
  rows.push({ label: "Cards from", value: cardsFrom });
  if (request.pool === "any") {
    rows.push({
      label: "Budget",
      value:
        request.maxTotal === null ? "No limit" : `Up to ${usd(request.maxTotal)} in total, basic lands not counted`,
    });
  }
  if (request.maxPerCard !== null) rows.push({ label: "Per card", value: `Up to ${usd(request.maxPerCard)}` });
  rows.push({ label: "Bracket", value: request.bracket === null ? "Any" : String(request.bracket) });
  if (request.keep.length) rows.push({ label: "Must have", value: request.keep.join(", ") });
  rows.push(...buildLimitFacts(request));
  if (request.avoid.length) rows.push({ label: "Avoid", value: request.avoid.join(", ") });
  if (request.noGos.length) rows.push({ label: "Not wanted", value: request.noGos.map(noGoText).join(", ") });
  return rows;
}

function newDeckTitle(commanders: readonly { name: string }[]): string {
  const base =
    commanders.length === 2
      ? `${commanders[0]!.name} and ${commanders[1]!.name} deck`
      : `${commanders[0]?.name ?? "Commander"} deck`;
  return base.slice(0, DECK_TITLE_MAX_LENGTH).trimEnd();
}

async function commanderConstructionCard(
  commander: { name: string; oracleId: string },
  signal: AbortSignal,
): Promise<ConstructionCard> {
  const matches = await searchCardMatches(commander.name, signal).catch(() => []);
  return (
    matches.find((match) => match.oracleId === commander.oracleId) ?? {
      oracleId: commander.oracleId,
      canonicalName: commander.name,
    }
  );
}

function newDeckAnswer(
  intent: Extract<ChatIntent, { kind: "build" }>,
  request: DeckKitBuildRequest,
  context: ChatContext,
): ChatAnswer {
  if (!intent.title) {
    const suggested = newDeckTitle(request.commanders);
    return {
      blocks: [{ kind: "text", text: "What should the deck be called?" }, nameChoices(intent.request, suggested)],
      nameQuestion: { request: intent.request, suggested },
    };
  }
  const title = intent.title;
  const facts: ChatTableRow[] = [
    { label: "Name", value: title },
    ...requestFacts(
      request,
      commanderFacts(request.commanders.map((commander) => ({ name: commander.name, oracleId: commander.oracleId }))),
    ),
  ];
  const run = async (): Promise<ChatAnswer> => {
    const cards = await Promise.all(
      request.commanders.map((commander) => commanderConstructionCard(commander, context.signal)),
    );
    const commanders = cards.map((card) =>
      buildConstructionEntry({ ...card, quantity: 1 }, "commander", crypto.randomUUID()),
    );
    const directory = parseWire(deckListResponseSchema, await readApiJson("/api/decks", { signal: context.signal }));
    const created = parseWire(
      deckDocumentResponseSchema,
      await writeApiJson("/api/decks", {
        method: "POST",
        writeToken: context.writeToken,
        signal: context.signal,
        body: {
          title,
          format: "commander-paper-multiplayer",
          commanders,
          ...(directory.catalogReview ? { expectedCatalogReview: directory.catalogReview } : {}),
        },
      }),
    );
    const newId = created.document.deckId;
    requestDeckBuild(newId, request);
    window.location.hash = deckHash(newId);
    return {
      blocks: [
        {
          kind: "text",
          text: `Made “${title}”. I'm building it now. The new cards wait in Build mode until you press Save.`,
        },
        { kind: "link", label: "Open deck", hash: deckHash(newId) },
      ],
    };
  };
  const review: ChatBlock = {
    kind: "review",
    title: "What I understood",
    facts,
    rows: [],
    notes: ["This makes a new deck. The cards wait in Build mode until you press Save."],
    confirm: "Build it",
    cancel: { label: "Change something", text: intent.request },
    run,
  };
  return { blocks: [review] };
}

async function openDeckAnswer(
  intent: Extract<ChatIntent, { kind: "build" }>,
  request: DeckKitBuildRequest,
  context: ChatContext,
  deckId: string,
): Promise<ChatAnswer> {
  const url = `/api/decks/${encodeURIComponent(deckId)}`;
  const reviewed = parseWire(deckDocumentResponseSchema, await readApiJson(url, { signal: context.signal }));
  const document = reviewed.document;
  if (document.deckId !== deckId) return say("The deck changed. Ask again.");
  if (document.version.format !== "commander-paper-multiplayer") return say("I can only build Commander decks.");
  const commanderEntries = document.version.entries.filter((entry) => entry.board === "commander");
  if (commanderEntries.length === 0) return say("Add a commander to this deck first.");
  const title = document.version.title;
  const otherCount = document.version.entries
    .filter((entry) => entry.board !== "commander")
    .reduce((total, entry) => total + entry.quantity, 0);
  const note =
    otherCount === 0
      ? `This fills “${title}” around its commander. Nothing is saved until you press Save.`
      : `This replaces the ${otherCount === 1 ? "1 other card" : `${otherCount} other cards`} in “${title}”. The commander stays. Nothing is saved until you press Save, and one Undo brings the old cards back.`;
  const facts = requestFacts(
    request,
    commanderFacts(
      commanderEntries.map((entry) => ({
        name: entry.name,
        ...(entry.identity.state === "known" ? { oracleId: entry.identity.oracleId } : {}),
        ...(entry.printing.state === "printing" ? { printingId: entry.printing.printingId } : {}),
      })),
    ),
  );
  const expectedVersionId = document.version.versionId;
  const run = async (): Promise<ChatAnswer> => {
    let fresh: ReturnType<typeof deckDocumentResponseSchema.parse>;
    try {
      fresh = parseWire(deckDocumentResponseSchema, await readApiJson(url, { signal: context.signal }));
    } catch {
      return say("The deck changed. Ask again.");
    }
    if (fresh.document.deckId !== deckId || fresh.document.version.versionId !== expectedVersionId)
      return say("The deck changed. Ask again.");
    requestDeckBuild(deckId, request);
    return say("I'm building it now. The new cards wait in Build mode until you press Save.");
  };
  const review: ChatBlock = {
    kind: "review",
    title: "What I understood",
    facts,
    rows: [],
    notes: [note],
    confirm: "Build it",
    cancel: { label: "Change something", text: intent.request },
    run,
  };
  return { blocks: [review] };
}

async function answerRead(
  result: DeckKitReadRequestResult,
  intent: Extract<ChatIntent, { kind: "build" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  if (result.status === "missing-card-cache") return say(MISSING_CARD_CACHE);
  if (result.status === "question") {
    const blocks: ChatBlock[] = [];
    for (const question of result.questions) {
      blocks.push({ kind: "text", text: question.message });
      if (question.choices.length > 0) {
        blocks.push({
          kind: "choices",
          choices: question.choices.map((choice) => ({
            label: choice.label,
            intent: { kind: "build", request: choice.text },
          })),
        });
      }
    }
    return { blocks, buildQuestions: result.questions };
  }
  const request = result.request;
  if (request.deck === "open") {
    if (context.place?.kind === "precon") return say("Add this precon to your decks first.");
    if (context.place?.kind !== "deck") return say("Open a deck first, or name one.");
    if (context.place.unsaved) return say("Save this deck first, then ask again.");
    return openDeckAnswer(intent, request, context, context.place.deckId);
  }
  return newDeckAnswer(intent, request, context);
}

export async function answerBuild(
  intent: Extract<ChatIntent, { kind: "build" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  const result = await readRequest(intent.request, context);
  return answerRead(result, intent, context);
}

const holdsWish = (request: DeckKitBuildRequest) =>
  Object.entries(request).some(([key, value]) => {
    if (key === "deck" || key === "commanders") return false;
    if (key === "pool") return value !== "any";
    return typeof value === "number" || (Array.isArray(value) && value.length > 0);
  });

async function tryReadRequest(text: string, context: ChatContext): Promise<DeckKitReadRequestResult | null> {
  try {
    return await readRequest(text, context);
  } catch (error) {
    if (context.signal.aborted || (error as Error).name === "AbortError") throw error;
    return null;
  }
}

export async function answerWish(
  text: string,
  context: ChatContext,
): Promise<{ intent: Extract<ChatIntent, { kind: "build" }>; answer: ChatAnswer } | null> {
  if (text.length > READ_REQUEST_MAX_LENGTH) return null;
  const result = await tryReadRequest(text, context);
  if (!result) return null;
  if (result.status === "ready") {
    if (result.request.deck !== "new" || !holdsWish(result.request)) return null;
  } else if (result.status === "question") {
    const [question] = result.questions;
    if (result.questions.length !== 1 || !question?.commanderPrompt || question.choices.length === 0) return null;
    // The first answer can hide words the reader didn't understand, so the chosen text must read whole.
    const again = await tryReadRequest(question.choices[0]!.text, context);
    if (again?.status !== "ready" || again.request.deck !== "new") return null;
  } else {
    return null;
  }
  const intent: Extract<ChatIntent, { kind: "build" }> = { kind: "build", request: text };
  return { intent, answer: await answerRead(result, intent, context) };
}
