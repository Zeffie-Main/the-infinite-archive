import { describe, expect, it } from "vitest";
import { DECK_TITLE_MAX_LENGTH } from "./decks.js";
import {
  apiHealthSchema,
  catalogReviewBindingSchema,
  backupStatusResponseSchema,
  cardSearchResponseSchema,
  catalogStatusResponseSchema,
  commanderFactsStatusResponseSchema,
  collectionHeadStatusSchema,
  collectionPrintingCountsSchema,
  commanderDeckLegalityQuerySchema,
  commanderDeckLegalityResponseSchema,
  deckFilePreviewResponseSchema,
  deckListResponseSchema,
  deckPresentationSaveRequestSchema,
  deckPrintingOptionsResponseSchema,
  deckPrintingPickerQuerySchema,
  deckSummarySchema,
  deckVersionSummarySchema,
  deckVersionsResponseSchema,
  managedBackupEnrollRequestSchema,
  managedBackupEnrollmentStatusSchema,
  managedBackupRetirementSchema,
  managedBackupUnenrollRequestSchema,
  mediaStatusResponseSchema,
  printingArtVariantsResponseSchema,
  printingBrowserTextFactsResponseSchema,
} from "./wire.js";
import { deckEntryCatalogFactsResponseSchema } from "./wire.js";

const DECK_ID = "1b8d1f1a-18cf-4adc-a5c1-453482f4e417";
const VERSION_ID = "1931d527-33a1-4983-a76e-17578f6050f4";
const CATALOG_SNAPSHOT_ID = "2931d527-33a1-4983-a76e-17578f6050f4";

