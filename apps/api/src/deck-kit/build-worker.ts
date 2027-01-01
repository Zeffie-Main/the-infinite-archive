import { parentPort, workerData } from "node:worker_threads";
import type { DeckKitBuildTake, DeckKitBuildWishes } from "@mtg-tool/shared";
import { ROLE_LABELS } from "../../../../packages/deck-kit/lib/analysis.mjs";
import { loadCedhSignal } from "../../../../packages/deck-kit/lib/cedh-signal.mjs";
import { loadCommanderCards } from "../../../../packages/deck-kit/lib/commander-cards.mjs";
import { type KitCard, loadOracleTags, parseCards } from "../../../../packages/deck-kit/lib/data.mjs";
import type { ResolvedDeck } from "../../../../packages/deck-kit/lib/deck.mjs";
import { buildDecks, type ResolvedBuildPool } from "../../../../packages/deck-kit/lib/deck-builder.mjs";
import { loadForgeLists } from "../../../../packages/deck-kit/lib/forge-lists.mjs";
import { loadRefs } from "../../../../packages/deck-kit/lib/refs.mjs";
import { loadRoleStore, roleReviewDocument } from "../../../../packages/deck-kit/lib/role-store.mjs";

export interface BuildWorkerData {
  cards: KitCard[] | { bytes: Uint8Array; file: string };
  /** Resolved by the app, never supplied by the request body. */
  cardDataDir: string;
  commanders: string[];
  partialDeck?: ResolvedDeck;
  pool?: ResolvedBuildPool;
  bracket?: number;
  newCardsBudget?: number;
  wishes?: DeckKitBuildWishes;
}

export type BuildWorkerResult = { takes: DeckKitBuildTake[] } | { error: string };

export interface BuildOpenNote {
  code: string;
  message?: string;
  actual?: number;
  needed?: number;
  unknown_cards?: string[];
  color?: string;
  type?: string;
  theme?: string;
  role?: string;
  name?: string;
  min?: number;
  max?: number;
}

export interface BuildOpenOptions {
  bracket?: number | null;
  noGos?: readonly string[];
  maxPerCard?: number | null;
  maxTotal?: number | null;
  paidCards?: readonly { name: string; paid_copies: number; unit_price: number | null }[];
}

