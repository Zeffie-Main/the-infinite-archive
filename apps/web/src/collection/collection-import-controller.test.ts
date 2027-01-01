import { describe, expect, it } from "vitest";
import type { CatalogReviewBinding } from "@mtg-tool/shared";
import type { ImportPreview, NamedImportPreview } from "../shared/types.js";
import {
  destinationProblem,
  hasBlockingImportRows,
  importPreviewProblem,
  importSuccessMessage,
  legacyImportApplyBody,
  namedImportApplyBody,
  parseLegacyImportApplyResult,
  parseNamedImportApplyResult,
  reviewMatchesDestination,
} from "./collection-import-controller.js";

const catalogReview: CatalogReviewBinding = {
  version: 1,
  storeId: "store",
  generationId: "generation",
  dependencySetId: "dependencies",
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: "source",
};

function preview(overrides: Partial<ImportPreview> = {}): ImportPreview {
  return {
    format: "generic-collection-csv",
    adapterVersion: "1",
    sourceContentSha256: "a".repeat(64),
    contentSha256: "b".repeat(64),
    sourceBytes: 24,
    state: "ready",
    headers: ["quantity", "name"],
    summary: {
      sourceRows: 1,
      parsedQuantity: 2,
      matchedRows: 1,
      matchedQuantity: 2,
      ambiguousRows: 0,
      unresolvedRows: 0,
      invalidRows: 0,
      reviewQuantity: 0,
    },
    issues: [],
    issueCount: 0,
    hasErrors: false,
    hasWarnings: false,
    reviewRows: [],
    reviewRowCount: 0,
    expectedActiveSnapshotId: null,
    ...overrides,
  };
}

function namedReview(overrides: Partial<NamedImportPreview> = {}): NamedImportPreview {
  return {
    state: "ready",
    destination: { kind: "new", proposedCollectionId: "collection-id", name: "Binder A" },
    destinationReviewFingerprint: "c".repeat(64),
    expectedActiveSnapshotId: "snapshot",
    mode: "import-replace",
    preview: preview(),
    expectedCatalogReview: catalogReview,
    ...overrides,
  };
}

function expectRejectedImport(result: ReturnType<typeof parseLegacyImportApplyResult>, pattern: RegExp): void {
  expect(result.state).toBeUndefined();
  expect(result.rows).toBeUndefined();
  expect(result.quantity).toBeUndefined();
  expect(result.collectionId).toBeUndefined();
  expect(result.destinationKind).toBeUndefined();
  expect(result.error).toMatch(pattern);
}