describe("deck library wire contracts", () => {
  const summary = {
    deckId: DECK_ID,
    createdAt: "2026-09-18T02:04:00.484Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId: VERSION_ID,
    revision: 1,
    title: "Ayli, Eternal Pilgrim - Life",
    entryCount: 101,
    commanderColors: ["W", "B"],
    commanderColorState: "known",
    artwork: null,
    registered: false,
  };

  it("accepts a server deck summary and its list envelope", () => {
    expect(deckSummarySchema.safeParse(summary).success).toBe(true);
    expect(deckSummarySchema.safeParse({ ...summary, registered: true }).success).toBe(true);
    expect(deckListResponseSchema.safeParse({ decks: [summary] }).success).toBe(true);
  });

  it("rejects malformed summaries instead of fabricating facts", () => {
    expect(deckSummarySchema.safeParse({ ...summary, commanderColorState: "maybe" }).success).toBe(false);
    expect(deckSummarySchema.safeParse({ ...summary, deckId: "not-a-uuid" }).success).toBe(false);
    expect(deckSummarySchema.safeParse({ ...summary, registered: "yes" }).success).toBe(false);
    expect(deckListResponseSchema.safeParse({ decks: [summary, { junk: true }] }).success).toBe(false);
  });

  it("accepts an exact persisted artwork reference and rejects malformed indexes", () => {
    expect(
      deckSummarySchema.safeParse({
        ...summary,
        artwork: { printingId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b", faceIndex: -1 },
      }).success,
    ).toBe(true);
    expect(
      deckSummarySchema.safeParse({
        ...summary,
        artwork: { printingId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b", faceIndex: 21 },
      }).success,
    ).toBe(false);
    expect(
      deckSummarySchema.safeParse({
        ...summary,
        artwork: { printingId: "not-a-uuid", faceIndex: 0 },
      }).success,
    ).toBe(false);
    expect(deckSummarySchema.safeParse({ ...summary, artwork: { faceIndex: 0 } }).success).toBe(false);
  });

  it("accepts a server version summary including an explicit null predecessor", () => {
    const version = {
      versionId: VERSION_ID,
      revision: 2,
      previousVersionId: null,
      createdAt: "2026-09-18T02:10:00.000Z",
      title: "Renamed deck",
      active: true,
    };
    expect(deckVersionSummarySchema.safeParse(version).success).toBe(true);
    expect(deckVersionsResponseSchema.safeParse({ versions: [version] }).success).toBe(true);
  });

  it("accepts 500-character deck titles and refuses 501 in every title wire schema", () => {
    const title500 = "x".repeat(DECK_TITLE_MAX_LENGTH);
    const title501 = "x".repeat(DECK_TITLE_MAX_LENGTH + 1);
    const version = {
      versionId: VERSION_ID,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-09-18T02:10:00.000Z",
      active: true,
    };
    const presentation = { expectedActiveVersionId: VERSION_ID, artwork: null };
    expect(deckSummarySchema.safeParse({ ...summary, title: title500 }).success).toBe(true);
    expect(deckSummarySchema.safeParse({ ...summary, title: title501 }).success).toBe(false);
    expect(deckListResponseSchema.safeParse({ decks: [{ ...summary, title: title500 }] }).success).toBe(true);
    expect(deckListResponseSchema.safeParse({ decks: [{ ...summary, title: title501 }] }).success).toBe(false);
    expect(deckPresentationSaveRequestSchema.safeParse({ ...presentation, title: title500 }).success).toBe(true);
    expect(deckPresentationSaveRequestSchema.safeParse({ ...presentation, title: title501 }).success).toBe(false);
    expect(deckVersionSummarySchema.safeParse({ ...version, title: title500 }).success).toBe(true);
    expect(deckVersionSummarySchema.safeParse({ ...version, title: title501 }).success).toBe(false);
    expect(deckVersionsResponseSchema.safeParse({ versions: [{ ...version, title: title500 }] }).success).toBe(true);
    expect(deckVersionsResponseSchema.safeParse({ versions: [{ ...version, title: title501 }] }).success).toBe(false);
  });
});

describe("Commander deck-legality wire contract", () => {
  const profileId = "commander-fixture-v1";
  const evaluated = (
    state: "legal" | "illegal" | "unknown" | "unsupported",
    reason: "commander-count" | "deck-size" | "card-facts-unknown" | "card-facts-unsupported",
  ) => ({
    state: "evaluated" as const,
    deckId: DECK_ID,
    deckVersionId: VERSION_ID,
    deckRevision: 3,
    profileId,
    effectiveDate: "2026-09-25",
    catalogSnapshotId: CATALOG_SNAPSHOT_ID,
    result: {
      schemaVersion: 1 as const,
      state,
      profileId,
      effectiveDate: "2026-09-25",
      catalogSnapshotId: CATALOG_SNAPSHOT_ID,
      findings: [{ state, reason, profileId, scope: "deck" as const }],
    },
  });

  it.each([
    ["legal", "commander-count"],
    ["illegal", "deck-size"],
    ["unknown", "card-facts-unknown"],
    ["unsupported", "card-facts-unsupported"],
  ] as const)("accepts an evaluated %s result with exact provenance", (state, reason) => {
    expect(commanderDeckLegalityResponseSchema.safeParse(evaluated(state, reason)).success).toBe(true);
  });

  it("carries the profile's deck size and still accepts a result stored without one", () => {
    const stored = evaluated("legal", "deck-size");
    const deckSize = { state: "known", value: { exact: 100 } };
    const current = { ...stored, result: { ...stored.result, deckSize } };
    expect(commanderDeckLegalityResponseSchema.parse(stored)).not.toHaveProperty("result.deckSize");
    expect(commanderDeckLegalityResponseSchema.parse(current)).toHaveProperty("result.deckSize", deckSize);
  });

  it("accepts only a complete No format unsupported result", () => {
    const result = {
      state: "unsupported-format",
      format: "no-format",
      deckId: DECK_ID,
      deckVersionId: VERSION_ID,
      deckRevision: 3,
    };
    expect(commanderDeckLegalityResponseSchema.safeParse(result).success).toBe(true);
    expect(
      commanderDeckLegalityResponseSchema.safeParse({ ...result, format: "commander-paper-multiplayer" }).success,
    ).toBe(false);
    expect(commanderDeckLegalityResponseSchema.safeParse({ ...result, deckVersionId: undefined }).success).toBe(false);
  });

  it("accepts explicit missing deck, version, profile, and catalog states", () => {
    const cases = [
      { state: "unavailable", reason: "deck-not-found", deckId: DECK_ID },
      {
        state: "unavailable",
        reason: "version-not-found",
        deckId: DECK_ID,
        requestedVersionId: VERSION_ID,
      },
      {
        state: "unavailable",
        reason: "no-active-profile",
        deckId: DECK_ID,
        deckVersionId: VERSION_ID,
        deckRevision: 3,
      },
      {
        state: "unavailable",
        reason: "profile-catalog-unavailable",
        deckId: DECK_ID,
        deckVersionId: VERSION_ID,
        deckRevision: 3,
        profileId,
        catalogSnapshotId: CATALOG_SNAPSHOT_ID,
      },
      {
        state: "unavailable",
        reason: "missing-card-facts",
        deckId: DECK_ID,
        deckVersionId: VERSION_ID,
        deckRevision: 3,
        profileId,
        catalogSnapshotId: CATALOG_SNAPSHOT_ID,
        unavailableOracleIds: ["3931d527-33a1-4983-a76e-17578f6050f4"],
      },
    ];
    for (const value of cases) {
      expect(commanderDeckLegalityResponseSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
    }
  });

  it("rejects malformed queries, envelopes, and mismatched result provenance", () => {
    expect(commanderDeckLegalityQuerySchema.safeParse({}).success).toBe(true);
    expect(commanderDeckLegalityQuerySchema.safeParse({ versionId: VERSION_ID }).success).toBe(true);
    expect(commanderDeckLegalityQuerySchema.safeParse({ versionId: "not-a-uuid" }).success).toBe(false);
    expect(commanderDeckLegalityQuerySchema.safeParse({ extra: true }).success).toBe(false);

    expect(
      commanderDeckLegalityResponseSchema.safeParse({
        ...evaluated("legal", "commander-count"),
        result: { ...evaluated("legal", "commander-count").result, profileId: "another-profile" },
      }).success,
    ).toBe(false);
    expect(
      commanderDeckLegalityResponseSchema.safeParse({
        state: "unavailable",
        reason: "version-not-found",
        deckId: DECK_ID,
      }).success,
    ).toBe(false);
    expect(
      commanderDeckLegalityResponseSchema.safeParse({
        state: "unavailable",
        reason: "profile-catalog-unavailable",
        deckId: DECK_ID,
        deckVersionId: VERSION_ID,
        deckRevision: 3,
        profileId,
      }).success,
    ).toBe(false);
    expect(
      commanderDeckLegalityResponseSchema.safeParse({
        ...evaluated("illegal", "deck-size"),
        ownsAllCards: true,
      }).success,
    ).toBe(false);
  });
});

describe("deck presentation save wire contract", () => {
  const printingId = "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b";

  it("accepts a combined name and artwork save, a clear, and a null artwork", () => {
    const base = { title: "Renamed deck", expectedActiveVersionId: VERSION_ID };
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { printingId, faceIndex: 0 },
      }).success,
    ).toBe(true);
    expect(deckPresentationSaveRequestSchema.safeParse({ ...base, artwork: null }).success).toBe(true);
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { printingId, faceIndex: -1 },
      }).success,
    ).toBe(true);
  });

  it("rejects malformed IDs, unsupported face indexes, blank titles, and unknown keys", () => {
    const base = { title: "Renamed deck", expectedActiveVersionId: VERSION_ID };
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { printingId: "not-a-uuid", faceIndex: 0 },
      }).success,
    ).toBe(false);
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { printingId, faceIndex: 21 },
      }).success,
    ).toBe(false);
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { printingId, faceIndex: -2 },
      }).success,
    ).toBe(false);
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { printingId },
      }).success,
    ).toBe(false);
    expect(
      deckPresentationSaveRequestSchema.safeParse({
        ...base,
        artwork: { faceIndex: 0 },
      }).success,
    ).toBe(false);
    expect(deckPresentationSaveRequestSchema.safeParse({ ...base, title: "   " }).success).toBe(false);
    expect(deckPresentationSaveRequestSchema.safeParse({ ...base, artwork: null, extra: true }).success).toBe(false);
  });
});