const COLOR_NAMES: Record<string, string> = { W: "white", U: "blue", B: "black", R: "red", G: "green" };
const AMOUNT_NOUNS: Record<string, [string, string]> = {
  ramp: ["ramp card", "ramp cards"],
  draw: ["card draw spell", "card draw spells"],
  removal: ["removal spell", "removal spells"],
  wipes: ["board wipe", "board wipes"],
  tutors: ["tutor", "tutors"],
};
const amountNoun = (role: string, count: number) => {
  const nouns = AMOUNT_NOUNS[role];
  if (!nouns) return role;
  return count === 1 ? nouns[0] : nouns[1];
};
const money = (value: number) => `$${value.toFixed(2)}`;
const THEME_TYPE = /^[A-Z][A-Za-z]*(?:[' -][A-Z][A-Za-z]*)*$/;

function themeType(value: unknown): string | null {
  return typeof value === "string" && value.length <= 60 && THEME_TYPE.test(value) ? value : null;
}

export function openSentences(notes: readonly BuildOpenNote[], options: BuildOpenOptions = {}): string[] {
  const byCode = new Map<string, BuildOpenNote[]>();
  for (const note of notes) {
    const entries = byCode.get(note.code);
    if (entries) entries.push(note);
    else byCode.set(note.code, [note]);
  }
  const all = (code: string) => byCode.get(code) ?? [];
  const has = (code: string) => byCode.has(code);
  const valued = <K extends "actual" | "needed">(code: string, keys: readonly K[]) =>
    all(code).find((note) => keys.every((key) => note[key] != null));
  const sentences: string[] = [];

  if (has("count")) {
    const note = valued("count", ["actual", "needed"]);
    if (note && note.actual != null && note.needed != null)
      sentences.push(`The deck has ${note.actual} of ${note.needed} cards.`);
  }

  const requestedLands = valued("requested-lands", ["actual"]);
  if (requestedLands) {
    sentences.push(`The deck has ${requestedLands.actual} lands, as you asked. Most decks like this run 37 or 38.`);
  }
  for (const note of all("requested-amount")) {
    if (!note.role || note.actual == null) continue;
    if (note.min != null && note.max != null) {
      const asked =
        note.min === note.max
          ? `exactly ${note.min} ${amountNoun(note.role, note.min)}`
          : `between ${note.min} and ${note.max} ${amountNoun(note.role, note.max)}`;
      sentences.push(`You asked for ${asked}. This deck has ${note.actual}.`);
    } else if (note.min != null) {
      sentences.push(
        `You asked for at least ${note.min} ${amountNoun(note.role, note.min)}. This deck has ${note.actual}.`,
      );
    } else if (note.max != null) {
      sentences.push(
        `You asked for at most ${note.max} ${amountNoun(note.role, note.max)}. This deck has ${note.actual}.`,
      );
    }
  }
  for (const note of all("requested-type-amount")) {
    if (note.message) sentences.push(note.message);
  }
  for (const note of all("requested-amount-below")) {
    if (!note.role || note.actual == null || note.needed == null) continue;
    sentences.push(
      `The deck has ${note.actual} ${amountNoun(note.role, note.actual)}, as you asked. Most decks like this run ${note.needed} or more.`,
    );
  }
  const staying = [...new Set(all("requested-amount-stays").flatMap(({ name }) => (name ? [name] : [])))];
  if (staying.length) {
    const more = staying.length - 5;
    const names = more > 1 ? `${staying.slice(0, 5).join(", ")} and ${more} more` : staying.join(", ");
    sentences.push(`Already in the deck, so ${staying.length === 1 ? "it stays" : "they stay"}: ${names}.`);
  }
  const missedLands = valued("complexity-lands", ["actual", "needed"]);
  if (missedLands) {
    sentences.push(`The deck has ${missedLands.actual} lands instead of the ${missedLands.needed} you asked for.`);
  }
  if (has("complexity-curve")) sentences.push("The average mana value is higher than you asked for.");
  if (has("complexity-curve-unknown")) sentences.push("The average mana value couldn't be checked.");

  const candidates = valued("request-limit-candidates", ["actual", "needed"]);
  if (candidates) {
    const { actual, needed } = candidates;
    sentences.push(
      actual === 0
        ? "No cards fit your limits."
        : `Only ${actual} ${actual === 1 ? "card fits" : "cards fit"} your limits, and the deck needs ${needed}.`,
    );
  }
  const roles = new Set(
    all("request-limit-floor").flatMap(({ role }) =>
      role && Object.hasOwn(ROLE_LABELS, role) ? [ROLE_LABELS[role]] : [],
    ),
  );
  if (roles.size) sentences.push(`Your limits leave too few cards for: ${[...roles].join(", ")}.`);

  for (const code of ["type-excluded", "type-not-allowed", "rarity-not-allowed", "rarity-unknown"]) {
    for (const { message } of all(code)) {
      const at = message?.lastIndexOf(": ") ?? -1;
      if (message && at >= 0) {
        const name = message.slice(0, at);
        sentences.push(
          code === "rarity-unknown"
            ? `${name} stays in the deck, but its rarity couldn't be checked.`
            : `${name} stays in the deck, but it breaks your ${code.startsWith("type") ? "card type" : "rarity"} limit.`,
        );
      }
    }
  }

  if (has("keep-missing")) {
    const names = new Set<string>();
    for (const { message } of all("keep-missing")) {
      const at = message?.indexOf(": ") ?? -1;
      if (at >= 0 && message) names.add(message.slice(at + 2).trim());
    }
    if (names.size) sentences.push(`No room for: ${[...names].join(", ")}.`);
  }

  if (has("per-card-budget") && options.maxPerCard != null) {
    const cards = new Set<string>();
    for (const { name, paid_copies, unit_price } of options.paidCards ?? []) {
      if (paid_copies > 0 && unit_price != null && unit_price > options.maxPerCard)
        cards.add(`${name} (${money(unit_price)})`);
    }
    if (cards.size) sentences.push(`More than ${money(options.maxPerCard)} each: ${[...cards].join(", ")}.`);
  }

  if (has("total-budget")) {
    const note = valued("total-budget", ["actual", "needed"]);
    if (note && note.actual != null && note.needed != null)
      sentences.push(`The cards cost ${money(note.actual)}, more than your ${money(note.needed)}.`);
  }

  if (has("price-unknown-required")) {
    const names = new Set<string>();
    for (const { unknown_cards } of all("price-unknown-required")) {
      for (const name of unknown_cards ?? []) if (name) names.add(name);
    }
    if (names.size) {
      const list = [...names];
      sentences.push(
        `No price known for: ${list.join(", ")}. ${list.length === 1 ? "It isn't" : "They aren't"} counted in the total.`,
      );
    }
  }

  if (has("price-unknown") && (options.maxTotal != null || options.maxPerCard != null)) {
    sentences.push("Some cards have no known price, so the total isn't certain.");
  }

  if (has("pool") || has("pool-candidates")) {
    sentences.push("Your cards don't have enough fitting cards for the whole deck.");
  }

  if (has("pool-basics")) {
    const parts = new Set<string>();
    for (const { message } of all("pool-basics")) {
      const text = message?.replaceAll(" more owned copies needed", "").trim();
      if (text) parts.add(text);
    }
    if (parts.size) sentences.push(`You need more basic lands: ${[...parts].join(", ")}.`);
  }

  if (has("commander-color-sources")) {
    const colors = new Set<string>();
    for (const { color } of all("commander-color-sources")) {
      const name = color ? COLOR_NAMES[color] : undefined;
      if (name) colors.add(name);
    }
    if (colors.size) {
      const list = [...colors];
      const text = list.reduce((line, color, index) => {
        if (index === 0) return color;
        return `${line}${index === list.length - 1 ? " or " : ", "}${color}`;
      }, "");
      sentences.push(`No land makes ${text} mana.`);
    }
  }

  if (has("bracket") && options.bracket != null) {
    sentences.push(`The deck isn't bracket ${options.bracket}.`);
  }

  if (has("bracket-unknown") && options.bracket != null) {
    sentences.push(`Check the bracket before you play: it isn't confirmed as bracket ${options.bracket}.`);
  }

  const noGos = [...new Set((options.noGos ?? []).filter(Boolean).map((value) => value.replace(/-(?!card)/g, " ")))];

  if (has("no-go") && noGos.length) {
    sentences.push(`Couldn't keep out everything you didn't want: ${noGos.join(", ")}.`);
  }

  if (has("no-go-unknown") && noGos.length) {
    sentences.push(`Check for what you didn't want: ${noGos.join(", ")}.`);
  }

  const fewTypes = new Set<string>();
  for (const note of all("theme-few-cards")) {
    const type = themeType(note.type);
    if (!type || typeof note.actual !== "number" || !Number.isSafeInteger(note.actual) || note.actual < 0) continue;
    const key = type.toLowerCase();
    if (fewTypes.has(key)) continue;
    fewTypes.add(key);
    const count = note.actual;
    sentences.push(
      count === 0
        ? `0 eligible cards have the ${type} type printed.`
        : count === 1
          ? `Only 1 eligible card has the ${type} type printed.`
          : `Only ${count} eligible cards have the ${type} type printed.`,
    );
  }

  const noMatchTypes = new Set<string>();
  for (const note of all("theme-no-matches")) {
    const type = themeType(note.type);
    if (!type) continue;
    const key = type.toLowerCase();
    if (fewTypes.has(key) || noMatchTypes.has(key)) continue;
    noMatchTypes.add(key);
    sentences.push(`No cards matching ${type} were added to this deck.`);
  }

  const noRules = new Set(
    all("theme-no-rules")
      .map(({ theme }) => (typeof theme === "string" ? theme.trim() : ""))
      .filter((theme) => theme && theme.length <= 60),
  );
  for (const theme of noRules) {
    sentences.push(
      `There are no rules for the theme "${theme}" yet, so the build only looked for cards that use that word.`,
    );
  }

  if (has("legality")) {
    sentences.push("The deck breaks a format rule. Press Validate to see which.");
  }

  return sentences;
}

export function buildDecksRequest({
  partialDeck,
  commanders,
  pool,
  bracket,
  newCardsBudget,
  wishes,
}: Pick<BuildWorkerData, "partialDeck" | "commanders" | "pool" | "bracket" | "newCardsBudget" | "wishes">): Parameters<
  typeof buildDecks
>[0] {
  const maxTotal = newCardsBudget ?? wishes?.maxTotal;
  const budget =
    maxTotal != null || wishes?.maxPerCard != null
      ? {
          ...(maxTotal != null ? { maxTotal } : {}),
          ...(wishes?.maxPerCard != null ? { maxPerCard: wishes.maxPerCard } : {}),
        }
      : undefined;
  const roleCounts = wishes?.amounts?.length
    ? Object.fromEntries(
        wishes.amounts.map(({ job, min, max }) => [
          job,
          { ...(min != null ? { min } : {}), ...(max != null ? { max } : {}) },
        ]),
      )
    : undefined;
  const complexity = {
    ...(wishes?.minLands != null ? { minLands: wishes.minLands } : {}),
    ...(wishes?.maxLands != null ? { maxLands: wishes.maxLands } : {}),
    ...(wishes?.maxAverageManaValue != null ? { maxNonlandAverageMv: wishes.maxAverageManaValue } : {}),
    ...(wishes?.onlyTypes?.length ? { onlyTypes: wishes.onlyTypes } : {}),
    ...(wishes?.leaveOutTypes?.length ? { excludeTypes: wishes.leaveOutTypes } : {}),
    ...(wishes?.rarities?.length ? { rarities: wishes.rarities } : {}),
    ...(roleCounts ? { roleCounts } : {}),
    ...(wishes?.typeAmounts?.length
      ? { typeCounts: Object.fromEntries(wishes.typeAmounts.map(({ type, ...amount }) => [type, amount])) }
      : {}),
  };
  return {
    intent: partialDeck ? "fill" : "build",
    commanders,
    pool:
      newCardsBudget != null
        ? { kind: "csv-plus-buys", path: "binder" }
        : pool
          ? { kind: "csv", path: "binder" }
          : { kind: "any" },
    ...(budget ? { budget } : {}),
    ...(Object.keys(complexity).length ? { complexity } : {}),
    ...(wishes
      ? {
          themes: { preferred: wishes.themes ?? [], avoid: wishes.avoid ?? [] },
          keep: wishes.keep ?? [],
          noGos: wishes.noGos ?? [],
          socialPolicy: { excludedCards: wishes.exclude ?? [] },
        }
      : {}),
    bracket,
    variants: 1,
  };
}

async function build({
  cards,
  cardDataDir,
  commanders,
  partialDeck,
  pool,
  bracket,
  newCardsBudget,
  wishes,
}: BuildWorkerData): Promise<BuildWorkerResult> {
  try {
    const cardData = Array.isArray(cards)
      ? cards
      : parseCards(
          Buffer.from(cards.bytes.buffer, cards.bytes.byteOffset, cards.bytes.byteLength).toString("utf8"),
          cards.file,
        );
    // Load evidence in the worker so cancellation also stops the work of preparing it.
    const result = buildDecks(buildDecksRequest({ partialDeck, commanders, pool, bracket, newCardsBudget, wishes }), {
      cards: cardData,
      partialDeck,
      pool,
      strictOwnedPool: true,
      tags: await loadOracleTags(cardDataDir),
      forgeLists: loadForgeLists(cardDataDir),
      refs: await loadRefs(cardDataDir),
      commanderCards: loadCommanderCards(),
      review: roleReviewDocument(loadRoleStore(), cardData),
      cedhSignal: await loadCedhSignal(cardDataDir),
    });
    if (
      newCardsBudget != null &&
      result.variants.some(
        (variant) =>
          variant.status === "incomplete" &&
          variant.budget.exercised === true &&
          variant.shortfalls.some(({ code }) => code === "count"),
      )
    ) {
      return { error: "The amount for new cards is too small to build a deck from this binder." };
    }
    const counts = pool && new Map(pool.matched.map(({ card, quantity }) => [card.oracle_id, quantity]));
    return {
      takes: result.variants.map((variant) => {
        const main = new Map<string, DeckKitBuildTake["cards"][number]>();
        for (const { card, quantity } of variant.deck.main) {
          const key = card.oracle_id ?? card.name;
          const total = (main.get(key)?.quantity ?? 0) + quantity;
          main.set(key, {
            name: card.name,
            quantity: total,
            oracleId: card.oracle_id ?? null,
            owned: counts ? Math.min(total, counts.get(card.oracle_id) ?? 0) : null,
          });
        }
        return {
          id: variant.id,
          profile: variant.profile,
          status: variant.status === "complete" ? "complete" : "provisional",
          cards: [
            ...main.values(),
            ...variant.deck.unknown.map(({ name, quantity }) => ({ name, quantity, oracleId: null, owned: null })),
          ],
          open: openSentences(
            [...variant.shortfalls, ...(variant.open as BuildOpenNote[]), ...(variant.warnings as BuildOpenNote[])],
            {
              bracket: variant.bracket.requested,
              noGos: wishes?.noGos,
              maxPerCard: wishes?.maxPerCard,
              maxTotal: newCardsBudget ?? wishes?.maxTotal,
              paidCards: variant.budget.spend.cards,
            },
          ),
          bracket: {
            requested: variant.bracket.requested,
            status: variant.bracket.status,
            reason: variant.bracket.reason,
          },
          newCards:
            newCardsBudget == null
              ? null
              : {
                  cards: variant.budget.spend.cards
                    .filter(({ paid_copies }) => paid_copies > 0)
                    .map(({ name, paid_copies, unit_price }) => ({
                      name,
                      quantity: paid_copies,
                      priceUsd: unit_price,
                    })),
                  totalUsd: variant.budget.spend.known ? variant.budget.spend.total : null,
                },
        };
      }),
    };
  } catch (error) {
    const noGoError = error instanceof Error && error.message.startsWith("unknown --no-go value(s):");
    if (
      noGoError ||
      (error instanceof Error &&
        "code" in error &&
        [
          "invalid-commander",
          "identity-unknown",
          "invalid-request",
          "missing-pool",
          "unknown-card",
          "ambiguous-card",
          "social-exclusion-conflict",
          "commander-mismatch",
          "invalid-plan",
          "invalid-social-policy",
          "invalid-social-flags",
        ].includes(String(error.code)))
    ) {
      return { error: error.message };
    }
    throw error;
  }
}

if (parentPort) parentPort.postMessage(await build(workerData as BuildWorkerData));
