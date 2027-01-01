import { createHash } from "node:crypto";
import {
  type BuildabilityLot,
  type BuildabilityOptions,
  type BuildabilityRow,
  compareDeckBuildability,
  type DeckBuildabilityInput,
  type DeckDocument,
  type DeckEntry,
  type RegisteredDeckRegistrationPlan,
  type RegisteredDeckRegistrationRequest,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { catalogForUserWrite } from "./catalog-user-write-context.js";
import { getDeckVersion } from "./deck-store.js";
import { readBuildabilityBasicFacts } from "./deck-buildability-facts.js";
import { lotCardSql } from "./lot-card-identity.js";
import { lotMergedProxyStateSql, lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";
import { switchDeckToOwnedCopies } from "./registered-deck-document.js";
import { RegisteredDeckError } from "./registered-deck-error.js";
import { getRegisteredDeck, type RegisteredDeckSummary } from "./registered-deck-read.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";
import { type RegisteredDeckCopySelection, registerDeck, updateRegisteredDeck } from "./registered-deck-store.js";

export interface PlanRegisteredDeckInput extends RegisteredDeckRegistrationRequest {
  deckId: string;
  /** One review is one user action; the route supplies its clock. */
  changedAt?: string;
}

export interface PlannedRegisteredDeckRegistration {
  /** What the review shows and the fingerprint binds. */
  plan: RegisteredDeckRegistrationPlan;
  /** The exact copies Apply will move; never accepted from the client. */
  selections: RegisteredDeckCopySelection[];
}

interface RegistrationScope {
  collectionId: string;
  displayName: string;
  sourceNamespace: string;
  activeSnapshotId: string | null;
  kind: "binder" | "registered-deck";
}

function assertFacet(connection: DatabaseConnection): void {
  if (!hasRegisteredDeckFacet(connection.sqlite)) {
    throw new RegisteredDeckError("This store has no registered-deck schema.", "collection-unavailable");
  }
}

function binderScope(connection: DatabaseConnection, collectionId: string): RegistrationScope {
  const scope = resolveNamedCollectionScope(connection, collectionId);
  if (scope.state === "unavailable" || scope.state === "not-found") {
    throw new RegisteredDeckError("That binder is unavailable.", "collection-unavailable");
  }
  return {
    collectionId: scope.collectionId,
    displayName: scope.displayName,
    sourceNamespace: scope.sourceNamespace,
    activeSnapshotId: scope.activeSnapshotId,
    kind: "binder",
  };
}

/** The deck's own internal collection is read explicitly; it is never a user binder. */
function registeredScope(connection: DatabaseConnection, registration: RegisteredDeckSummary): RegistrationScope {
  const scope = resolveNamedCollectionScope(connection, registration.collectionId, { allowInternal: true });
  if (scope.state === "unavailable" || scope.state === "not-found") {
    throw new RegisteredDeckError("The deck-owned collection is unavailable.", "collection-unavailable");
  }
  return {
    collectionId: scope.collectionId,
    displayName: scope.displayName,
    sourceNamespace: scope.sourceNamespace,
    activeSnapshotId: scope.activeSnapshotId,
    kind: "registered-deck",
  };
}

/**
 * Other registered decks for an automatic take. Only their own copy collections
 * are considered, and only when the review's Look in other decks option is on.
 */
function otherRegisteredScopes(connection: DatabaseConnection, deckId: string): RegistrationScope[] {
  const rows = connection.sqlite
    .prepare(`
      SELECT registration.deck_id AS deckId, registration.collection_id AS collectionId,
        registration.registered_at AS registeredAt, registration.built_version_id AS builtVersionId,
        COALESCE((
          SELECT version.title FROM deck_heads head
          JOIN deck_versions version ON version.id = head.active_version_id
          WHERE head.deck_id = registration.deck_id
        ), 'Registered deck') AS displayName
      FROM registered_decks registration
      WHERE registration.deck_id <> ?
      ORDER BY registration.registered_at, registration.deck_id
    `)
    .all(deckId) as Array<{
    deckId: string;
    collectionId: string;
    registeredAt: string;
    builtVersionId: string;
    displayName: string;
  }>;
  return rows.map((row) => ({
    ...registeredScope(connection, { ...row, copyCount: 0 }),
    displayName: row.displayName,
  }));
}

/** One active snapshot's lots as matching input and review facts. No role is inferred from names. */
function readScopeLots(connection: DatabaseConnection, scope: RegistrationScope): BuildabilityLot[] {
  const snapshotId = scope.activeSnapshotId;
  if (snapshotId === null) return [];
  const rows = connection.sqlite
    .prepare(`SELECT lot.id AS lotId, ${lotCardSql("lot", connection.sqlite)} AS oracleId, lot.printing_id AS printingId,
      lot.finish, lot.language, lot.quantity, lot.source_namespace AS sourceNamespace,
      ${lotSourceRowJsonSql("lot")} AS sourceRowJson,
      ${lotMergedProxyStateSql("lot", connection.sqlite)} AS mergedProxyState
    FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    WHERE member.snapshot_id = ? ORDER BY lot.id LIMIT 20001`)
    .all(snapshotId) as Array<{
    lotId: string;
    oracleId: string | null;
    printingId: string | null;
    finish: BuildabilityLot["finish"];
    language: string | null;
    quantity: number;
    sourceNamespace: string;
    sourceRowJson: string | null;
    mergedProxyState: unknown;
  }>;
  for (const row of rows) {
    if (row.sourceNamespace !== scope.sourceNamespace) {
      throw new RegisteredDeckError("A binder copy belongs to another collection.", "collection-unavailable");
    }
  }
  // Printing display facts are catalog facts. On the split writer this must come
  // from the verified read lease, never the user database's legacy catalog tables.
  const printingIds = [...new Set(rows.flatMap((row) => (row.printingId ? [row.printingId] : [])))];
  const printings = new Map<string, { setCode: string | null; collectorNumber: string | null }>();
  if (printingIds.length > 0) {
    const found = catalogForUserWrite(connection)
      .sqlite.prepare(`
        SELECT printing_id AS printingId, set_code AS setCode, collector_number AS collectorNumber
        FROM printings WHERE printing_id IN (SELECT value FROM json_each(?))
      `)
      .all(JSON.stringify(printingIds)) as Array<{
      printingId: string;
      setCode: string | null;
      collectorNumber: string | null;
    }>;
    for (const printing of found) printings.set(printing.printingId, printing);
  }
  return rows.map((row) => {
    const printing = row.printingId ? printings.get(row.printingId) : undefined;
    return {
      lotId: row.lotId,
      collectionId: scope.collectionId,
      snapshotId,
      oracleId: row.oracleId as BuildabilityLot["oracleId"],
      printingId: row.printingId as BuildabilityLot["printingId"],
      finish: row.finish,
      language: row.language,
      quantity: row.quantity,
      ...(printing?.setCode ? { setCode: printing.setCode } : {}),
      ...(printing?.collectorNumber ? { collectorNumber: printing.collectorNumber } : {}),
      freeQuantity: { state: "known", value: row.quantity },
      proxy: lotProxyStatus(row.sourceRowJson, row.mergedProxyState),
    };
  });
}

function comparison(
  connection: DatabaseConnection,
  document: DeckDocument,
  entries: DeckEntry[],
  scopes: RegistrationScope[],
  lots: BuildabilityLot[],
  options: BuildabilityOptions,
): BuildabilityRow[] {
  const input: DeckBuildabilityInput = {
    deckId: document.deckId,
    versionId: document.version.versionId,
    entries,
    scopes: scopes.map((scope) => ({
      collectionId: scope.collectionId,
      displayName: scope.displayName,
      kind: scope.kind,
      state: "available",
      activeSnapshotId: scope.activeSnapshotId,
    })),
    lots,
    basicLandFacts: readBuildabilityBasicFacts(catalogForUserWrite(connection), entries, options.includeBasicLands),
    options,
  };
  const result = compareDeckBuildability(input);
  if (result.state !== "compared") {
    throw new RegisteredDeckError("This deck and collection are too large to review in one step.", "invalid-copy");
  }
  return result.rows;
}

/**
 * The listed printing and finish first, then the listed printing, then `options`; each pass
 * takes only what the earlier ones left. `anyFinish` lets the second pass ignore a listed finish.
 */
function matchByTier(
  connection: DatabaseConnection,
  document: DeckDocument,
  entries: DeckEntry[],
  scopes: RegistrationScope[],
  lots: BuildabilityLot[],
  options: BuildabilityOptions,
  anyFinish: boolean,
): { rows: BuildabilityRow[]; finalRows: BuildabilityRow[]; remaining: DeckEntry[] } {
  const rows: BuildabilityRow[] = [];
  let finalRows: BuildabilityRow[] = [];
  let remaining = entries;
  let left = lots;
  for (const tier of ["exact-finish", "same-printing", "options"] as const) {
    let compared = remaining;
    if (tier === "exact-finish") {
      compared = remaining.filter(
        (entry) => entry.printing.state === "printing" && entry.printing.finish.state === "exact",
      );
    } else if (tier === "same-printing") {
      compared = remaining.flatMap((entry) => {
        if (entry.printing.state !== "printing") return [];
        if (entry.printing.finish.state !== "exact") return [entry];
        return anyFinish ? [{ ...entry, printing: { ...entry.printing, finish: { state: "any" as const } } }] : [];
      });
    }
    if (compared.length === 0) continue;
    const tierRows = comparison(connection, document, compared, scopes, left, {
      ...options,
      useSpecifiedVersions: tier === "options" ? options.useSpecifiedVersions : true,
    });
    rows.push(...tierRows);
    if (tier === "options") finalRows = tierRows;
    const byEntry = new Map(tierRows.map((row) => [row.entryId, row.matchedQuantity]));
    const byLot = new Map<string, number>();
    for (const row of tierRows) {
      for (const candidate of row.candidates) {
        byLot.set(candidate.lot.lotId, (byLot.get(candidate.lot.lotId) ?? 0) + candidate.matchedQuantity);
      }
    }
    remaining = remaining.flatMap((entry) => {
      const quantity = entry.quantity - (byEntry.get(entry.entryId) ?? 0);
      return quantity > 0 ? [{ ...entry, quantity }] : [];
    });
    left = left.flatMap((lot) => {
      const quantity = lot.quantity - (byLot.get(lot.lotId) ?? 0);
      return quantity > 0 ? [{ ...lot, quantity, freeQuantity: { state: "known" as const, value: quantity } }] : [];
    });
  }
  return { rows, finalRows, remaining };
}

/**
 * Build/Update plan over the registered-deck copy model. The browser sends no
 * lot ids: the server compares binders and (for Update) the deck's own copies,
 * then binds the chosen lots, binder heads and deck version in one fingerprint.
 * Missing or unowned entries never create a lot.
 */
export function planRegisteredDeckRegistration(
  connection: DatabaseConnection,
  input: PlanRegisteredDeckInput,
): PlannedRegisteredDeckRegistration {
  assertFacet(connection);
  const document = getDeckVersion(
    connection,
    input.deckId as DeckDocument["deckId"],
    input.versionId as DeckDocument["version"]["versionId"],
  );
  if (!document) throw new RegisteredDeckError("Deck document or version is absent.", "version-not-found");
  // Historical versions stay immutable and are never registered or rebound:
  // only the deck's current saved list can be built or updated.
  const activeVersionId = connection.sqlite
    .prepare("SELECT active_version_id FROM deck_heads WHERE deck_id = ?")
    .pluck()
    .get(input.deckId) as string | undefined;
  if (activeVersionId !== document.version.versionId) {
    throw new RegisteredDeckError(
      "Only the current saved deck version can be registered or updated. Open the latest version and try again.",
      "stale-deck",
    );
  }
  const registration = getRegisteredDeck(connection, input.deckId);
  if (input.mode === "build" && registration) {
    throw new RegisteredDeckError("Deck is already registered; use Update.", "already-registered");
  }
  if (input.mode === "update" && !registration) {
    throw new RegisteredDeckError("Deck is not registered.", "not-registered");
  }

  const binderIds = [...new Set(input.options.collectionIds)].sort();
  const scopes = binderIds.map((collectionId) => binderScope(connection, collectionId));
  const ownedScope = registration ? registeredScope(connection, registration) : undefined;
  // Look in other decks is the only permission for an automatic take; OFF never
  // reads or considers another registration.
  const otherScopes = input.options.lookInOtherDecks ? otherRegisteredScopes(connection, input.deckId) : [];
  const availableScopes = [...scopes, ...otherScopes];
  const scopeById = new Map(
    [...availableScopes, ...(ownedScope ? [ownedScope] : [])].map((scope) => [scope.collectionId, scope]),
  );
  const lots: BuildabilityLot[] = [];
  for (const scope of availableScopes) {
    const read = readScopeLots(connection, scope);
    if (lots.length + read.length > 20_000) {
      throw new RegisteredDeckError("This deck and collection are too large to review in one step.", "invalid-copy");
    }
    lots.push(...read);
  }
  const optionsFor = (subset: RegistrationScope[]): BuildabilityOptions => ({
    ...input.options,
    collectionIds: subset.map((scope) => scope.collectionId).sort(),
  });

  let entries = document.version.entries;
  let requiredQuantity: number | undefined;
  const ownedQuantity = registration?.copyCount ?? 0;
  if (registration && ownedScope && ownedQuantity > 0) {
    // Own copies are retained first; only the uncovered requirement is matched
    // against binders and other decks, so Update never asks for a card it owns.
    const ownedLots = readScopeLots(connection, ownedScope);
    const ownedOptions = {
      ...optionsFor([ownedScope]),
      lookInOtherDecks: true,
      allowProxies: true,
      // The writer keeps every owned copy whatever its language; filters apply only to incoming copies.
      languages: null,
      useSpecifiedVersions: false,
    };
    requiredQuantity = comparison(connection, document, entries, [ownedScope], [], ownedOptions).reduce(
      (total, row) => total + row.requiredQuantity,
      0,
    );
    // Reserve specific locks before broad ones, then reserve any remaining
    // retained copies at Oracle level; Update never removes owned copies.
    entries = matchByTier(connection, document, entries, [ownedScope], ownedLots, ownedOptions, false).remaining;
  }
  const { rows, finalRows } = matchByTier(
    connection,
    document,
    entries,
    availableScopes,
    lots,
    optionsFor(availableScopes),
    !input.options.useSpecifiedVersions,
  );
  const entryById = new Map(document.version.entries.map((entry) => [entry.entryId, entry]));
  const lotsById = new Map(lots.map((lot) => [lot.lotId, lot]));

  const grouped = new Map<string, Map<string, number>>();
  for (const row of rows) {
    for (const candidate of row.candidates) {
      if (candidate.state !== "eligible" || candidate.matchedQuantity === 0) continue;
      const quantities = grouped.get(candidate.lot.collectionId) ?? new Map<string, number>();
      quantities.set(candidate.lot.lotId, (quantities.get(candidate.lot.lotId) ?? 0) + candidate.matchedQuantity);
      grouped.set(candidate.lot.collectionId, quantities);
    }
  }
  interface ReviewerLine {
    entryId: string;
    name: string;
    lotId: string;
    quantity: number;
  }
  const reviewers = new Map<string, Map<string, ReviewerLine>>();
  for (const row of rows) {
    for (const candidate of row.candidates) {
      if (candidate.state !== "eligible" || candidate.matchedQuantity === 0) continue;
      const lines = reviewers.get(candidate.lot.collectionId) ?? new Map<string, ReviewerLine>();
      const key = `${row.entryId}|${candidate.lot.lotId}`;
      const existing = lines.get(key);
      if (existing) existing.quantity += candidate.matchedQuantity;
      else
        lines.set(key, {
          entryId: row.entryId,
          name: entryById.get(row.entryId)!.name,
          lotId: candidate.lot.lotId,
          quantity: candidate.matchedQuantity,
        });
      reviewers.set(candidate.lot.collectionId, lines);
    }
  }

  const sources = availableScopes
    .flatMap((scope) => {
      const lines = [...(reviewers.get(scope.collectionId)?.values() ?? [])]
        .map((line) => {
          const lot = lotsById.get(line.lotId)!;
          return {
            ...line,
            setCode: lot.setCode ?? null,
            collectorNumber: lot.collectorNumber ?? null,
            finish: lot.finish,
            language: lot.language,
          };
        })
        .sort((left, right) => left.name.localeCompare(right.name) || left.lotId.localeCompare(right.lotId));
      return lines.length > 0
        ? [{ collectionId: scope.collectionId, displayName: scope.displayName, kind: scope.kind, lines }]
        : [];
    })
    .sort((left, right) => left.displayName.localeCompare(right.displayName));
  const selections: RegisteredDeckCopySelection[] = [...grouped].map(([collectionId, quantities]) => ({
    collectionId,
    expectedActiveSnapshotId: scopeById.get(collectionId)!.activeSnapshotId,
    lots: [...quantities].map(([lotId, quantity]) => ({ lotId, quantity })),
  }));
  const missing = finalRows
    .filter((row) => row.requiredQuantity > row.matchedQuantity)
    .map((row) => ({
      entryId: row.entryId,
      name: entryById.get(row.entryId)!.name,
      quantity: row.requiredQuantity - row.matchedQuantity,
    }));
  const plannedQuantity = selections.reduce(
    (total, selection) => total + selection.lots.reduce((sum, lot) => sum + lot.quantity, 0),
    0,
  );
  requiredQuantity ??= missing.reduce((total, row) => total + row.quantity, plannedQuantity);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        mode: input.mode,
        deckId: document.deckId,
        versionId: document.version.versionId,
        options: {
          collectionIds: binderIds,
          boards: [...input.options.boards].sort(),
          includeBasicLands: input.options.includeBasicLands,
          useSpecifiedVersions: input.options.useSpecifiedVersions,
          lookInOtherDecks: input.options.lookInOtherDecks,
          allowProxies: input.options.allowProxies,
          languages: input.options.languages === null ? null : [...input.options.languages].sort(),
        },
        registration: registration
          ? {
              collectionId: registration.collectionId,
              registeredAt: registration.registeredAt,
              builtVersionId: registration.builtVersionId,
              copyCount: registration.copyCount,
              activeSnapshotId: ownedScope?.activeSnapshotId ?? null,
            }
          : null,
        sources: sources.map((source) => ({
          collectionId: source.collectionId,
          kind: source.kind,
          activeSnapshotId: scopeById.get(source.collectionId)!.activeSnapshotId,
          lines: source.lines.map((line) => [line.entryId, line.lotId, line.quantity]),
        })),
        missing: missing.map((row) => [row.entryId, row.quantity]),
        requiredQuantity,
        plannedQuantity,
        ownedQuantity,
      }),
    )
    .digest("hex");
  return {
    plan: {
      state: "planned",
      mode: input.mode,
      deckId: document.deckId,
      versionId: document.version.versionId,
      registration: registration as RegisteredDeckRegistrationPlan["registration"],
      sources: sources as unknown as RegisteredDeckRegistrationPlan["sources"],
      missing: missing as unknown as RegisteredDeckRegistrationPlan["missing"],
      requiredQuantity,
      plannedQuantity,
      ownedQuantity,
      fingerprint,
    },
    selections,
  };
}

