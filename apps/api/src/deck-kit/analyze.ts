/// <reference path="./mana-kit-modules.d.ts" />

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type {
  DeckKitAnalysis,
  DeckDrawConsistency,
  DeckKitAnalyzeInput,
  DeckKitAnalyzeResult,
  DeckKitBracketFirm,
  DeckKitBracketCountCards,
  DeckKitBracketResult,
  DeckKitBracketRule,
  DeckKitBuildResult,
  DeckKitBuildWishes,
  DeckKitManaResult,
  DeckKitPins,
  DeckKitPreconMetric,
  DeckKitProposal,
  DeckKitProposalsResult,
  DeckKitTableFitResult,
  DeckKitTableFitRow,
  DeckKitWinTurn,
  DeckManaPips,
  SocialPolicy,
} from "@mtg-tool/shared";
import * as kitAnalysis from "../../../../packages/deck-kit/lib/analysis.mjs";
import { isPermanentFastMana } from "../../../../packages/deck-kit/lib/bracket-policy.mjs";
import { loadCedhSignal } from "../../../../packages/deck-kit/lib/cedh-signal.mjs";
import {
  loadCachedDeckSpellbook,
  refreshDeckSpellbook,
  spellbookCacheIdentity,
  spellbookDeckHash,
} from "../../../../packages/deck-kit/lib/combos.mjs";
import { type KitCard, loadOracleTags, parseCards } from "../../../../packages/deck-kit/lib/data.mjs";
import type { ResolvedBuildPool } from "../../../../packages/deck-kit/lib/deck-builder.mjs";
import {
  ambiguousDeckCards,
  parseDeckText,
  type ResolvedDeck,
  resolveDeck,
} from "../../../../packages/deck-kit/lib/deck.mjs";
import { COMMANDER_PROFILE, formatProfileIdentity } from "../../../../packages/deck-kit/lib/format-profile.mjs";
import { loadForgeLists } from "../../../../packages/deck-kit/lib/forge-lists.mjs";
import { manaPipsAndSources as kitManaPipsAndSources } from "../../../../packages/deck-kit/lib/mana-pips-sources.mjs";
import {
  manaClassification,
  manaSourceLedger as kitManaSourceLedger,
} from "../../../../packages/deck-kit/lib/mana-sources.mjs";
import {
  loadReviewedSocialFlags,
  socialExclusionConflicts,
  socialFlagReport,
  socialPolicyEvidence,
} from "../../../../packages/deck-kit/lib/social-policy.mjs";
import { isBasicLand } from "../../../../packages/deck-kit/lib/util.mjs";
import { bracketWhy, type KitCombo } from "./bracket-why.js";
import type { BuildWorkerData, BuildWorkerResult } from "./build-worker.js";
import type { DrawWorkerData, DrawWorkerResult } from "./draw-worker.js";

export { spellbookCacheIdentity };

const kitLibDir = fileURLToPath(new URL("../../../../packages/deck-kit/lib/", import.meta.url));
const { analyzeDeck, manaPips } = kitAnalysis as typeof kitAnalysis & {
  manaPips: (cost: DeckKitManaRuntime.Card["mana_cost"]) => DeckKitManaRuntime.Pips | null;
};
// The scripts check also loads the kit with allowJs, where destructured defaults narrow the inferred signature.
const manaSourceLedger = kitManaSourceLedger as unknown as DeckKitManaRuntime.SourceLedger;
const classifyMana = manaClassification as unknown as (
  entries: { card: DeckKitManaRuntime.Card; quantity: number }[],
  options: { commanders: DeckKitManaRuntime.Card[] },
) => { conditionalSources: string[]; unclassifiedSources: string[]; unclassifiedDemand: string[] };
type ManaPipRuntime = {
  pips: DeckKitManaRuntime.Pips;
  hybridPips: { colors: string; count: number }[];
  phyrexianPips: DeckKitManaRuntime.Pips;
  sources: DeckKitManaRuntime.Pips | null;
  lands: { untapped: number; tapped: number; conditional: number; unknown: number };
  notCounted: { count: number; names: string[] };
};
const manaPipsAndSources = kitManaPipsAndSources as unknown as (
  entries: { card: DeckKitManaRuntime.Card; quantity: number }[],
  options: {
    unknown: { name: string; quantity: number }[];
    identity: string[] | null;
    players: number | null;
  },
) => ManaPipRuntime;

