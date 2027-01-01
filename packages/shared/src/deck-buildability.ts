import { z } from "zod";
import { maximumCapacityMatching } from "./capacity-matching.js";
import { type DeckEntry, deckBoardSchema, deckEntrySchema } from "./decks.js";
import { finishSchema } from "./money.js";
import {
  deckIdSchema,
  deckVersionIdSchema,
  knowledgeSchema,
  oracleIdSchema,
  printingIdSchema,
  uuidSchema,
} from "./values.js";

const quantitySchema = z.number().int().min(0).max(1_000_000_000);
const scopeSchema = z.strictObject({
  collectionId: uuidSchema,
  displayName: z.string().trim().min(1).max(500),
  kind: z.enum(["binder", "registered-deck"]),
  state: z.enum(["available", "unavailable"]),
  activeSnapshotId: z.string().min(1).nullable(),
});
export const buildabilityLotSchema = z
  .strictObject({
    lotId: uuidSchema,
    collectionId: uuidSchema,
    snapshotId: z.string().min(1),
    poolKey: z.string().min(1).max(200).optional(),
    origin: z.strictObject({ collectionId: uuidSchema, snapshotId: z.string().min(1) }).optional(),
    oracleId: oracleIdSchema.nullable(),
    printingId: printingIdSchema.nullable(),
    finish: finishSchema.nullable(),
    language: z.string().min(1).max(20).nullable(),
    setCode: z.string().min(1).max(20).optional(),
    collectorNumber: z.string().min(1).max(50).optional(),
    quantity: quantitySchema.refine((value) => value > 0),
    freeQuantity: knowledgeSchema(quantitySchema),
    proxy: knowledgeSchema(z.boolean()),
  })
  .superRefine((lot, ctx) => {
    if ((lot.poolKey === undefined) !== (lot.origin === undefined))
      ctx.addIssue({ code: "custom", message: "Location pools require explicit original ownership" });
    if (lot.freeQuantity.state === "known" && lot.freeQuantity.value > lot.quantity)
      ctx.addIssue({ code: "custom", path: ["freeQuantity"], message: "Free quantity exceeds physical quantity" });
  });
export const buildabilityOptionsSchema = z
  .strictObject({
    // Absent is the legacy shape: collectionIds alone name the pool.
    poolMode: z.enum(["not-requested", "collections", "catalog"]).optional(),
    collectionIds: z.array(uuidSchema).max(100),
    boards: z.array(deckBoardSchema).max(6),
    includeBasicLands: z.boolean(),
    useSpecifiedVersions: z.boolean(),
    lookInOtherDecks: z.boolean(),
    allowProxies: z.boolean(),
    languages: z.array(z.string().min(1).max(20)).max(100).nullable(),
  })
  .superRefine((options, ctx) => {
    // Registered decks add their own pool to collectionIds, so other modes may carry IDs.
    if (options.poolMode === "collections" && options.collectionIds.length === 0)
      ctx.addIssue({
        code: "custom",
        path: ["collectionIds"],
        message: "Collections mode needs at least one collection",
      });
    for (const key of ["collectionIds", "boards", "languages"] as const) {
      const values = options[key];
      if (values && new Set(values).size !== values.length)
        ctx.addIssue({ code: "custom", path: [key], message: "Duplicate comparison choices" });
    }
  });