describe("collection import controller", () => {
  it("blocks rows the service cannot apply and lists each affected row", () => {
    expect(hasBlockingImportRows(preview({ reviewRowCount: 1 }))).toBe(true);
    expect(
      hasBlockingImportRows(
        preview({
          hasErrors: true,
          issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid.", rowNumber: 3 }],
        }),
      ),
    ).toBe(true);
    expect(hasBlockingImportRows(preview())).toBe(false);

    const blocked = preview({
      reviewRowCount: 2,
      summary: { ...preview().summary, sourceRows: 2, matchedRows: 0, unresolvedRows: 1, invalidRows: 1 },
      reviewRows: [
        { rowNumber: 2, state: "unresolved", name: "Mystery Card", issues: [], resolution: { reason: "no-match" } },
        {
          rowNumber: 3,
          state: "invalid",
          name: "Bad Row",
          issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid." }],
        },
      ],
    });
    expect(importPreviewProblem(blocked)).toBe(
      "Nothing has been imported. 2 rows need attention:\n" +
        "Row 2: Mystery Card - no-match\n" +
        "Row 3: Bad Row - Quantity is invalid.",
    );
    expect(importPreviewProblem(blocked)).not.toMatch(/Unknown card/);

    const capped = preview({
      reviewRowCount: 25,
      reviewRows: Array.from({ length: 20 }, (_, index) => ({
        rowNumber: index + 2,
        state: "unresolved" as const,
        name: `Missing Card ${index + 1}`,
        issues: [],
        resolution: { reason: "no-match" },
      })),
    });
    expect(importPreviewProblem(capped)).toContain("25 rows need attention");
    expect(importPreviewProblem(capped)).toContain("+5 more.");
    expect(importPreviewProblem(capped).split("\n")).toHaveLength(22);
  });

  it("turns binder import reason codes into plain sentences and keeps unknown codes", () => {
    const rows = [
      { rowNumber: 2, state: "unresolved" as const, name: "A", issues: [], resolution: { reason: "name-not-found" } },
      {
        rowNumber: 3,
        state: "unresolved" as const,
        name: "B",
        issues: [],
        resolution: { reason: "printing-details-not-found" },
      },
      {
        rowNumber: 4,
        state: "ambiguous" as const,
        name: "C",
        issues: [],
        resolution: { reason: "printing-details-match-multiple-printings" },
      },
      {
        rowNumber: 5,
        state: "invalid" as const,
        name: "D",
        issues: [{ severity: "error" as const, code: "catalog-conflict", message: "internal detail" }],
        resolution: { reason: "catalog-conflict" },
      },
      {
        rowNumber: 6,
        state: "invalid" as const,
        name: "E",
        issues: [{ severity: "error" as const, code: "printing-detail-conflict", message: "internal detail" }],
        resolution: { reason: "printing-detail-conflict" },
      },
      {
        rowNumber: 7,
        state: "unresolved" as const,
        name: "F",
        issues: [],
        resolution: { reason: "unknown-code" },
      },
    ];
    const message = importPreviewProblem(preview({ reviewRowCount: rows.length, reviewRows: rows }));
    expect(message).toContain("Row 2: A - No card has this name.");
    expect(message).toContain("Row 3: B - This set and number do not exist.");
    expect(message).toContain("Row 4: C - Several printings match. Add the language.");
    expect(message).toContain("Row 5: D - The name, set or number do not agree.");
    expect(message).toContain("Row 6: E - The name, set or number do not agree.");
    expect(message).toContain("Row 7: F - unknown-code");
    expect(message).not.toContain("internal detail");
  });

  it("keeps a header-level error when there are no review rows", () => {
    expect(
      importPreviewProblem(
        preview({
          hasErrors: true,
          issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid.", rowNumber: 3 }],
        }),
      ),
    ).toBe("Nothing has been imported. Row 3: Quantity is invalid.");
    expect(importPreviewProblem(preview({ reviewRowCount: 2 }))).toContain("2 rows need attention");
  });

  it("names the pasted text line when text line numbers are supplied and keeps CSV rows as a control", () => {
    const oneRow = preview({
      reviewRowCount: 1,
      reviewRows: [
        {
          rowNumber: 2,
          state: "invalid",
          name: "Bad Row",
          issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid." }],
        },
      ],
    });
    expect(importPreviewProblem(oneRow, [1])).toContain("Line 1: Bad Row - Quantity is invalid.");
    expect(importPreviewProblem(oneRow)).toContain("Row 2: Bad Row - Quantity is invalid.");

    const twoRows = preview({
      reviewRowCount: 2,
      reviewRows: [
        {
          rowNumber: 2,
          state: "invalid",
          name: "Bad Row",
          issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid." }],
        },
        {
          rowNumber: 3,
          state: "invalid",
          name: "Other Row",
          issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid." }],
        },
      ],
    });
    expect(importPreviewProblem(twoRows, [1, 4])).toContain("Line 4: Other Row - Quantity is invalid.");
    expect(importPreviewProblem(twoRows)).toContain("Row 2: Bad Row - Quantity is invalid.");
    expect(importPreviewProblem(twoRows)).toContain("Row 3: Other Row - Quantity is invalid.");

    const errorPreview = preview({
      hasErrors: true,
      issues: [{ severity: "error", code: "invalid-quantity", message: "Quantity is invalid.", rowNumber: 2 }],
    });
    expect(importPreviewProblem(errorPreview, [3])).toBe("Nothing has been imported. Line 3: Quantity is invalid.");
  });

  it("keeps destination intent explicit and accepts hand-made and imported binders", () => {
    const destinations = [
      { collectionId: "imported", displayName: "Binder", kind: "import" as const },
      { collectionId: "manual", displayName: "Manual", kind: "manual" as const },
    ];
    expect(destinationProblem({ kind: "new", name: "  " }, destinations)).toMatch(/name/i);
    expect(destinationProblem({ kind: "new", name: "New" }, destinations)).toBeNull();
    expect(destinationProblem({ kind: "existing", collectionId: "manual" }, destinations)).toBeNull();
    expect(destinationProblem({ kind: "existing", collectionId: "absent" }, destinations)).toMatch(/Choose a binder/i);
    expect(destinationProblem({ kind: "existing", collectionId: "imported" }, destinations)).toBeNull();
  });

  it("binds Apply to the exact reviewed destination and response", () => {
    const review = namedReview();
    expect(reviewMatchesDestination({ kind: "new", name: "Binder A" }, review)).toBe(true);
    expect(reviewMatchesDestination({ kind: "new", name: "Other" }, review)).toBe(false);
    expect(
      reviewMatchesDestination(
        { kind: "existing", collectionId: "imported" },
        namedReview({ destination: { kind: "existing", collectionId: "imported" } }),
      ),
    ).toBe(true);
    expect(
      reviewMatchesDestination(
        { kind: "existing", collectionId: "other" },
        namedReview({ destination: { kind: "existing", collectionId: "imported" } }),
      ),
    ).toBe(false);

    const body = namedImportApplyBody(
      namedReview(),
      "quantity,name\n2,Binder A\n",
      [{ rowNumber: 2, printingId: "printing" }],
      true,
    );
    expect(body).toMatchObject({
      format: "auto",
      contentSha256: "b".repeat(64),
      sourceContentSha256: "a".repeat(64),
      destinationReviewFingerprint: "c".repeat(64),
      expectedActiveSnapshotId: "snapshot",
      acknowledgeWarnings: true,
      corrections: [{ rowNumber: 2, printingId: "printing" }],
    });
    expect(body).not.toHaveProperty("acknowledgeAdditionalHoldings");
  });

  it("parses confirmed named results for the exact reviewed destination", () => {
    const newReview = namedReview();
    expect(
      parseNamedImportApplyResult(
        {
          state: "applied",
          collectionId: "collection-id",
          destinationKind: "new",
          rows: 2,
          quantity: 5,
          collection: { id: "ignored" },
        },
        newReview,
      ),
    ).toEqual({
      state: "applied",
      collectionId: "collection-id",
      destinationKind: "new",
      rows: 2,
      quantity: 5,
    });
    expect(
      parseNamedImportApplyResult(
        { state: "no-op", collectionId: "collection-id", destinationKind: "new", rows: 0, quantity: 0 },
        newReview,
      ),
    ).toEqual({
      state: "no-op",
      collectionId: "collection-id",
      destinationKind: "new",
      rows: 0,
      quantity: 0,
    });

    const existingReview = namedReview({
      destination: { kind: "existing", collectionId: "imported" },
    });
    expect(
      parseNamedImportApplyResult(
        { state: "no-op", collectionId: "imported", destinationKind: "existing", rows: 1, quantity: 2 },
        existingReview,
      ),
    ).toEqual({
      state: "no-op",
      collectionId: "imported",
      destinationKind: "existing",
      rows: 1,
      quantity: 2,
    });
  });

  it("rejects unknown, missing and misdirected named results", () => {
    const review = namedReview();
    const valid = {
      state: "applied",
      collectionId: "collection-id",
      destinationKind: "new",
      rows: 2,
      quantity: 5,
    };
    for (const raw of [null, undefined, "applied", [], {}, { ...valid, state: "failed" }]) {
      expectRejectedImport(parseNamedImportApplyResult(raw, review), /confirm|result/i);
    }
    expectRejectedImport(parseNamedImportApplyResult({ ...valid, collectionId: undefined }, review), /collection/i);
    expectRejectedImport(parseNamedImportApplyResult({ ...valid, collectionId: "other" }, review), /collection/i);
    expectRejectedImport(
      parseNamedImportApplyResult({ ...valid, destinationKind: "existing" }, review),
      /destination/i,
    );
  });

  it("rejects invalid named totals instead of formatting a zero-count success", () => {
    const review = namedReview();
    const base = {
      state: "applied",
      collectionId: "collection-id",
      destinationKind: "new",
      quantity: 2,
    };
    for (const rows of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2", undefined]) {
      expectRejectedImport(parseNamedImportApplyResult({ ...base, rows }, review), /totals/i);
    }
    for (const quantity of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "2", undefined]) {
      expectRejectedImport(parseNamedImportApplyResult({ ...base, rows: 2, quantity }, review), /totals/i);
    }
  });

  it("parses confirmed legacy results without inventing a named identity", () => {
    expect(
      parseLegacyImportApplyResult({
        state: "applied",
        rows: 2,
        quantity: 5,
        collection: { id: "ignored" },
      }),
    ).toEqual({ state: "applied", rows: 2, quantity: 5 });
    expect(
      parseLegacyImportApplyResult({
        state: "no-op",
        rows: 0,
        quantity: 0,
        collectionId: "ignored",
        destinationKind: "new",
      }),
    ).toEqual({ state: "no-op", rows: 0, quantity: 0 });
  });

  it("rejects malformed legacy states and totals", () => {
    for (const raw of [null, [], {}, { state: "failed", rows: 1, quantity: 1 }]) {
      expectRejectedImport(parseLegacyImportApplyResult(raw), /confirm|result/i);
    }
    for (const rows of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, undefined]) {
      expectRejectedImport(parseLegacyImportApplyResult({ state: "applied", rows, quantity: 1 }), /totals/i);
    }
  });

  it("leaves the exact reviewed apply bodies unaffected", () => {
    const review = namedReview();
    const csv = "quantity,name\n2,Binder A\n";
    const corrections = [{ rowNumber: 2, printingId: "printing" }];
    const namedBody = namedImportApplyBody(review, csv, corrections, true);
    const legacyBody = legacyImportApplyBody(preview(), csv, corrections, false);
    const namedSnapshot = { ...namedBody, corrections: [...namedBody.corrections] };
    const legacySnapshot = { ...legacyBody, corrections: [...legacyBody.corrections] };

    parseNamedImportApplyResult(
      { state: "applied", collectionId: "collection-id", destinationKind: "new", rows: 2, quantity: 5 },
      review,
    );
    parseLegacyImportApplyResult({ state: "applied", rows: 2, quantity: 5 });

    expect(namedBody).toEqual(namedSnapshot);
    expect(legacyBody).toEqual(legacySnapshot);
    expect(namedBody).toMatchObject({
      csv,
      format: "auto",
      contentSha256: "b".repeat(64),
      sourceContentSha256: "a".repeat(64),
      destination: review.destination,
      corrections,
    });
    expect(legacyBody).toMatchObject({
      csv,
      format: "auto",
      contentSha256: "b".repeat(64),
      expectedActiveSnapshotId: null,
      acknowledgeWarnings: false,
      corrections,
    });
  });

  it("reports applied and no-op outcomes without technical binding language", () => {
    expect(importSuccessMessage({ state: "applied", rows: 2, quantity: 5 }, "Binder A")).toBe(
      "5 copies from 2 rows are now active in Binder A.",
    );
    expect(importSuccessMessage({ state: "no-op", rows: 1, quantity: 2 }, "Binder A")).toBe(
      "2 copies from 1 row are already active in Binder A.",
    );
  });
});