// The kit's .d.mts predates the bracket projection (#617), so name the fields this adapter reads.
type BracketAnalysis = ReturnType<typeof analyzeDeck> & {
  bracket: {
    estimate: {
      low: number;
      high: number;
      text: string;
      basis: string;
      unknowns: string[];
      verdict: { status: "known" | "unknown"; unchecked: string[] };
      axes: { warp: { reasons: string[] } };
      firm: DeckKitBracketFirm;
      rules_version: string;
      win_turn: DeckKitWinTurn;
    };
    brackets: { number: number; status: "flagged" | "confirmed" | "possible"; rules: DeckKitBracketRule[] }[];
    sources: { name: string; date: string | null }[];
    counts: { massLandDenial?: number; extraTurns?: number; twoCardCombos?: number };
    countCards?: DeckKitBracketCountCards;
  };
  gameChangers: { name: string; quantity: number }[];
  combos: { known: boolean; included: KitCombo[]; twoCardCombos: KitCombo[] };
};

type KitSuggestion = {
  status: DeckKitProposal["status"];
  cut: { name: string };
  add: { name: string; price: { market_price: number | null } };
  target: DeckKitProposal["target"];
  reason_summary: string | null;
  rationale: string;
  provisional_reasons: string[];
};

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

// Pin the whole lib: analysis imports most of it and reads the reviewed-*.json data from there.
export async function kitLibSha256(): Promise<string> {
  const hash = createHash("sha256");
  const files = (await readdir(kitLibDir)).filter((name) => name.endsWith(".mjs") || name.endsWith(".json")).sort();
  for (const name of files)
    hash
      .update(name)
      .update("\0")
      .update(await readFile(join(kitLibDir, name)))
      .update("\0");
  return `sha256:${hash.digest("hex")}`;
}

function projectAnalysis(analysis: ReturnType<typeof analyzeDeck>): DeckKitAnalysis {
  return {
    commanders: analysis.commanders,
    colorIdentity: analysis.colorIdentity,
    total: analysis.total,
    unknownCards: analysis.unknownCards,
    unknownNames: analysis.unknownNames,
    lands: analysis.lands,
    spellLands: analysis.spellLands,
    nonlandAverageMv: analysis.nonlandAverageMv,
    nonlandMvCards: analysis.nonlandMvCards,
    counts: analysis.counts,
    tapped: {
      always: analysis.tapped.always,
      conditional: analysis.tapped.conditional,
      fetch: analysis.tapped.fetch,
      probability: analysis.tapped.probability,
    },
    precon: {
      status: analysis.precon.status,
      failing: analysis.precon.failing,
      unknown: analysis.precon.unknown,
      unreviewed: analysis.precon.unreviewed,
      metrics: (analysis.precon.metrics as DeckKitPreconMetric[]).map(
        ({ key, label, value, pass, status, note, target }) => ({
          key,
          label,
          value,
          pass,
          status,
          note,
          target,
        }),
      ),
    },
    combosKnown: analysis.combos.known,
    gaps: analysis.gaps,
  };
}

// Keyed by dir + mtime + size so an edited or replaced cards.json reloads.
let cardDataCache: {
  dir: string;
  mtimeMs: number;
  size: number;
  cards: KitCard[];
  sha256: string;
} | null = null;