export const deckBuildabilityInputSchema = z
  .strictObject({
    deckId: deckIdSchema,
    versionId: deckVersionIdSchema,
    entries: z.array(deckEntrySchema).max(20_000),
    scopes: z.array(scopeSchema).max(100),
    lots: z.array(buildabilityLotSchema).max(20_000),
    basicLandFacts: z.array(z.strictObject({ oracleId: oracleIdSchema, basic: z.boolean() })).max(20_000),
    options: buildabilityOptionsSchema,
    sourceHeads: z
      .array(z.strictObject({ collectionId: uuidSchema, activeSnapshotId: z.string().min(1).nullable() }))
      .max(10000)
      .optional(),
  })
  .superRefine((input, ctx) => {
    for (const [key, ids] of [
      ["entries", input.entries.map((row) => row.entryId)],
      ["scopes", input.scopes.map((row) => row.collectionId)],
      ["lots", input.lots.map(comparisonPoolIdentity)],
      ["basicLandFacts", input.basicLandFacts.map((row) => row.oracleId)],
    ] as const) {
      if (new Set(ids).size !== ids.length)
        ctx.addIssue({ code: "custom", path: [key], message: "Duplicate comparison identities" });
    }
    const scopes = new Map(input.scopes.map((scope) => [scope.collectionId, scope]));
    const heads = new Map(input.sourceHeads?.map((row) => [row.collectionId, row.activeSnapshotId]) ?? []);
    if (heads.size !== (input.sourceHeads?.length ?? 0))
      ctx.addIssue({ code: "custom", message: "Original source heads repeat" });
    const owners = new Map<
      string,
      { signature: string; available: number; count: number; legacy: boolean; quantity: number }
    >();
    for (const id of input.options.collectionIds) {
      if (!scopes.has(id))
        ctx.addIssue({
          code: "custom",
          path: ["options", "collectionIds"],
          message: "Selected collection has no scope evidence",
        });
    }
    input.lots.forEach((lot, index) => {
      const scope = scopes.get(lot.collectionId);
      const pooled = lot.origin !== undefined;
      if (!scope || scope.state !== "available" || (!pooled && scope.activeSnapshotId !== lot.snapshotId))
        ctx.addIssue({
          code: "custom",
          path: ["lots", index],
          message: "Lot does not belong to an available active head",
        });
      if (
        pooled &&
        (heads.get(lot.origin!.collectionId) !== lot.origin!.snapshotId ||
          lot.snapshotId !== lot.origin!.snapshotId ||
          lot.poolKey !==
            `${scope?.kind === "registered-deck" ? "deck" : "binder"}:${lot.collectionId}:lot:${lot.lotId}`)
      )
        ctx.addIssue({
          code: "custom",
          path: ["lots", index],
          message: "Location pool differs from its original source or location binding",
        });
      const signature = JSON.stringify({
        origin: lot.origin ?? { collectionId: lot.collectionId, snapshotId: lot.snapshotId },
        quantity: lot.quantity,
        oracleId: lot.oracleId,
        printingId: lot.printingId,
        finish: lot.finish,
        language: lot.language,
        setCode: lot.setCode,
        collectorNumber: lot.collectorNumber,
        proxy: lot.proxy,
      });
      const old = owners.get(lot.lotId);
      if (old && old.signature !== signature)
        ctx.addIssue({ code: "custom", message: "One physical lot has contradictory ownership facts" });
      const owner = {
        signature,
        quantity: lot.quantity,
        available: (old?.available ?? 0) + (lot.freeQuantity.state === "known" ? lot.freeQuantity.value : 0),
        count: (old?.count ?? 0) + 1,
        legacy: (old?.legacy ?? false) || !pooled,
      };
      owners.set(lot.lotId, owner);
      if (owner.available > owner.quantity || (owner.count > 1 && owner.legacy))
        ctx.addIssue({ code: "custom", message: "Location capacities exceed ownership or mix legacy lot identities" });
    });
  });
export type DeckBuildabilityInput = z.infer<typeof deckBuildabilityInputSchema>;
export type BuildabilityLot = z.infer<typeof buildabilityLotSchema>;
export type BuildabilityOptions = z.infer<typeof buildabilityOptionsSchema>;
function comparisonPoolIdentity(lot: BuildabilityLot): string {
  return lot.poolKey ?? lot.lotId;
}
type CandidateState = "eligible" | "unknown" | "excluded";
export interface BuildabilityCandidate {
  lot: BuildabilityLot;
  collectionName: string;
  locationKind: "binder" | "registered-deck";
  state: CandidateState;
  reasons: string[];
  matchedQuantity: number;
}
export interface BuildabilityRow {
  entryId: DeckEntry["entryId"];
  state: "excluded" | "matched" | "shortage" | "unknown";
  requiredQuantity: number;
  matchedQuantity: number;
  missingQuantity: number | null;
  reasons: string[];
  candidates: BuildabilityCandidate[];
}
export type DeckBuildabilityResult =
  | {
      state: "unavailable";
      reason: "comparison-too-large";
      deckId: DeckBuildabilityInput["deckId"];
      versionId: DeckBuildabilityInput["versionId"];
    }
  | {
      state: "compared";
      deckId: DeckBuildabilityInput["deckId"];
      versionId: DeckBuildabilityInput["versionId"];
      options: BuildabilityOptions;
      scopes: DeckBuildabilityInput["scopes"];
      rows: BuildabilityRow[];
      requiredQuantity: number;
      matchedQuantity: number;
      missingQuantity: number | null;
      unknownQuantity: number;
      sourceHeads?: DeckBuildabilityInput["sourceHeads"];
    };