describe("reviewed deck-file import wire contract", () => {
  const preview = {
    format: "manabox-deck-text-v1",
    sourceContentSha256: "a".repeat(64),
    sourceBytes: 412,
    state: "needs-review",
    rows: [
      {
        lineNumber: 3,
        raw: "1 Sol Ring",
        state: "matched",
        value: { board: "mainboard", quantity: 1, name: "Sol Ring" },
        resolution: {
          state: "matched",
          oracleId: { state: "known", value: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b" },
          canonicalName: "Sol Ring",
        },
      },
      {
        lineNumber: 7,
        raw: "2 Rando Cardx",
        state: "unresolved",
        resolution: { state: "unresolved", reason: "No matching card name found" },
      },
    ],
    summary: {
      sourceRows: 9,
      parsedQuantity: 8,
      matchedRows: 1,
      matchedQuantity: 1,
      ambiguousRows: 0,
      unresolvedRows: 1,
      invalidRows: 0,
      reviewQuantity: 1,
    },
  };

  it("accepts a server file preview envelope with the expected catalog snapshot", () => {
    const parsed = deckFilePreviewResponseSchema.safeParse({
      ...preview,
      expectedCatalogSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects previews missing the expected snapshot or with unknown row states", () => {
    expect(deckFilePreviewResponseSchema.safeParse(preview).success).toBe(false);
    expect(
      deckFilePreviewResponseSchema.safeParse({
        ...preview,
        expectedCatalogSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
        rows: [{ ...preview.rows[0], state: "matched-typo" }],
      }).success,
    ).toBe(false);
  });
});

describe("health and maintenance status wire contracts", () => {
  it("accepts the live health payload shape", () => {
    const parsed = apiHealthSchema.safeParse({
      service: "mtg-tool",
      status: "ok",
      writeToken: "61d8f9e3-05a2-4df3-927d-b599b64ebfef",
      catalog: {
        snapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
        provider: "scryfall",
        feed: "all_cards",
        providerUpdatedAt: "2026-09-17T21:18:12.787+00:00",
        retrievedAt: "2026-09-17T22:38:09.921Z",
        contentSha256: "5d83477b5b82ded5ab250ee45a71187eaccf88ba4c310916d4a963bba12782c4",
        distinctCardNames: 35490,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it.each(["healthy", "pending-smoke", "blocked", "unavailable"])(
    "accepts composition availability %s",
    (availability) => {
      expect(
        apiHealthSchema.safeParse({
          service: "mtg-tool",
          status: "ok",
          writeToken: "local-token",
          catalog: null,
          catalogAvailability: availability,
        }).success,
      ).toBe(true);
      expect(
        catalogStatusResponseSchema.safeParse({ active: null, availability, refresh: { state: "idle" } }).success,
      ).toBe(true);
    },
  );

  it("rejects unknown availability and malformed composition backup receipts", () => {
    expect(
      apiHealthSchema.safeParse({
        service: "mtg-tool",
        status: "ok",
        writeToken: "local-token",
        catalog: null,
        catalogAvailability: "guess",
      }).success,
    ).toBe(false);
    expect(
      catalogStatusResponseSchema.safeParse({ active: null, availability: "guess", refresh: { state: "idle" } })
        .success,
    ).toBe(false);
    const backup = {
      state: "succeeded",
      fileName: "local.bundle",
      bundleFormat: "mtg-tool-production-composition-backup-v1",
      bundleId: "ab".repeat(32),
    };
    expect(backupStatusResponseSchema.safeParse({ backup }).success).toBe(true);
    expect(backupStatusResponseSchema.safeParse({ backup: { ...backup, bundleId: "unknown" } }).success).toBe(false);
    expect(backupStatusResponseSchema.safeParse({ backup: { ...backup, bundleFormat: "" } }).success).toBe(false);
  });

  it("bounds managed replacement outcomes and enrollment status", () => {
    const retired = {
      status: "retired",
      safeToDelete: true,
      quarantinePath: "D:\\Project Trash\\managed-retired-predecessor-1",
      receiptPath: "D:\\fixtures\\state\\custody\\retirement-predecessor-1.json",
    };
    expect(managedBackupRetirementSchema.safeParse({ status: "none" }).success).toBe(true);
    for (const status of ["deleted", "absent"]) {
      expect(managedBackupRetirementSchema.safeParse({ status }).success).toBe(true);
      expect(managedBackupRetirementSchema.safeParse({ ...retired, status }).success).toBe(false);
    }
    expect(managedBackupRetirementSchema.safeParse(retired).success).toBe(true);
    expect(
      managedBackupRetirementSchema.safeParse({
        status: "pending",
        safeToDelete: false,
        reason: "Predecessor is still open",
        sourcePath: "D:\\fixtures\\backups\\managed-backup-1",
      }).success,
    ).toBe(true);
    // Only a verified move may claim SAFE.
    expect(managedBackupRetirementSchema.safeParse({ ...retired, safeToDelete: false }).success).toBe(false);
    expect(managedBackupRetirementSchema.safeParse({ ...retired, quarantinePath: "" }).success).toBe(false);
    expect(
      managedBackupRetirementSchema.safeParse({
        status: "pending",
        safeToDelete: false,
        reason: "x".repeat(501),
        sourcePath: "D:\\fixtures\\backups\\managed-backup-1",
      }).success,
    ).toBe(false);
    expect(managedBackupRetirementSchema.safeParse({ ...retired, extra: true }).success).toBe(false);

    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: false,
        reason: "Managed replacement is unavailable",
      }).success,
    ).toBe(true);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: true,
        enrolled: true,
        destinationDirectory: "D:\\fixtures\\backups",
        quarantineRoot: "D:\\Project Trash",
        enrolledAt: "2026-10-22T12:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: true,
        enrolled: false,
        destinationDirectory: "D:\\fixtures\\backups",
        reason: "The selected backup folder changed; enroll it to replace backups automatically.",
      }).success,
    ).toBe(true);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: true,
        enrolled: false,
        destinationDirectory: "D:\\fixtures\\backups",
        automaticRetirement: true,
      }).success,
    ).toBe(true);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: true,
        enrolled: false,
        automaticRetirement: "yes",
      }).success,
    ).toBe(false);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({ supported: true, enrolled: true, extra: true }).success,
    ).toBe(false);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: true,
        enrolled: true,
        destinationDirectory: "x".repeat(4097),
      }).success,
    ).toBe(false);
    expect(
      managedBackupEnrollmentStatusSchema.safeParse({
        supported: true,
        enrolled: true,
        enrolledAt: "not-a-time",
      }).success,
    ).toBe(false);
  });

  it("requires explicit managed enrollment confirmation only", () => {
    expect(managedBackupEnrollRequestSchema.safeParse({ confirm: true }).success).toBe(true);
    expect(managedBackupUnenrollRequestSchema.safeParse({ confirm: true }).success).toBe(true);
    expect(managedBackupEnrollRequestSchema.safeParse({}).success).toBe(false);
    expect(managedBackupEnrollRequestSchema.safeParse({ confirm: false }).success).toBe(false);
    expect(
      managedBackupEnrollRequestSchema.safeParse({ confirm: true, destinationDirectory: "D:\\elsewhere" }).success,
    ).toBe(false);
    expect(managedBackupUnenrollRequestSchema.safeParse({ confirm: false }).success).toBe(false);
  });

  it("accepts idle maintenance states and rejects impossible ones", () => {
    expect(catalogStatusResponseSchema.safeParse({ active: null, refresh: { state: "idle" } }).success).toBe(true);
    expect(
      backupStatusResponseSchema.safeParse({
        backup: { state: "running", startedAt: "2026-09-18T10:00:00.000Z", fileName: "x.sqlite" },
      }).success,
    ).toBe(true);
    expect(
      mediaStatusResponseSchema.safeParse({ cache: { configured: true }, hydrate: { state: "idle" } }).success,
    ).toBe(true);
    expect(catalogStatusResponseSchema.safeParse({ active: null, refresh: { state: "exploding" } }).success).toBe(
      false,
    );
  });

  it("accepts a two-step managed backup phase and rejects any other value", () => {
    for (const phase of ["copying", "verifying"]) {
      expect(backupStatusResponseSchema.safeParse({ backup: { state: "running", phase } }).success, phase).toBe(true);
    }
    expect(backupStatusResponseSchema.safeParse({ backup: { state: "running", phase: "verified" } }).success).toBe(
      false,
    );
    expect(backupStatusResponseSchema.safeParse({ backup: { state: "running", phase: null } }).success).toBe(false);
  });
});