/** The card-file identity `loadCardData` reloads on, without parsing the file. */
export async function cardDataIdentity(cardDataDir: string): Promise<string | null> {
  const info = await stat(join(cardDataDir, "cards.json")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return info ? `${info.mtimeMs}:${info.size}` : null;
}

async function evidenceFileIdentity(dataDir: string, name: string): Promise<string> {
  const bytes = await readFile(join(dataDir, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "missing" as const;
    return "unreadable" as const;
  });
  return typeof bytes === "string" ? bytes : sha256(bytes);
}

/** Identity of the local bracket evidence files without parsing them; unreadable files stay openable. */
export async function bracketEvidenceIdentity(dataDir: string): Promise<string> {
  const [tags, forge, cedh] = await Promise.all([
    evidenceFileIdentity(dataDir, "oracle-tags.json"),
    evidenceFileIdentity(dataDir, "forge-lists.json"),
    loadCedhSignal(dataDir).then((signal) => (signal ? sha256(JSON.stringify(signal)) : null)),
  ]);
  return JSON.stringify([tags, forge, cedh]);
}
async function loadCardData(cardDataDir: string) {
  const file = join(cardDataDir, "cards.json");
  const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (cardDataCache?.dir === cardDataDir && cardDataCache.mtimeMs === info.mtimeMs && cardDataCache.size === info.size)
    return cardDataCache;

  const bytes = await readFile(file);
  const cardSha256 = sha256(bytes);
  const cards = parseCards(bytes.toString("utf8"), file);
  cardDataCache = { dir: cardDataDir, mtimeMs: info.mtimeMs, size: info.size, cards, sha256: cardSha256 };
  return cardDataCache;
}

/** Cards from the same cached snapshot the build and analysis workers read. */
export async function loadDeckRequestCards(cardDataDir: string): Promise<KitCard[] | null> {
  const data = await loadCardData(cardDataDir);
  return data?.cards ?? null;
}

async function loadCommanderList(
  input: DeckKitAnalyzeInput,
  mainDeckOnly = false,
): Promise<
  | {
      status: "ok";
      deck: ResolvedDeck;
      cards: KitCard[];
      commanderCount: number;
      cardSha256: string;
    }
  | Exclude<DeckKitAnalyzeResult, { status: "ok" }>
> {
  if (input.profileId !== COMMANDER_PROFILE.id) return { status: "unsupported-profile", profileId: input.profileId };

  const data = await loadCardData(input.cardDataDir);
  if (!data) return { status: "missing-card-cache" };
  const cards = data.cards;

  const parsed =
    input.listText != null
      ? parseDeckText(input.listText)
      : {
          entries: input.entries.map((entry) => ({
            ...entry,
            setCode: null,
            collectorNumber: null,
            finish: null,
            section: entry.section ?? "main",
            raw: entry.inputName,
          })),
        };

  if (mainDeckOnly) {
    parsed.entries = parsed.entries.filter(({ section }) => section === "commander" || section === "main");
  }
  const ambiguous = ambiguousDeckCards(parsed, cards);
  if (ambiguous.length) return { status: "ambiguous-card", cards: ambiguous };

  return {
    status: "ok",
    deck: resolveDeck(parsed, cards),
    cards,
    commanderCount: parsed.entries.filter(({ section }) => section === "commander").length,
    cardSha256: data.sha256,
  };
}

async function deckKitPins(cardSha256: string): Promise<DeckKitPins> {
  const profile = formatProfileIdentity(COMMANDER_PROFILE);
  return {
    kit: { libSha256: await kitLibSha256() },
    cardData: { sha256: cardSha256 },
    profile: { id: profile.id, version: profile.version, hash: profile.hash },
  };
}

export async function buildForList(
  input: DeckKitAnalyzeInput,
  bracket: number | undefined,
  signal: AbortSignal,
  readOwnedCounts?: (oracleIds: string[]) => ReadonlyMap<string, number>,
  newCardsBudget?: number,
  wishes?: DeckKitBuildWishes,
): Promise<DeckKitBuildResult | { error: string }> {
  const loaded = await loadCommanderList(input, true);
  signal.throwIfAborted();
  if (loaded.status !== "ok") return loaded;
  if (!loaded.cards.length) return { status: "missing-card-cache" };
  if (loaded.deck.commanders.length !== loaded.commanderCount) {
    return { error: "A commander is missing from the deck-kit card data." };
  }

  const { cards, deck } = loaded;
  let ownedPool: ResolvedBuildPool | undefined;
  if (readOwnedCounts) {
    const byOracle = new Map(cards.flatMap((card) => (card.oracle_id ? [[card.oracle_id, card] as const] : [])));
    const counts = readOwnedCounts([...byOracle.keys()]);
    const matched: ResolvedBuildPool["matched"] = [];
    for (const [oracleId, quantity] of counts) {
      const card = byOracle.get(oracleId);
      if (card && quantity > 0) matched.push({ card, name: card.name, quantity, lots: [] });
    }
    ownedPool = {
      matched,
      basics: matched.filter(({ card }) => isBasicLand(card)),
      matchedQuantity: matched.reduce((total, { quantity }) => total + quantity, 0),
      unmatched: [],
    };
  }

  const cardFile = join(input.cardDataDir, "cards.json");
  const bytes = await readFile(cardFile, { signal }).catch(() => null);
  signal.throwIfAborted();
  // If the cache changed mid-request, keep using the resolved and pinned snapshot.
  const transferable =
    bytes && bytes.byteLength === bytes.buffer.byteLength && sha256(bytes) === loaded.cardSha256 ? bytes : null;
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(new URL(`./build-worker.${extension}`, import.meta.url), {
    execArgv: [],
    transferList: transferable ? [transferable.buffer] : [],
    workerData: {
      cards: transferable ? { bytes: transferable, file: cardFile } : cards,
      cardDataDir: input.cardDataDir,
      commanders: deck.commanders.map(({ card }) => card.name),

      pool: ownedPool,
      bracket,
      newCardsBudget,
      wishes,
    } satisfies BuildWorkerData,
  });
  const result = await new Promise<BuildWorkerResult>((resolve, reject) => {
    let outcome: BuildWorkerResult | undefined;
    let failure: Error | undefined;
    const cancel = () => {
      void worker.terminate();
    };
    signal.addEventListener("abort", cancel, { once: true });
    worker.once("message", (message: BuildWorkerResult) => {
      outcome = message;
    });
    worker.once("error", (error) => {
      failure = error;
    });
    worker.once("exit", (code) => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) reject(signal.reason);
      else if (failure || code !== 0 || !outcome)
        reject(failure ?? new Error(`Deck build worker exited with code ${code}`));
      else resolve(outcome);
    });
  });
  if ("error" in result) return result;
  return { status: "ok", takes: result.takes, pins: await deckKitPins(loaded.cardSha256) };
}