// Maximum capacitated matching, with residual rerouting. A greedy pass cannot
// handle overlapping exact-printing/any-finish/language requirements safely.
function maximumMatching(
  entries: DeckEntry[],
  lots: BuildabilityLot[],
  candidates: Map<string, BuildabilityCandidate[]>,
): void {
  const indexes = new Map(lots.map((lot, index) => [comparisonPoolIdentity(lot), index]));
  const pairs: { demand: number; pool: number }[] = [],
    evidence: BuildabilityCandidate[] = [];
  entries.forEach((entry, index) => {
    for (const candidate of candidates.get(entry.entryId) ?? []) {
      if (candidate.state !== "eligible") continue;
      pairs.push({ demand: index, pool: indexes.get(comparisonPoolIdentity(candidate.lot))! });
      evidence.push(candidate);
    }
  });
  const matched = maximumCapacityMatching(
    entries.map((entry) => entry.quantity),
    lots.map((lot) => (lot.freeQuantity.state === "known" ? lot.freeQuantity.value : 0)),
    pairs,
  );
  evidence.forEach((candidate, index) => {
    candidate.matchedQuantity = matched[index]!;
  });
}
export function classifyBuildabilityCopy(
  entry: DeckEntry,
  lot: BuildabilityLot,
  options: BuildabilityOptions,
): { state: CandidateState; reasons: string[] } {
  const { unknown, excluded } = buildabilityLotReasons(lot, options);
  if (options.useSpecifiedVersions && entry.printing.state === "printing") {
    if (lot.printingId === null) unknown.push("printing-unknown");
    else if (lot.printingId !== entry.printing.printingId) excluded.push("different-printing");
    if (entry.printing.finish.state === "exact") {
      if (lot.finish === null) unknown.push("finish-unknown");
      else if (lot.finish !== entry.printing.finish.value) excluded.push("different-finish");
    }
  }
  return excluded.length
    ? { state: "excluded", reasons: excluded.sort() }
    : unknown.length
      ? { state: "unknown", reasons: unknown.sort() }
      : { state: "eligible", reasons: [] };
}

function buildabilityLotReasons(lot: BuildabilityLot, options: BuildabilityOptions) {
  const unknown: string[] = [],
    excluded: string[] = [];
  if (lot.oracleId === null) unknown.push("inventory-identity-unknown");
  if (options.languages !== null) {
    if (options.languages.length === 0) excluded.push("no-permitted-language");
    else if (lot.language === null) unknown.push("language-unknown");
    else if (!options.languages.includes(lot.language)) excluded.push("different-language");
  }
  if (!options.allowProxies) {
    if (lot.proxy.state === "unknown") unknown.push("proxy-status-unknown");
    else if (lot.proxy.value) excluded.push("proxy-disallowed");
  }
  if (lot.freeQuantity.state === "unknown") unknown.push("availability-unknown");
  else if (lot.freeQuantity.value === 0) excluded.push("no-free-copies");
  return { unknown, excluded };
}