/**
 * Re-derives the plan inside the write transaction and refuses a changed binder
 * head, own-collection head, deck version or registration before any move. Then
 * Build registers and Update adds the reviewed copies; missing entries create
 * nothing. The plan and its move share one IMMEDIATE transaction; a nested call
 * from a prepared user write becomes a savepoint of that outer transaction.
 */
export function applyRegisteredDeckRegistration(
  connection: DatabaseConnection,
  input: PlanRegisteredDeckInput,
  expectedFingerprint: string,
): { plan: RegisteredDeckRegistrationPlan; registration: RegisteredDeckSummary } {
  const apply = connection.sqlite.transaction(() => {
    const fresh = planRegisteredDeckRegistration(connection, input);
    if (fresh.plan.fingerprint !== expectedFingerprint) {
      throw new RegisteredDeckError(
        "The copies or registration changed since the review. Review the deck again.",
        "stale-registration",
      );
    }
    const { deckId } =
      input.mode === "build"
        ? registerDeck(connection, {
            deckId: input.deckId,
            builtVersionId: input.versionId,
            ...(input.changedAt ? { registeredAt: input.changedAt } : {}),
            selections: fresh.selections,
            useSpecifiedVersions: input.options.useSpecifiedVersions,
            languages: input.options.languages,
            allowProxies: input.options.allowProxies,
          })
        : updateRegisteredDeck(connection, {
            deckId: input.deckId,
            builtVersionId: input.versionId,
            ...(input.changedAt ? { changedAt: input.changedAt } : {}),
            selections: fresh.selections,
            useSpecifiedVersions: input.options.useSpecifiedVersions,
            languages: input.options.languages,
            allowProxies: input.options.allowProxies,
          });
    // Same transaction: a failed list write also undoes the move and the registration.
    switchDeckToOwnedCopies(connection, deckId, input.changedAt ?? new Date().toISOString());
    return { plan: fresh.plan, registration: getRegisteredDeck(connection, deckId)! };
  });
  return apply.immediate();
}
