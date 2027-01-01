import { readFileSync } from "node:fs";
import {
  colorSchema,
  type DeckDocument,
  type DeckEntry,
  dateSchema,
  deckDocumentSchema,
  deckEntryIdSchema,
  deckIdSchema,
  deckPreferenceSnapshotSchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
  nonEmptyTextSchema,
  oracleIdSchema,
  type PreconDetail,
  type PreconEntry,
  type PreconListItem,
  printingIdSchema,
  sha256Schema,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import { z } from "zod";
import type { DatabaseConnection } from "./database.js";
import { getDeckTokenRelations } from "./catalog-search.js";
import { knownTypeLine } from "./deck-store.js";
import { getComparisonPrices } from "./printing-browser.js";

const setCode = z.string().regex(/^[a-z0-9]+$/i);
const printedEntry = z.strictObject({
  name: nonEmptyTextSchema,
  setCode,
  number: nonEmptyTextSchema,
  count: z.int().positive(),
  scryfallId: printingIdSchema.nullable(),
  foil: z.boolean().optional(),
});
const projection = z.strictObject({
  source: z.strictObject({
    name: z.literal("MTGJSON"),
    url: z.literal("https://mtgjson.com/api/v5/DeckList.json"),
    version: nonEmptyTextSchema,
    date: dateSchema,
    licence: z.literal("MIT"),
    attribution: nonEmptyTextSchema,
    sha256: sha256Schema,
    dedupeRule: nonEmptyTextSchema,
  }),
  precons: z.array(
    z.strictObject({
      id: z.string().regex(/^[A-Za-z0-9_-]+$/),
      name: nonEmptyTextSchema,
      setCode,
      releaseDate: dateSchema,
      type: z.literal("Commander Deck"),
      commanders: z.array(printedEntry),
      mainBoard: z.array(printedEntry).min(1),
      tokens: z
        .array(z.strictObject({ scryfallId: printingIdSchema, name: nonEmptyTextSchema, typeLine: nonEmptyTextSchema }))
        .default([]),
    }),
  ),
});

type PinnedPrecon = z.infer<typeof projection>["precons"][number];
type PrintedEntry = z.infer<typeof printedEntry>;

interface PreconCatalogFacts {
  printings: Map<string, { oracle_id: string | null; color_identity_json: string | null; type_line: string | null }>;
  images: Map<string, { face_index: number }>;
  setNames: Map<string, string>;
}

/**
 * One batched statement per kind. Per-id lookups against the read view's compound
 * `printings`/`oracle_cards` views re-expanded and rescanned the Oracle view for
 * every commander (~4.3 s for 183 ids); the same SQL with an IN list runs once.
 */
function catalogLookups(
  catalog: DatabaseConnection,
  printingIds: readonly string[],
  setCodes: readonly string[],
): PreconCatalogFacts {
  const ids = [...new Set(printingIds)];
  const codes = [...new Set(setCodes)];
  const placeholders = (values: readonly string[]) => values.map(() => "?").join(",");
  const printingFacts: PreconCatalogFacts["printings"] = new Map();
  if (ids.length > 0) {
    const rows = catalog.sqlite
      .prepare(`
      SELECT printing.printing_id, printing.oracle_id
      FROM printings printing
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id AND source.status = 'active'
      WHERE printing.printing_id IN (${placeholders(ids)})
    `)
      .all(...ids) as Array<{ printing_id: string; oracle_id: string | null }>;
    // Joining oracle_cards/card_faces here made SQLite materialize and auto-index the whole
    // multi-component union views (~480 ms per call on the real catalog); lookups keyed by oracle id take ~2 ms.
    const oracleIds = [...new Set(rows.flatMap(({ oracle_id }) => (oracle_id ? [oracle_id] : [])))];
    const colors = new Map<string, string | null>();
    const typeLines = new Map<string, string | null>();
    if (oracleIds.length > 0) {
      const marks = placeholders(oracleIds);
      for (const row of catalog.sqlite
        .prepare(`SELECT oracle_id, color_identity_json FROM oracle_cards WHERE oracle_id IN (${marks})`)
        .all(...oracleIds) as Array<{ oracle_id: string; color_identity_json: string | null }>)
        colors.set(row.oracle_id, row.color_identity_json);
      for (const row of catalog.sqlite
        .prepare(`SELECT oracle_id, facts_json FROM card_faces WHERE face_index = 0 AND oracle_id IN (${marks})`)
        .all(...oracleIds) as Array<{ oracle_id: string; facts_json: string | null }>)
        typeLines.set(row.oracle_id, knownTypeLine(row.facts_json));
    }
    for (const { printing_id, oracle_id } of rows)
      if (!printingFacts.has(printing_id))
        printingFacts.set(printing_id, {
          oracle_id,
          color_identity_json: oracle_id ? (colors.get(oracle_id) ?? null) : null,
          type_line: oracle_id ? (typeLines.get(oracle_id) ?? null) : null,
        });
  }
  const images: PreconCatalogFacts["images"] = new Map();
  if (ids.length > 0) {
    const rows = catalog.sqlite
      .prepare(`
      SELECT printing_id, face_index FROM printing_images
      WHERE printing_id IN (${placeholders(ids)}) AND normal_uri_state = 'known' AND normal_uri IS NOT NULL
      ORDER BY printing_id, face_index
    `)
      .all(...ids) as Array<{ printing_id: string; face_index: number }>;
    for (const { printing_id, face_index } of rows)
      if (!images.has(printing_id)) images.set(printing_id, { face_index });
  }
  // One row per set: a set has one name, and max() over every language's
  // printings took ~46 ms per precon (#1018). Grouping these codes in one
  // statement scans every language printing for the set (~4.5 s on the read
  // view), so probe each set's first active named row instead.
  const setNames: PreconCatalogFacts["setNames"] = new Map();
  if (codes.length > 0) {
    const rows = catalog.sqlite.prepare(`
      SELECT printing.set_name
      FROM printings printing
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id AND source.status = 'active'
      WHERE printing.set_code = ? AND printing.set_name IS NOT NULL
      LIMIT 1
    `);
    for (const setCode of codes) {
      const row = rows.get(setCode) as { set_name: string } | undefined;
      if (row) setNames.set(setCode, row.set_name);
    }
  }
  return { printings: printingFacts, images, setNames };
}

/** Sum in 1e-8 units so decimal strings add exactly; undefined when any card lacks a known price. */
function marketPriceUsd(deck: PinnedPrecon, prices: Map<string, string>): number | undefined {
  let units = 0n;
  for (const { scryfallId, count } of [...deck.commanders, ...deck.mainBoard]) {
    const amount = scryfallId ? prices.get(scryfallId) : undefined;
    if (amount === undefined) return undefined;
    const [integer = "0", fraction = ""] = amount.split(".");
    units += BigInt(`${integer}${fraction.padEnd(8, "0")}`) * BigInt(count);
  }
  return Number(units / 1_000_000n) / 100;
}

function summary(deck: PinnedPrecon, lookups: PreconCatalogFacts): PreconListItem {
  const commander = deck.commanders[0];
  const printingId = commander?.scryfallId;
  const commanderFacts = deck.commanders.map(({ scryfallId }) =>
    scryfallId ? lookups.printings.get(scryfallId) : undefined,
  );
  const sets = commanderFacts.map((facts) =>
    facts?.color_identity_json == null ? null : z.array(colorSchema).parse(JSON.parse(facts.color_identity_json)),
  );
  const colors = sets.length === 0 || sets.includes(null) ? null : new Set(sets.flat());
  const face = printingId && commanderFacts[0] ? lookups.images.get(printingId) : undefined;
  const setCode = deck.setCode.toLowerCase();
  return {
    id: deck.id,
    name: deck.name,
    setCode,
    setName: lookups.setNames.get(setCode) ?? null,
    releaseDate: deck.releaseDate,
    commanderName: commander?.name ?? null,
    commanderImage: printingId && face ? { printingId, faceIndex: face.face_index } : null,
    commanderTypeLine: commanderFacts[0]?.type_line ?? null,
    colorIdentity: colors && colorSchema.options.filter((color) => colors.has(color)),
  };
}

export function loadPreconDirectory(
  path: string | URL = new URL("../../../data/precons/precons.json", import.meta.url),
) {
  let decks: PinnedPrecon[];
  try {
    const input: unknown = JSON.parse(readFileSync(path, "utf8"));
    decks = projection.parse(input).precons;
  } catch (cause) {
    throw new Error(`Precon projection is missing or invalid (${path})`, { cause });
  }
  const byId = new Map<string, PinnedPrecon>();
  let previous: PinnedPrecon | undefined;
  for (const deck of decks) {
    if (byId.has(deck.id)) throw new Error(`Invalid precon projection: duplicate id ${deck.id}`);
    if (
      previous &&
      (previous.releaseDate < deck.releaseDate ||
        (previous.releaseDate === deck.releaseDate && previous.name > deck.name))
    ) {
      throw new Error(`Invalid precon projection order at ${deck.id}`);
    }
    byId.set(deck.id, deck);
    previous = deck;
  }

  return {
    printingIds(catalog: DatabaseConnection) {
      const ids = new Set<string>();
      const derived: string[][] = [];
      for (const { commanders, mainBoard, tokens } of decks) {
        const cards = [...commanders, ...mainBoard].flatMap(({ scryfallId }) => (scryfallId ? [scryfallId] : []));
        for (const id of [...cards, ...tokens.map((token) => token.scryfallId)]) ids.add(id);
        // Explore derives tokens per deck only when the pinned list has none.
        if (!tokens.length) derived.push(cards);
      }
      const oracles = new Map(
        (
          catalog.sqlite
            .prepare(`
          SELECT printing_id, oracle_id FROM printings
          WHERE printing_id IN (SELECT value FROM json_each(?)) AND oracle_id IS NOT NULL
            AND source_snapshot_id IN (SELECT id FROM source_snapshots WHERE status = 'active')
        `)
            .all(JSON.stringify([...new Set(derived.flat())])) as Array<{ printing_id: string; oracle_id: string }>
        ).map((row) => [row.printing_id, row.oracle_id]),
      );
      // The token picture depends on the deck, but only a few cards make tokens; find those once, in
      // chunks under SQLite's variable limit, because asking for every card per deck froze the app.
      const all = [...new Set(oracles.values())];
      const makers = new Set<string>();
      for (let start = 0; start < all.length; start += 500) {
        for (const token of getDeckTokenRelations(catalog, all.slice(start, start + 500)))
          for (const creator of token.creators) makers.add(creator.oracleId);
      }
      for (const cards of derived) {
        const own = new Set(cards.flatMap((id) => oracles.get(id) ?? []).filter((id) => makers.has(id)));
        for (const token of getDeckTokenRelations(catalog, [...own])) if (token.image) ids.add(token.image.printingId);
      }
      return [...ids];
    },
    list(catalog: DatabaseConnection): PreconListItem[] {
      if (decks.length === 0) return [];
      const lookups = catalogLookups(
        catalog,
        decks.flatMap(({ commanders }) => commanders.flatMap(({ scryfallId }) => (scryfallId ? [scryfallId] : []))),
        decks.map(({ setCode }) => setCode.toLowerCase()),
      );
      return decks.map((deck) => summary(deck, lookups));
    },
    detail(catalog: DatabaseConnection, id: string): PreconDetail | undefined {
      const deck = byId.get(id);
      if (!deck) return undefined;
      const printingIds = [...deck.commanders, ...deck.mainBoard].flatMap(({ scryfallId }) =>
        scryfallId ? [scryfallId] : [],
      );
      const lookups = catalogLookups(
        catalog,
        [...printingIds, ...deck.tokens.map(({ scryfallId }) => scryfallId)],
        [deck.setCode.toLowerCase()],
      );
      const finishes = new Map<string, string[]>();
      if (printingIds.length) {
        const ids = [...new Set(printingIds)];
        const rows = catalog.sqlite
          .prepare(`SELECT DISTINCT printing_id, finish FROM printing_finishes
          WHERE printing_id IN (${ids.map(() => "?").join(",")})`)
          .all(...ids) as Array<{ printing_id: string; finish: string }>;
        for (const row of rows) finishes.set(row.printing_id, [...(finishes.get(row.printing_id) ?? []), row.finish]);
      }
      const resolveEntry = (entry: PrintedEntry): PreconEntry => {
        const printingId = entry.scryfallId;
        const match = printingId && lookups.printings.get(printingId);
        if (printingId && match) {
          const available = finishes.get(printingId) ?? [];
          const only = available.length === 1 ? available[0] : undefined;
          const finish =
            entry.foil === false
              ? available.includes("nonfoil")
                ? "nonfoil"
                : undefined
              : entry.foil === undefined && (only === "nonfoil" || only === "foil" || only === "etched")
                ? only
                : undefined;
          return { ...entry, ...(finish ? { finish } : {}), identity: "known", printingId, oracleId: match.oracle_id };
        }
        return { ...entry, identity: "unknown" };
      };
      const price = marketPriceUsd(deck, getComparisonPrices(catalog, printingIds));
      return {
        ...summary(deck, lookups),
        type: deck.type,
        cardCount: [...deck.commanders, ...deck.mainBoard].reduce((count, entry) => count + entry.count, 0),
        ...(price === undefined ? {} : { marketPriceUsd: price }),
        commanders: deck.commanders.map(resolveEntry),
        mainBoard: deck.mainBoard.map(resolveEntry),
        tokens: deck.tokens.map(({ scryfallId, name, typeLine }) => {
          const printingResolved = lookups.printings.has(scryfallId);
          const face = printingResolved && lookups.images.get(scryfallId);
          return {
            relatedScryfallId: scryfallId,
            name,
            typeLine,
            printingResolved,
            ...(face ? { image: { printingId: scryfallId, faceIndex: face.face_index } } : {}),
          };
        }),
      };
    },
  };
}

/** The precon has no commander whose exact printing resolves to a catalog Oracle identity. */
export class PreconCopyRefusedError extends Error {
  readonly code = "precon-commander-unresolved";
  constructor(readonly commanderNames: string[]) {
    super(
      commanderNames.length === 0
        ? "This precon has no commander that resolves in the active card catalog, so it cannot be copied."
        : `The commander ${commanderNames.map((name) => `"${name}"`).join(" and ")} is not in the active card catalog, so this precon cannot be copied.`,
    );
    this.name = "PreconCopyRefusedError";
  }
}

export interface PreconCopyIds {
  deckId: string;
  versionId: string;
  createdAt: string;
  createEntryId: () => string;
  createUnresolvedId: () => string;
}

export interface PreconCopyDocument {
  document: DeckDocument;
  /** Copied and unresolved card quantities; together they equal the precon's card count. */
  copied: number;
  unresolved: number;
}

function copiedEntry(
  entry: PreconEntry,
  board: DeckEntry["board"],
  ids: PreconCopyIds,
  foilFinishAvailable: (printingId: string) => boolean,
): DeckEntry {
  const entryId = deckEntryIdSchema.parse(ids.createEntryId());
  if (entry.identity !== "known" || entry.oracleId === null) {
    return {
      entryId,
      board,
      quantity: entry.count,
      name: entry.name,
      identity: {
        state: "unknown",
        unresolvedId: unresolvedDeckIdentityIdSchema.parse(ids.createUnresolvedId()),
        reason: "unresolved",
      },
      printing: { state: "unlocked" },
    };
  }
  return {
    entryId,
    board,
    quantity: entry.count,
    name: entry.name,
    identity: { state: "known", oracleId: oracleIdSchema.parse(entry.oracleId) },
    printing: {
      state: "printing",
      printingId: printingIdSchema.parse(entry.printingId),
      finish:
        entry.foil === true
          ? foilFinishAvailable(entry.printingId)
            ? { state: "exact", value: "foil" }
            : { state: "any" }
          : entry.finish
            ? { state: "exact", value: entry.finish }
            : { state: "any" },
    },
  };
}

/**
 * Builds the revision-1 Commander document for a copied precon. Exact printings
 * and quantities are retained; an unresolved non-commander card stays an explicit
 * unknown entry with its printed name. An unresolved commander refuses the copy
 * because a Commander deck cannot be saved without a catalog-known commander.
 * A foil mark becomes exact foil only when `foilFinishAvailable` confirms the
 * catalog lists foil for that exact printing; otherwise the entry keeps `any`
 * so the guarded deck write cannot fail on an unavailable finish.
 */
export function buildPreconCopyDocument(
  precon: PreconDetail,
  ids: PreconCopyIds,
  foilFinishAvailable: (printingId: string) => boolean,
): PreconCopyDocument {
  if (!precon.commanders.some((entry) => entry.identity === "known" && entry.oracleId !== null)) {
    throw new PreconCopyRefusedError(precon.commanders.map((entry) => entry.name));
  }
  const entries = [
    ...precon.commanders.map((entry) => copiedEntry(entry, "commander", ids, foilFinishAvailable)),
    ...precon.mainBoard.map((entry) => copiedEntry(entry, "mainboard", ids, foilFinishAvailable)),
  ];
  const document = deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: deckIdSchema.parse(ids.deckId),
    createdAt: ids.createdAt,
    version: {
      versionId: deckVersionIdSchema.parse(ids.versionId),
      revision: 1,
      previousVersionId: null,
      createdAt: ids.createdAt,
      title: precon.name,
      format: "commander-paper-multiplayer",
      notes: "",
      preferences: deckPreferenceSnapshotSchema.parse({
        schemaVersion: 1,
        budget: { state: "unknown", reason: "not-provided" },
        collectionMode: { state: "unknown", reason: "not-provided" },
        availability: { state: "unknown", reason: "not-provided" },
        strategy: { state: "unknown", reason: "not-provided" },
        normalizedStrategyTags: { state: "unknown", reason: "not-provided" },
        powerIntent: { state: "unknown", reason: "not-provided" },
        complexity: { state: "unknown", reason: "not-provided" },
        proxies: { state: "unknown", reason: "not-provided" },
        infiniteCombos: { state: "unknown", reason: "not-provided" },
        tutors: { state: "unknown", reason: "not-provided" },
        reservedList: { state: "unknown", reason: "not-provided" },
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: { state: "unknown", reason: "not-provided" },
          allowedFinishes: { state: "unknown", reason: "not-provided" },
          conditions: { state: "unknown", reason: "not-provided" },
        },
        socialPolicy: neutralSocialPolicy(),
      }),
      entries,
      tokens: precon.tokens
        .filter((token) => token.printingResolved)
        .map(({ printingResolved: _resolved, ...token }) => token),
    },
  });
  return {
    document,
    copied: entries.filter((entry) => entry.identity.state === "known").reduce((sum, entry) => sum + entry.quantity, 0),
    unresolved: entries
      .filter((entry) => entry.identity.state === "unknown")
      .reduce((sum, entry) => sum + entry.quantity, 0),
  };
}