const buildabilityCandidateSchema = z.strictObject({
  lot: buildabilityLotSchema,
  collectionName: z.string().min(1).max(100),
  locationKind: z.enum(["binder", "registered-deck"]),
  state: z.enum(["eligible", "unknown", "excluded"]),
  reasons: z.array(z.string().min(1).max(100)).max(10),
  matchedQuantity: quantitySchema,
});
export const deckBuildabilityResultSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.literal("comparison-too-large"),
    deckId: deckIdSchema,
    versionId: deckVersionIdSchema,
  }),
  z.strictObject({
    state: z.literal("compared"),
    deckId: deckIdSchema,
    versionId: deckVersionIdSchema,
    options: buildabilityOptionsSchema,
    scopes: z.array(scopeSchema).max(100),
    sourceHeads: z
      .array(z.strictObject({ collectionId: uuidSchema, activeSnapshotId: z.string().min(1).nullable() }))
      .max(10000)
      .optional(),
    rows: z
      .array(
        z.strictObject({
          entryId: deckEntrySchema.shape.entryId,
          state: z.enum(["excluded", "matched", "shortage", "unknown"]),
          requiredQuantity: quantitySchema,
          matchedQuantity: quantitySchema,
          missingQuantity: quantitySchema.nullable(),
          reasons: z.array(z.string().min(1).max(100)).max(10),
          candidates: z.array(buildabilityCandidateSchema).max(20_000),
        }),
      )
      .max(20_000),
    requiredQuantity: z.number().int().nonnegative(),
    matchedQuantity: z.number().int().nonnegative(),
    missingQuantity: z.number().int().nonnegative().nullable(),
    unknownQuantity: z.number().int().nonnegative(),
  }),
]);