describe("catalog refresh progress wire contract", () => {
  const active = {
    snapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
    provider: "scryfall",
    feed: "all_cards",
    providerUpdatedAt: "2026-09-17T21:18:12.787+00:00",
    retrievedAt: "2026-09-17T22:38:09.921Z",
    contentSha256: "5d83477b5b82ded5ab250ee45a71187eaccf88ba4c310916d4a963bbb9e44a1b",
  };
  const refresh = (progress?: unknown) => ({
    active,
    refresh: {
      state: "running",
      startedAt: "2026-09-18T10:00:00.000Z",
      ...(progress === undefined ? {} : { progress }),
    },
  });

  it("accepts a measured phase with a real total and a count without one", () => {
    expect(
      catalogStatusResponseSchema.safeParse(
        refresh({
          phase: "downloading",
          phaseStartedAt: "2026-09-18T10:00:01.000Z",
          lastProgressAt: "2026-09-18T10:00:09.000Z",
          counter: { completed: 40, total: 100, unit: "bytes" },
        }),
      ).success,
    ).toBe(true);
    expect(
      catalogStatusResponseSchema.safeParse(
        refresh({
          phase: "staging",
          phaseStartedAt: "2026-09-18T10:00:01.000Z",
          lastProgressAt: "2026-09-18T10:00:09.000Z",
          counter: { completed: 12_000, unit: "records" },
        }),
      ).success,
    ).toBe(true);
    // A phase with nothing countable carries no counter at all.
    expect(
      catalogStatusResponseSchema.safeParse(
        refresh({
          phase: "archiving",
          phaseStartedAt: "2026-09-18T10:00:01.000Z",
          lastProgressAt: "2026-09-18T10:00:01.000Z",
        }),
      ).success,
    ).toBe(true);
    // Progress is optional: idle and terminal states do not carry one.
    expect(catalogStatusResponseSchema.safeParse(refresh()).success).toBe(true);
    for (const phase of ["rebuilding", "packing", "inspecting", "linking"]) {
      expect(
        catalogStatusResponseSchema.safeParse(
          refresh({
            phase,
            phaseStartedAt: "2026-09-18T10:00:01.000Z",
            lastProgressAt: "2026-09-18T10:00:09.000Z",
            step: { current: 3, total: 7 },
            ...(phase === "rebuilding" ? { counter: { completed: 410, total: 540, unit: "records" } } : {}),
          }),
        ).success,
        phase,
      ).toBe(true);
    }
  });

  it("rejects phase names, counters, and timestamps it cannot verify", () => {
    const base = {
      phase: "downloading",
      phaseStartedAt: "2026-09-18T10:00:01.000Z",
      lastProgressAt: "2026-09-18T10:00:09.000Z",
    };
    const rejected = [
      { ...base, phase: "guessing" },
      { ...base, phase: "preparing" },
      { ...base, lastProgressAt: "10:00" },
      { ...base, phaseStartedAt: "yesterday" },
      { phase: "downloading", lastProgressAt: "2026-09-18T10:00:09.000Z" },
      // A total smaller than the completed count is not a measurement.
      { ...base, counter: { completed: 400, total: 100, unit: "bytes" } },
      { ...base, counter: { completed: -1, total: 100, unit: "bytes" } },
      { ...base, counter: { completed: 1.5, unit: "records" } },
      { ...base, counter: { completed: 1, unit: "cards" } },
      { ...base, counter: { completed: 1, total: 2, unit: "bytes", percent: 50 } },
      // No derived percentage, weight, or estimate may be carried as a field.
      { ...base, percent: 40 },
      { ...base, etaSeconds: 30 },
      { ...base, weight: 0.25 },
      // A step is a bounded position; it cannot be ahead of its total or malformed.
      { ...base, step: { current: 0, total: 7 } },
      { ...base, step: { current: 8, total: 7 } },
      { ...base, step: { current: 3, total: 0 } },
      { ...base, step: { current: 21, total: 21 } },
      { ...base, step: { current: 1.5, total: 7 } },
      { ...base, step: { current: 3 } },
      { ...base, step: { current: 3, total: 7, percent: 43 } },
    ];
    for (const progress of rejected) {
      expect(catalogStatusResponseSchema.safeParse(refresh(progress)).success, JSON.stringify(progress)).toBe(false);
    }
  });

  it("still requires the active catalog identity alongside any progress", () => {
    const body = refresh({
      phase: "activating",
      phaseStartedAt: "2026-09-18T10:00:01.000Z",
      lastProgressAt: "2026-09-18T10:00:01.000Z",
    });
    expect(
      catalogStatusResponseSchema.safeParse({ ...body, active: { ...active, contentSha256: undefined } }).success,
    ).toBe(false);
    expect(
      catalogStatusResponseSchema.safeParse({ active: null, refresh: { state: "idle", progress: null } }).success,
    ).toBe(false);
  });
});