export async function analyzeCommanderList(input: DeckKitAnalyzeInput): Promise<DeckKitAnalyzeResult> {
  const loaded = await loadCommanderList(input);
  if (loaded.status !== "ok") return loaded;
  // speed:false keeps the 5-seed goldfish axis off this request; the projection carries floors and composition.
  const analysis = await analyzeWithBracketEvidence(loaded.deck, input.cardDataDir);
  return { status: "ok", analysis: projectAnalysis(analysis), pins: await deckKitPins(loaded.cardSha256) };
}

export async function drawConsistencyForList(
  input: DeckKitAnalyzeInput,
  versionId: string,
): Promise<DeckDrawConsistency> {
  const loaded = await loadCommanderList(input, true);
  if (loaded.status !== "ok" || loaded.deck.unknown.length > 0) return { state: "unknown" };

  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(new URL(`./draw-worker.${extension}`, import.meta.url), {
    execArgv: [],
    workerData: {
      deck: loaded.deck,
      propertiesFile: join(input.cardDataDir, `${versionId}.properties.json`),
    } satisfies DrawWorkerData,
  });
  const result = await new Promise<DrawWorkerResult>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Draw consistency worker exited without a result (${code})`)));
  });
  if (!result.metrics) return { state: "unknown" };
  const pins = await deckKitPins(loaded.cardSha256);
  return {
    state: "known",
    ...result.metrics,
    pins: {
      ...pins,
      ...(result.cardPropertiesSha256 ? { cardPropertiesSha256: result.cardPropertiesSha256 } : {}),
    },
  };
}

export async function manaPipsForList(input: DeckKitAnalyzeInput): Promise<DeckManaPips> {
  const loaded = await loadCommanderList(input, true);
  if (loaded.status !== "ok") return { state: "unknown" };
  const commanders: DeckKitManaRuntime.Card[] = loaded.deck.commanders.map(({ card }) => card);
  const identityKnown =
    commanders.length > 0 &&
    commanders.length === loaded.commanderCount &&
    commanders.every((card) => Array.isArray(card.color_identity));
  const identity = identityKnown ? [...new Set(commanders.flatMap((card) => card.color_identity ?? []))] : null;
  const { sources, ...counts } = manaPipsAndSources(loaded.deck.entries, {
    unknown: loaded.deck.unknown,
    identity,
    players: 4,
  });
  const known =
    Object.values(counts.pips).some((count) => count > 0) ||
    Object.values(sources ?? {}).some((count) => count > 0) ||
    counts.lands.untapped + counts.lands.tapped + counts.lands.conditional > 0;
  return known ? { state: "known", ...counts, ...(sources ? { sources } : {}) } : { state: "unknown" };
}

async function analyzeWithBracketEvidence(deck: ResolvedDeck, dataDir: string) {
  const evidence = deck.unknown.length === 0 ? await loadCachedDeckSpellbook(deck, dataDir).catch(() => null) : null;
  const [cedhSignal, tags, forgeLists] = await Promise.all([
    loadCedhSignal(dataDir),
    loadOracleTags(dataDir),
    loadForgeLists(dataDir),
  ]);
  const options = { ...evidence, cedhSignal, tags, forgeLists, profile: COMMANDER_PROFILE, speed: false };
  return analyzeDeck(deck, options);
}

export async function bracketForList(input: DeckKitAnalyzeInput): Promise<DeckKitBracketResult> {
  const loaded = await loadCommanderList(input);
  if (loaded.status !== "ok") return loaded;
  const analysis = (await analyzeWithBracketEvidence(loaded.deck, input.cardDataDir)) as BracketAnalysis;
  const { estimate, brackets, sources, counts, countCards } = analysis.bracket;
  const { why, combos } = bracketWhy({
    bracket: estimate.firm.bracket,
    reasons: estimate.axes.warp.reasons,
    tournament: estimate.firm.reasons[0]?.startsWith("cEDH decklist overlap") === true,
    fastMana: loaded.deck.entries.filter(({ card }) => isPermanentFastMana(card)).map(({ card }) => card.name),
    massLandDenial: countCards?.massLandDenial ?? [],
    extraTurns: countCards?.extraTurns ?? [],
    twoCardCombos: analysis.combos.twoCardCombos,
    allCombos: analysis.combos.included,
  });
  return {
    status: "ok",
    bracket: {
      low: estimate.low,
      high: estimate.high,
      text: estimate.text,
      verdict: { status: estimate.verdict.status, unchecked: estimate.verdict.unchecked },
      basis: estimate.basis,
      unknowns: estimate.unknowns,
      warpReasons: estimate.axes.warp.reasons,
      levels: brackets.map(({ number, status, rules }) => ({
        number,
        status,
        rules: rules.map(({ id, label, status, detail, source }) => ({ id, label, status, detail, source })),
      })),
      gameChangers: analysis.gameChangers,
      massLandDenialCount: counts.massLandDenial,
      extraTurnCount: counts.extraTurns,
      twoCardComboCount: counts.twoCardCombos,
      countCards,
      ...(why.length ? { why } : {}),
      ...(counts.twoCardCombos === undefined ? {} : { combos }),
      sources,
      firm: estimate.firm,
      rulesVersion: estimate.rules_version,
      winTurn: estimate.win_turn,
    },
    pins: await deckKitPins(loaded.cardSha256),
  };
}

const SPELLBOOK_REFRESH_TIMEOUT_MS = 10_000;
const SPELLBOOK_FAILURE_RETRY_MS = 60 * 60 * 1000;
const spellbookRefreshes = new Map<string, Promise<void>>();
const spellbookFailures = new Map<string, number>();

/**
 * Fill the cached Spellbook evidence for one exact deck list, then project the
 * bracket again. One shared in-flight refresh per list; a failed list waits an
 * hour before another outbound attempt. Failure keeps the unchecked result.
 */
export async function refreshBracketForList(
  input: DeckKitAnalyzeInput,
  onFailure?: (error: unknown) => void,
): Promise<DeckKitBracketResult> {
  const loaded = await loadCommanderList(input);
  if (loaded.status !== "ok") return loaded;
  const key = `${input.cardDataDir}\0${spellbookDeckHash(loaded.deck)}`;
  const failedAt = spellbookFailures.get(key);
  if (failedAt === undefined || Date.now() - failedAt >= SPELLBOOK_FAILURE_RETRY_MS) {
    let running = spellbookRefreshes.get(key);
    if (!running) {
      running = refreshDeckSpellbook(loaded.deck, {
        dataDir: input.cardDataDir,
        timeoutMs: SPELLBOOK_REFRESH_TIMEOUT_MS,
        attempts: 1,
      })
        .then(
          () => {
            spellbookFailures.delete(key);
          },
          (error: unknown) => {
            spellbookFailures.set(key, Date.now());
            onFailure?.(error);
          },
        )
        .finally(() => spellbookRefreshes.delete(key));
      spellbookRefreshes.set(key, running);
    }
    if (running) await running;
  }
  return bracketForList(input);
}

type NamedCards = { name: string; quantity: number }[];
type TableFitAnalysis = ReturnType<typeof analyzeDeck> & {
  roles: Record<"massLandDenial" | "extraTurns", { cards?: NamedCards }>;
  landInterference?: { cards?: NamedCards };
  bracket: { warp_info: Record<"stax" | "free_interaction", { cards?: NamedCards }> | null };
};

function mergeNamed(...lists: (NamedCards | undefined)[]): NamedCards {
  const byName = new Map<string, NamedCards[number]>();
  for (const card of lists.flatMap((list) => list ?? [])) byName.set(card.name, byName.get(card.name) ?? card);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Read-only table fit: the saved policy against the kit's existing evidence, never a ranking or a rejection (#621). */
export async function tableFitForList(
  input: DeckKitAnalyzeInput,
  policy: SocialPolicy,
): Promise<DeckKitTableFitResult> {
  const loaded = await loadCommanderList(input);
  if (loaded.status !== "ok") return loaded;
  const analysis = analyzeDeck(loaded.deck, { profile: COMMANDER_PROFILE, speed: false }) as TableFitAnalysis;
  const evidence = socialPolicyEvidence(analysis);
  const warp = analysis.bracket.warp_info;
  const row = (
    area: DeckKitTableFitRow["area"],
    preference: DeckKitTableFitRow["preference"],
    fact: { count: number | null; known: boolean },
    cards: NamedCards | null,
    detail: string,
  ): DeckKitTableFitRow => {
    const known = fact.known && fact.count !== null;
    const status =
      preference === "neutral"
        ? "neutral"
        : !known
          ? "unknown"
          : preference === "avoid" && (fact.count ?? 0) > 0
            ? "conflict"
            : "fits";
    return { area, preference, count: known ? fact.count : null, cards: known ? cards : null, status, detail };
  };
  const { massLandDenial, chainedExtraTurns, combos, saltFlags } = evidence;
  const areas = [
    row(
      "massLandDenial",
      policy.massLandDenial,
      massLandDenial,
      mergeNamed(analysis.roles.massLandDenial.cards, analysis.landInterference?.cards),
      "Mass land denial and land interference",
    ),
    row(
      "chainedExtraTurns",
      policy.chainedExtraTurns,
      chainedExtraTurns,
      mergeNamed(analysis.roles.extraTurns.cards),
      "Extra turns; chaining is not assessed",
    ),
    // The adapter never runs Spellbook, so combos stay unknown.
    row("combos", policy.comboTolerance, { count: combos.two_card, known: false }, null, "Combo check not run"),
    row("stax", policy.saltFlags.stax, saltFlags.stax, warp ? mergeNamed(warp.stax.cards) : null, "Stax"),
    row(
      "freeInteraction",
      policy.saltFlags.freeInteraction,
      saltFlags.freeInteraction,
      warp ? mergeNamed(warp.free_interaction.cards) : null,
      "Free interaction",
    ),
  ];
  const names = [...loaded.deck.commanders, ...loaded.deck.main].map(({ card }) => card.name);
  let document: unknown = null;
  try {
    document = loadReviewedSocialFlags();
  } catch {
    // An unreadable reviewed table leaves timing unknown rather than clear.
  }
  // The scripts check infers the kit's `document = null` default as `null`, so cast to satisfy both programs.
  const flags = socialFlagReport(loaded.deck, { document } as { document: null }).rows;
  const timing = (flag: string) => {
    const rows = flags.filter((candidate) => candidate.flag === flag);
    return { status: rows.length ? ("advisory" as const) : ("unknown" as const), rows };
  };
  return {
    status: "ok",
    tableFit: {
      areas,
      excluded: socialExclusionConflicts(policy, names),
      flags,
      timing: { longTurns: timing("long_turn"), earlyCombo: timing("fast_combo") },
    },
    pins: await deckKitPins(loaded.cardSha256),
  };
}

export async function proposalsForList(input: DeckKitAnalyzeInput): Promise<DeckKitProposalsResult> {
  const loaded = await loadCommanderList(input, true);
  if (loaded.status !== "ok") return loaded;
  const { deck, cards, cardSha256 } = loaded;
  // @ts-ignore The kit has no declaration for this module. The desktop bundle traces the literal import.
  const suggestionModule = await import("../../../../packages/deck-kit/lib/suggestions.mjs");
  const { buildSuggestions } = suggestionModule as unknown as {
    buildSuggestions(input: {
      deck: ResolvedDeck;
      cards: typeof cards;
      limit: number;
      maxCandidates: number;
      speed: boolean;
    }): {
      proposals: KitSuggestion[];
    };
  };
  // shortcut: check up to five candidate adds per target to keep local requests responsive, reconsider with background analysis.
  // The draft evaluator's 5-seed speed sim costs ~1.4 s per pair and does not rank these swaps (#1019, #1303).
  const { proposals } = buildSuggestions({ deck, cards, limit: 5, maxCandidates: 5, speed: false });
  return {
    status: "ok",
    proposals: proposals.map(({ status, cut, add, target, reason_summary, rationale, provisional_reasons }) => ({
      id: JSON.stringify([cut.name, add.name]),
      status,
      // The kit evaluates one copy, even when the selected row has several copies.
      cut: { name: deck.main.find(({ card }) => card.name === cut.name)?.inputName ?? cut.name, quantity: 1 },
      add: { name: add.name, oracleId: null, priceUsd: add.price.market_price?.toString() ?? null },
      target: target && { label: target.label, before: target.before, after: target.after, improved: target.improved },
      reasonSummary: reason_summary,
      rationale: [rationale],
      provisionalReasons: provisional_reasons,
    })),
    pins: await deckKitPins(cardSha256),
  };
}

export async function manaLedgerForList(input: DeckKitAnalyzeInput): Promise<DeckKitManaResult> {
  const loaded = await loadCommanderList(input, true);
  if (loaded.status !== "ok") return loaded;
  const { deck, commanderCount } = loaded;
  const commanders: DeckKitManaRuntime.Card[] = deck.commanders.map(({ card }) => card);
  const identityKnown =
    commanders.length > 0 &&
    commanders.length === commanderCount &&
    commanders.every((card) => Array.isArray(card.color_identity));
  const identity = identityKnown ? [...new Set(commanders.flatMap((card) => card.color_identity ?? []))] : [];
  const counted = new Map<
    DeckKitManaRuntime.Card,
    { card: DeckKitManaRuntime.Card; inputName: string; quantity: number }
  >();
  for (const { card, inputName, quantity } of deck.entries) {
    const existing = counted.get(card);
    if (existing) existing.quantity += quantity;
    else counted.set(card, { card, inputName, quantity });
  }
  const entries = [...counted.values()];
  const { colors, by_cast_turn, target, model } = manaSourceLedger(entries, {
    identity,
    commanders,
    pipsOf: (card) => manaPips(card.mana_cost),
  });
  const { conditionalSources, unclassifiedSources, unclassifiedDemand } = classifyMana(entries, { commanders });
  return {
    status: "ok",
    ledger: {
      colors,
      by_cast_turn,
      target,
      model,
      identityKnown,
      inputNames: Object.fromEntries(entries.map(({ card, inputName }) => [card.name, inputName])),
      unknownNames: deck.unknown.map(({ name }) => name),
      conditionalSources,
      unclassifiedSources,
      unclassifiedDemand,
    },
    pins: await deckKitPins(loaded.cardSha256),
  };
}