export function compareDeckBuildability(raw: unknown): DeckBuildabilityResult {
  const input = deckBuildabilityInputSchema.parse(raw);
  const options = {
    ...input.options,
    collectionIds: [...input.options.collectionIds].sort(),
    boards: [...input.options.boards].sort(),
    languages: input.options.languages === null ? null : [...input.options.languages].sort(),
  };
  const scopeById = new Map(input.scopes.map((scope) => [scope.collectionId, scope]));
  // A registered deck's own copies are not "other decks": they always count,
  // while the lookInOtherDecks option still gates every other registration.
  const selected = input.scopes.filter(
    (scope) =>
      options.collectionIds.includes(scope.collectionId) &&
      (scope.kind !== "registered-deck" || options.lookInOtherDecks || scope.collectionId === input.deckId),
  );
  const selectedIds = new Set(selected.map((scope) => scope.collectionId));
  const lots = input.lots
    .filter((lot) => selectedIds.has(lot.collectionId))
    .sort((a, b) =>
      comparisonPoolIdentity(a) < comparisonPoolIdentity(b)
        ? -1
        : comparisonPoolIdentity(a) > comparisonPoolIdentity(b)
          ? 1
          : 0,
    );
  const lotsByOracle = new Map<string, BuildabilityLot[]>();
  const unknownFinishes = new Set<BuildabilityLot["finish"]>();
  const unknownFinishesByPrinting = new Map<BuildabilityLot["printingId"], Set<BuildabilityLot["finish"]>>();
  for (const lot of lots) {
    if (lot.oracleId === null) {
      if (buildabilityLotReasons(lot, options).excluded.length) continue;
      unknownFinishes.add(lot.finish);
      const finishes = unknownFinishesByPrinting.get(lot.printingId) ?? new Set<BuildabilityLot["finish"]>();
      finishes.add(lot.finish);
      unknownFinishesByPrinting.set(lot.printingId, finishes);
    } else {
      const group = lotsByOracle.get(lot.oracleId) ?? [];
      group.push(lot);
      lotsByOracle.set(lot.oracleId, group);
    }
  }
  const entryById = new Map(input.entries.map((entry) => [entry.entryId, entry]));
  const basicFacts = new Map(input.basicLandFacts.map((fact) => [fact.oracleId, fact.basic]));
  const rows: BuildabilityRow[] = [],
    groups = new Map<string, DeckEntry[]>();
  const candidates = new Map<string, BuildabilityCandidate[]>();
  const uncertainOracles = new Set<string>();
  const unavailableScope = selected.some((scope) => scope.state === "unavailable");
  let inspected = 0;
  for (const entry of [...input.entries].sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))) {
    let state: BuildabilityRow["state"] = "shortage";
    const reasons: string[] = [];
    if (!options.boards.includes(entry.board)) {
      state = "excluded";
      reasons.push("board-excluded");
    } else if (entry.identity.state === "unknown") {
      state = "unknown";
      reasons.push("deck-identity-unknown");
    } else if (!options.includeBasicLands && !basicFacts.has(entry.identity.oracleId)) {
      state = "unknown";
      reasons.push("basic-land-facts-unknown");
    } else if (!options.includeBasicLands && basicFacts.get(entry.identity.oracleId)) {
      state = "excluded";
      reasons.push("basic-land-excluded");
    }
    const row: BuildabilityRow = {
      entryId: entry.entryId,
      state,
      requiredQuantity: state === "excluded" ? 0 : entry.quantity,
      matchedQuantity: 0,
      missingQuantity: null,
      reasons,
      candidates: [],
    };
    rows.push(row);
    if (state === "excluded" || state === "unknown" || entry.identity.state !== "known") continue;
    const oracle = entry.identity.oracleId;
    const group = groups.get(oracle) ?? [];
    group.push(entry);
    groups.set(oracle, group);
    // Null inventory facts are wildcards for uncertainty, never proved candidates.
    const lock = options.useSpecifiedVersions && entry.printing.state === "printing" ? entry.printing : null;
    const possibleFinishes = lock
      ? [unknownFinishesByPrinting.get(null), unknownFinishesByPrinting.get(lock.printingId)]
      : [unknownFinishes];
    if (
      possibleFinishes.some((finishes) =>
        lock?.finish.state === "exact"
          ? finishes?.has(null) || finishes?.has(lock.finish.value)
          : finishes && finishes.size > 0,
      )
    )
      uncertainOracles.add(oracle);
    for (const lot of lotsByOracle.get(oracle) ?? []) {
      if (++inspected > 200_000)
        return {
          state: "unavailable",
          reason: "comparison-too-large",
          deckId: input.deckId,
          versionId: input.versionId,
        };
      const scope = scopeById.get(lot.collectionId)!;
      const classification = classifyBuildabilityCopy(entry, lot, options);
      row.candidates.push({
        lot,
        collectionName: scope.displayName,
        locationKind: scope.kind,
        ...classification,
        ...(lot.poolKey && scope.kind === "registered-deck"
          ? { reasons: [...classification.reasons, "explicit-transfer-required"] }
          : {}),
        matchedQuantity: 0,
      });
      if (classification.state === "unknown") uncertainOracles.add(oracle);
    }
    candidates.set(entry.entryId, row.candidates);
    if (unavailableScope) uncertainOracles.add(oracle);
  }
  for (const [oracle, entries] of groups) {
    maximumMatching(entries, lotsByOracle.get(oracle) ?? [], candidates);
  }
  for (const row of rows) {
    if (row.state === "excluded" || row.state === "unknown") continue;
    row.matchedQuantity = row.candidates.reduce((total, candidate) => total + candidate.matchedQuantity, 0);
    const entry = entryById.get(row.entryId)!;
    const remaining = row.requiredQuantity - row.matchedQuantity;
    if (remaining === 0) {
      row.state = "matched";
      row.missingQuantity = 0;
    } else if (entry.identity.state === "known" && uncertainOracles.has(entry.identity.oracleId)) {
      row.state = "unknown";
      row.reasons.push(unavailableScope ? "selected-collection-unavailable" : "competing-availability-unknown");
    } else {
      row.state = "shortage";
      row.missingQuantity = remaining;
    }
  }
  const unknownQuantity = rows
    .filter((row) => row.state === "unknown")
    .reduce((sum, row) => sum + row.requiredQuantity - row.matchedQuantity, 0);
  return {
    state: "compared",
    deckId: input.deckId,
    versionId: input.versionId,
    options,
    scopes: selected.sort((a, b) => (a.collectionId < b.collectionId ? -1 : a.collectionId > b.collectionId ? 1 : 0)),
    rows,
    requiredQuantity: rows.reduce((sum, row) => sum + row.requiredQuantity, 0),
    matchedQuantity: rows.reduce((sum, row) => sum + row.matchedQuantity, 0),
    missingQuantity: unknownQuantity ? null : rows.reduce((sum, row) => sum + (row.missingQuantity ?? 0), 0),
    unknownQuantity,
    ...(input.sourceHeads ? { sourceHeads: input.sourceHeads } : {}),
  };
}