describe("collection head status wire contract", () => {
  const active = {
    sourceNamespace: "primary-collection",
    activeSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
  };

  it("accepts an active head and an explicit null head", () => {
    expect(collectionHeadStatusSchema.safeParse(active).success).toBe(true);
    // A null snapshot means "no active collection"; it must not be represented
    // as an empty string or a missing key.
    expect(
      collectionHeadStatusSchema.safeParse({ sourceNamespace: "primary-collection", activeSnapshotId: null }).success,
    ).toBe(true);
  });

  it("rejects malformed payloads", () => {
    expect(collectionHeadStatusSchema.safeParse({ sourceNamespace: "primary-collection" }).success).toBe(false);
    expect(collectionHeadStatusSchema.safeParse({ sourceNamespace: "", activeSnapshotId: null }).success).toBe(false);
    expect(
      collectionHeadStatusSchema.safeParse({ sourceNamespace: "primary-collection", activeSnapshotId: "not-a-uuid" })
        .success,
    ).toBe(false);
    expect(
      collectionHeadStatusSchema.safeParse({ sourceNamespace: "primary-collection", activeSnapshotId: undefined })
        .success,
    ).toBe(false);
    expect(collectionHeadStatusSchema.safeParse(null).success).toBe(false);
  });

  it("rejects extra fields so it cannot become a lot or path payload", () => {
    expect(collectionHeadStatusSchema.safeParse({ ...active, totalLots: 5299 }).success).toBe(false);
    expect(collectionHeadStatusSchema.safeParse({ ...active, items: [] }).success).toBe(false);
    expect(
      collectionHeadStatusSchema.safeParse({ ...active, databasePath: "C:\\private\\catalog.sqlite" }).success,
    ).toBe(false);
  });
});

