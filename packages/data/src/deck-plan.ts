import {
  deckPlanRequestSchema,
  deckPlanResponseSchema,
  decimalStringSchema,
  type DeckEntry,
  type DeckPlanResponse,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { readBuildabilityBasicFacts } from "./deck-buildability-facts.js";
import { getActiveDeck } from "./deck-store.js";
import { lotCardSql } from "./lot-card-identity.js";
import { lotMergedProxyStateSql, lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { hasNamedCollectionMetadata } from "./named-collection-read.js";
import { listNamedCollectionIdentities } from "./named-collection-schema.js";
import { getWantedPricesWithDates } from "./printing-browser.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

export type DeckPlanResult =
  | { state: "planned"; plan: DeckPlanResponse }
  | { state: "deck-not-found"; deckId: string }
  | { state: "deck-registered"; deckId: string };

const COUNTED_BOARDS = new Set<DeckEntry["board"]>(["commander", "companion", "mainboard", "sideboard"]);
const DECIMAL_SCALE = 8;
const DECIMAL_UNITS = 100_000_000n;

function decimalUnits(value: string): bigint | null {
  if (!decimalStringSchema.safeParse(value).success) return null;
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(`${whole}${fraction.padEnd(DECIMAL_SCALE, "0")}`);
}

function multiplyUnits(value: string, quantity: number): bigint | null {
  const units = decimalUnits(value);
  return units === null ? null : units * BigInt(quantity);
}

function formatUnits(units: bigint): string {
  const integer = units / DECIMAL_UNITS;
  const fraction = String(units % DECIMAL_UNITS)
    .padStart(DECIMAL_SCALE, "0")
    .replace(/0+$/u, "")
    .padEnd(2, "0");
  return `${integer}.${fraction}`;
}

interface WorkingCard {
  oracleId: string;
  name: string;
  have: number;
  need: number;
  missing: number;
  decks: Array<{ deckId: string; title: string; quantity: number; gets: number }>;
  unitPrice: string | null;
  cost: string | null;
  costUnits: bigint | null;
}

function sortCards(cards: WorkingCard[]): WorkingCard[] {
  return [...cards].sort((left, right) => {
    if (left.costUnits === null && right.costUnits !== null) return 1;
    if (left.costUnits !== null && right.costUnits === null) return -1;
    if (left.costUnits !== null && right.costUnits !== null && left.costUnits !== right.costUnits)
      return left.costUnits > right.costUnits ? -1 : 1;
    return (
      left.name.localeCompare(right.name, "en", { sensitivity: "base" }) || left.oracleId.localeCompare(right.oracleId)
    );
  });
}

function group(cards: WorkingCard[]) {
  let missingCopies = 0;
  let costUnits: bigint | null = null;
  let unpricedCards = 0;
  for (const card of cards) {
    missingCopies += card.missing;
    if (card.costUnits === null) unpricedCards += 1;
    else costUnits = (costUnits ?? 0n) + card.costUnits;
  }
  return {
    cards: sortCards(cards).map((card) => ({
      oracleId: card.oracleId,
      name: card.name,
      have: card.have,
      need: card.need,
      missing: card.missing,
      unitPrice: card.unitPrice,
      cost: card.cost,
      decks: card.decks,
    })),
    missingCopies,
    cost: costUnits === null ? null : formatUnits(costUnits),
    unpricedCards,
  };
}

/**
 * Read-only comparison of saved decks' copies and prices. Every deck and lot
 * read shares one deferred read transaction; lots are read once and grouped by card.
 */
export function getDeckPlan(
  connection: DatabaseConnection,
  rawDeckIds: readonly string[],
  share = false,
): DeckPlanResult {
  const requested = deckPlanRequestSchema.parse({ deckIds: rawDeckIds, share });
  const run = (): DeckPlanResult => {
    const registered = hasRegisteredDeckFacet(connection.sqlite)
      ? new Set(connection.sqlite.prepare("SELECT deck_id FROM registered_decks").pluck().all() as string[])
      : new Set<string>();
    const decks: Array<{ deckId: string; title: string; entries: DeckEntry[] }> = [];
    for (const deckId of requested.deckIds) {
      const document = getActiveDeck(connection, deckId);
      if (!document) return { state: "deck-not-found", deckId };
      if (registered.has(deckId)) return { state: "deck-registered", deckId };
      decks.push({ deckId, title: document.version.title, entries: document.version.entries });
    }

    const haveByOracle = new Map<string, number>();
    let unmatchedLotCopies = 0;
    const binderNamespaces = hasNamedCollectionMetadata(connection)
      ? listNamedCollectionIdentities(connection.sqlite).map((identity) => identity.sourceNamespace)
      : (connection.sqlite
          .prepare("SELECT source_namespace FROM collection_source_heads WHERE source_namespace='primary-collection'")
          .pluck()
          .all() as string[]);
    if (binderNamespaces.length > 0) {
      const rows = connection.sqlite
        .prepare(`
          SELECT ${lotCardSql("lot", connection.sqlite)} AS oracle_id, lot.quantity,
            ${lotSourceRowJsonSql("lot")} AS source_row_json,
            ${lotMergedProxyStateSql("lot", connection.sqlite)} AS merged_proxy_state
          FROM collection_source_heads head
          JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
          JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
          WHERE head.source_namespace IN (SELECT value FROM json_each(?))
        `)
        .all(JSON.stringify(binderNamespaces)) as Array<{
        oracle_id: string | null;
        quantity: number;
        source_row_json: string | null;
        merged_proxy_state: unknown;
      }>;
      for (const row of rows) {
        if (!row.oracle_id) {
          unmatchedLotCopies += row.quantity;
          continue;
        }
        const proxy = lotProxyStatus(row.source_row_json, row.merged_proxy_state);
        if (proxy.state !== "known" || proxy.value) continue;
        haveByOracle.set(row.oracle_id, (haveByOracle.get(row.oracle_id) ?? 0) + row.quantity);
      }
    }

    const counted = decks.map((deck) => ({
      deck,
      entries: deck.entries.filter((entry) => COUNTED_BOARDS.has(entry.board)),
    }));
    const basicOracles = new Set(
      readBuildabilityBasicFacts(
        connection,
        counted.flatMap((item) => item.entries),
        false,
      )
        .filter((fact) => fact.basic)
        .map((fact) => fact.oracleId),
    );
    const demand = new Map<string, { name: string; need: number; decks: Map<string, number> }>();
    let unmatchedDeckEntries = 0;
    let basicLandsSkipped = 0;
    for (const { deck, entries } of counted) {
      for (const entry of entries) {
        if (entry.identity.state === "unknown") {
          unmatchedDeckEntries += 1;
          continue;
        }
        const oracleId = entry.identity.oracleId;
        if (basicOracles.has(oracleId)) {
          basicLandsSkipped += entry.quantity;
          continue;
        }
        const current = demand.get(oracleId) ?? { name: entry.name, need: 0, decks: new Map<string, number>() };
        current.name = entry.name;
        current.need += entry.quantity;
        current.decks.set(deck.deckId, (current.decks.get(deck.deckId) ?? 0) + entry.quantity);
        demand.set(oracleId, current);
      }
    }

    const titleByDeck = new Map(decks.map((deck) => [deck.deckId, deck.title]));
    const short = [...demand].flatMap(([oracleId, item]) => {
      const have = haveByOracle.get(oracleId) ?? 0;
      const need = share ? Math.max(...item.decks.values()) : item.need;
      const missing = need - have;
      if (missing <= 0) return [];
      let remaining = have;
      const decks = requested.deckIds.flatMap((deckId) => {
        const quantity = item.decks.get(deckId);
        if (quantity === undefined) return [];
        const gets = share ? Math.min(quantity, have) : Math.min(quantity, remaining);
        if (!share) remaining -= gets;
        return [{ deckId, title: titleByDeck.get(deckId) ?? "", quantity, gets }];
      });
      return [{ oracleId, name: item.name, have, need, missing, decks }];
    });
    const names = new Map<string, string>();
    if (short.length > 0)
      for (const row of connection.sqlite
        .prepare("SELECT oracle_id, name FROM oracle_cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify([...new Set(short.map((card) => card.oracleId))])) as Array<{
        oracle_id: string;
        name: string;
      }>)
        names.set(row.oracle_id, row.name);
    const prices =
      short.length > 0
        ? getWantedPricesWithDates(
            connection,
            short.map((card) => ({ oracleId: card.oracleId, printingId: null, finish: null })),
          )
        : [];
    const working: WorkingCard[] = short.map((card, index) => {
      const raw = prices[index];
      const unitPrice = raw !== undefined && decimalStringSchema.safeParse(raw.amount).success ? raw.amount : null;
      const costUnits = unitPrice === null ? null : multiplyUnits(unitPrice, card.missing);
      return {
        ...card,
        name: names.get(card.oracleId) ?? card.name,
        unitPrice,
        costUnits,
        cost: costUnits === null ? null : formatUnits(costUnits),
      };
    });
    let pricesFrom: string | null = null;
    for (const [index, card] of working.entries()) {
      const raw = prices[index];
      if (card.unitPrice === null || raw === undefined) continue;
      if (pricesFrom === null || Date.parse(raw.observedAt) < Date.parse(pricesFrom)) {
        pricesFrom = raw.observedAt;
      }
    }
    const shared = working.filter((card) => card.decks.length >= 2);
    const other = working.filter((card) => card.decks.length === 1);
    return {
      state: "planned",
      plan: deckPlanResponseSchema.parse({
        decks: decks.map(({ deckId, title }) => ({ deckId, title })),
        shared: group(shared),
        other: group(other),
        unmatchedDeckEntries,
        unmatchedLotCopies,
        basicLandsSkipped,
        pricesFrom,
      }),
    };
  };
  return connection.sqlite.inTransaction ? run() : connection.sqlite.transaction(run).deferred();
}