describe("cards wire contracts", () => {
  it("requires a nonempty, valid text-face projection for every printing variant", () => {
    const face = {
      faceIndex: 0,
      oracleText: { state: "known", value: "Oracle" },
      printedText: { state: "unknown", reason: "not-applicable" },
      flavorText: { state: "known", value: "" },
      oracleSource: { state: "known", value: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b" },
      printingSource: { state: "known", value: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b" },
    };
    expect(
      printingBrowserTextFactsResponseSchema.safeParse({
        state: "resolved",
        variants: [{ printingId: "printing", textFaces: [face] }],
      }).success,
    ).toBe(true);
    expect(
      printingBrowserTextFactsResponseSchema.safeParse({
        state: "resolved",
        variants: [{ printingId: "printing", textFaces: [] }],
      }).success,
    ).toBe(false);
  });

  it("accepts server card search matches", () => {
    const parsed = cardSearchResponseSchema.safeParse({
      query: "sol",
      matches: [
        {
          oracleId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b",
          canonicalName: "Sol Ring",
          matchedName: "Sol Ring",
          matchKind: "primary",
          sourceSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
        },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(cardSearchResponseSchema.safeParse({ query: "", matches: [] }).success).toBe(false);
  });

  it("accepts printing art variants with explicit image knowledge states", () => {
    const parsed = printingArtVariantsResponseSchema.safeParse({
      variants: [
        {
          printingId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b",
          canonicalName: "Sol Ring",
          setCode: "c14",
          collectorNumber: "271",
          language: "en",
          images: [
            { faceIndex: 0, normalUri: { state: "known", value: "https://cards.scryfall.io/normal/front/x.jpg" } },
            { faceIndex: 1, normalUri: { state: "unknown", reason: "missing" } },
          ],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(
      printingArtVariantsResponseSchema.safeParse({
        variants: [
          {
            printingId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b",
            canonicalName: "Sol Ring",
            setCode: "c14",
            collectorNumber: "271",
            language: "en",
            images: [{ faceIndex: 0, normalUri: { state: "maybe", value: "x" } }],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("projects art options from the richer printing-browser response", () => {
    const parsed = printingArtVariantsResponseSchema.safeParse({
      state: "resolved",
      card: { canonicalName: "Sol Ring" },
      filters: { game: "paper" },
      coverage: { totalPrintings: 1 },
      variants: [
        {
          printingId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b",
          canonicalName: "Sol Ring",
          setCode: "c14",
          collectorNumber: "271",
          language: "en",
          finish: "nonfoil",
          images: [
            {
              faceIndex: 0,
              normalUri: { state: "known", value: "https://cards.scryfall.io/normal/front/x.jpg" },
              smallUri: { state: "known", value: "https://cards.scryfall.io/small/front/x.jpg" },
              status: "highres_scan",
              provider: "scryfall",
              sourceSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
            },
          ],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.variants[0]?.images[0]).toEqual({
        faceIndex: 0,
        normalUri: { state: "known", value: "https://cards.scryfall.io/normal/front/x.jpg" },
      });
    }
  });
});

describe("catalog review wire binding", () => {
  const review = {
    version: 1,
    storeId: "store",
    generationId: "generation",
    dependencySetId: "a".repeat(64),
    activationSequence: "0",
    referenceEpoch: "9223372036854775807",
    gateRevision: "1",
    sourceSnapshotId: "source",
  };
  it("preserves lossless counters in reviewed list responses and legacy envelopes", () => {
    expect(deckListResponseSchema.parse({ decks: [], catalogReview: review }).catalogReview).toEqual(review);
    expect(deckListResponseSchema.parse({ decks: [] })).toEqual({ decks: [] });
  });
  it("accepts persisted production UUID dependency sets and rejects malformed identifiers", () => {
    const production = { ...review, dependencySetId: CATALOG_SNAPSHOT_ID };
    expect(deckListResponseSchema.parse({ decks: [], catalogReview: production }).catalogReview).toEqual(production);
    for (const dependencySetId of ["", "production-set", `${CATALOG_SNAPSHOT_ID}\n`, "g".repeat(64)]) {
      expect(catalogReviewBindingSchema.safeParse({ ...review, dependencySetId }).success).toBe(false);
    }
  });
  it("rejects incomplete, unknown and overflow review fields", () => {
    for (const referenceEpoch of ["", "-1", "01", "1.5", "9223372036854775808", "x".repeat(500)]) {
      expect(catalogReviewBindingSchema.safeParse({ ...review, referenceEpoch }).success).toBe(false);
    }
    expect(catalogReviewBindingSchema.safeParse({ ...review, extra: true }).success).toBe(false);
    expect(catalogReviewBindingSchema.safeParse({ ...review, generationId: undefined }).success).toBe(false);
    expect(catalogReviewBindingSchema.safeParse({ ...review, dependencySetId: "G".repeat(64) }).success).toBe(false);
  });
});

it("validates independent rules-data provenance and unsupported status", () => {
  const active = {
    snapshotId: CATALOG_SNAPSHOT_ID,
    provider: "scryfall",
    feed: "oracle_cards",
    providerUpdatedAt: "2026-10-03T00:00:00Z",
    retrievedAt: "2026-10-03T00:00:01Z",
    contentSha256: "a".repeat(64),
    sourceSchema: "scryfall-oracle-cards-commander-v1",
    schemaVersion: 1,
    factCount: 4,
  };
  expect(
    commanderFactsStatusResponseSchema.parse({ supported: true, active, refresh: { state: "idle" } }).active,
  ).toEqual(active);
  expect(
    commanderFactsStatusResponseSchema.parse({ supported: false, active: null, refresh: { state: "idle" } }).supported,
  ).toBe(false);
  for (const change of [
    { factCount: 0 },
    { schemaVersion: 2 },
    { contentSha256: "bad" },
    { providerUpdatedAt: "unknown" },
  ]) {
    expect(
      commanderFactsStatusResponseSchema.safeParse({
        supported: true,
        active: { ...active, ...change },
        refresh: { state: "idle" },
      }).success,
    ).toBe(false);
  }
});

describe("deck printing option image sizes", () => {
  const response = (smallUri: unknown) => ({
    state: "resolved",
    variants: [
      {
        printingId: "20000000-0000-4000-8000-000000000001",
        canonicalName: "Fixture Card",
        setCode: "tst",
        collectorNumber: "001",
        language: "en",
        finish: "nonfoil",
        eligible: true,
        images: [{ faceIndex: -1, normalUri: { state: "unknown", reason: "not-in-source" }, smallUri }],
      },
    ],
  });

  it("keeps a valued small URI and rejects a known one without a value", () => {
    const smallUri = { state: "known", value: "https://cards.scryfall.io/small/fixture.jpg" };
    expect(deckPrintingOptionsResponseSchema.parse(response(smallUri)).variants[0]!.images![0]!.smallUri).toEqual(
      smallUri,
    );
    expect(deckPrintingOptionsResponseSchema.safeParse(response({ state: "known" })).success).toBe(false);
    expect(
      deckPrintingOptionsResponseSchema.parse(response({ state: "unknown", reason: "not-in-source" })).variants[0]!
        .images![0]!.smallUri,
    ).toEqual({ state: "unknown", reason: "not-in-source" });
  });
});

describe("card view facts", () => {
  const face = {
    faceIndex: 0,
    name: "Fixture",
    manaCost: "",
    typeLine: null,
    power: "*",
    toughness: "1+*",
    loyalty: null,
    defense: null,
    oracleText: null,
  };

  it("accepts unknown facts as null and bodies without faces, and rejects a face missing a fact", () => {
    const parse = (faces?: unknown) =>
      deckPrintingOptionsResponseSchema.safeParse({ state: "resolved", variants: [], ...(faces ? { faces } : {}) });
    expect(parse([face]).data?.faces).toEqual([face]);
    expect(parse().success).toBe(true);
    expect(parse([{ ...face, loyalty: undefined }]).success).toBe(false);
  });

  it("requires every owned count to name at least one holder, and tells a deck from a binder", () => {
    const id = "20000000-0000-4000-8000-000000000001";
    const parse = (holders: unknown[]) =>
      collectionPrintingCountsSchema.safeParse({
        counts: [{ printingId: id, finish: "nonfoil", quantity: 1, holders }],
      }).success;
    expect(parse([{ kind: "deck", deckId: id, displayName: "Deck", quantity: 1 }])).toBe(true);
    expect(parse([{ kind: "binder", collectionId: null, displayName: null, quantity: 1 }])).toBe(true);
    expect(parse([])).toBe(false);
    expect(parse([{ kind: "binder", deckId: id, displayName: "Deck", quantity: 1 }])).toBe(false);
  });
});

describe("deck printing picker query", () => {
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const printingId = "20000000-0000-4000-8000-000000000001";

  it("accepts an Oracle alone or a current printing and finish pair", () => {
    expect(deckPrintingPickerQuerySchema.parse({ oracleId })).toEqual({ oracleId });
    expect(
      deckPrintingPickerQuerySchema.parse({ oracleId, currentPrintingId: printingId, currentFinish: "foil" }),
    ).toEqual({ oracleId, currentPrintingId: printingId, currentFinish: "foil" });
    expect(deckPrintingPickerQuerySchema.parse({ oracleId, otherLanguages: "1" })).toEqual({
      oracleId,
      otherLanguages: "1",
    });
    expect(deckPrintingPickerQuerySchema.safeParse({ oracleId, otherLanguages: "0" }).success).toBe(false);
  });

  it("rejects an unknown key, a malformed identifier, and half a current printing", () => {
    expect(deckPrintingPickerQuerySchema.safeParse({ oracleId, extra: "1" }).success).toBe(false);
    expect(deckPrintingPickerQuerySchema.safeParse({ oracleId: "not-an-id" }).success).toBe(false);
    expect(deckPrintingPickerQuerySchema.safeParse({ oracleId, currentPrintingId: printingId }).success).toBe(false);
    expect(deckPrintingPickerQuerySchema.safeParse({ oracleId, currentFinish: "foil" }).success).toBe(false);
  });
});

describe("deck entry catalog facts response entryPrices", () => {
  const base = {
    versionId: "1931d527-33a1-4983-a76e-17578f6050f4",
    priceSummary: {
      state: "complete",
      amount: "4.25",
      currency: "USD",
      pricedQuantity: 1,
      totalQuantity: 1,
    },
    facts: [],
  };

  it("keeps entryPrices optional for older responses and accepts per-entry amounts or null", () => {
    expect(deckEntryCatalogFactsResponseSchema.safeParse(base).success).toBe(true);
    expect(
      deckEntryCatalogFactsResponseSchema.safeParse({
        ...base,
        entryPrices: [
          { entryId: "10000000-0000-4000-8000-000000000010", amount: "4.25" },
          { entryId: "10000000-0000-4000-8000-000000000011", amount: null },
        ],
      }).success,
    ).toBe(true);
  });

  it("rejects a malformed price entry instead of inventing a price", () => {
    expect(
      deckEntryCatalogFactsResponseSchema.safeParse({
        ...base,
        entryPrices: [{ entryId: "10000000-0000-4000-8000-000000000010", amount: 4.25 }],
      }).success,
    ).toBe(false);
  });
});

it("keeps the deck role optional and accepts only one known role per fact", () => {
  const schema = deckEntryCatalogFactsResponseSchema.shape.facts.element;
  const unknown = { state: "unknown", reason: "not-in-source" };
  const fact = {
    entryId: "10000000-0000-4000-8000-000000000010",
    manaValue: unknown,
    type: unknown,
    colors: unknown,
    rarity: unknown,
    set: unknown,
    manaCost: unknown,
    art: unknown,
  };
  expect(schema.parse(fact)).not.toHaveProperty("role");
  expect(schema.parse({ ...fact, role: "graveyard-hate" }).role).toBe("graveyard-hate");
  expect(schema.safeParse({ ...fact, role: ["wipe", "draw"] }).success).toBe(false);
  expect(schema.safeParse({ ...fact, role: "creature" }).success).toBe(false);
});
