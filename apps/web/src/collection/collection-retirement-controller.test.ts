import { describe, expect, it } from "vitest";
import {
  isRefreshRecommended,
  parseRetirementAcknowledgement,
  retirementRequestBody,
  type RetirementTarget,
} from "./collection-retirement-controller.js";

const collectionId = "22222222-2222-4222-8222-222222222222";
const otherId = "33333333-3333-4333-8333-333333333333";
const retiredAt = "2026-10-18T22:00:00.000Z";

function target(overrides: Partial<RetirementTarget> = {}): RetirementTarget {
  return {
    collectionId,
    displayName: "Binder A",
    activeSnapshotId: "snap-1",
    copyCount: 12,
    deletion: null,
    trigger: null,
    ...overrides,
  };
}

describe("collection deletion controller contracts", () => {
  it("sends only the reviewed label, head and moved-copy count, never an identity or timestamp", () => {
    const body = retirementRequestBody(target({ displayName: "  Binder A  " }));
    expect(body).toEqual({
      expectedDisplayName: "Binder A",
      expectedActiveSnapshotId: "snap-1",
      expectedRelocatedCopies: 0,
    });
    expect(Object.keys(body).sort()).toEqual([
      "expectedActiveSnapshotId",
      "expectedDisplayName",
      "expectedRelocatedCopies",
    ]);
    expect(
      retirementRequestBody(
        target({
          activeSnapshotId: null,
          deletion: { registeredDecks: [], registeredCopies: 0, relocatedCopies: 4 },
        }),
      ),
    ).toEqual({
      expectedDisplayName: "Binder A",
      expectedActiveSnapshotId: null,
      expectedRelocatedCopies: 4,
    });
  });

  it("accepts only a strict, matching delete acknowledgement", () => {
    expect(
      parseRetirementAcknowledgement(
        {
          state: "retired",
          collectionId,
          displayName: "Binder A",
          retiredAt,
        },
        target(),
      ),
    ).toEqual({ retiredAt });
    expect(
      parseRetirementAcknowledgement({ state: "retired", collectionId, displayName: "Binder A" }, target()),
    ).toHaveProperty("error");
    expect(
      parseRetirementAcknowledgement(
        { state: "retired", collectionId: otherId, displayName: "Binder A", retiredAt },
        target(),
      ),
    ).toHaveProperty("error");
    expect(
      parseRetirementAcknowledgement({ state: "retired", collectionId, displayName: "Binder B", retiredAt }, target()),
    ).toHaveProperty("error");
  });

  it("recognizes stale/uncertain refresh cases and never asks to refresh for a name collision", () => {
    expect(isRefreshRecommended({ code: "named-collection-stale-head" })).toBe(true);
    expect(isRefreshRecommended({ code: "named-collection-relocation-stale" })).toBe(true);
    expect(isRefreshRecommended({ code: "named-collection-name-collision" })).toBe(false);
    expect(isRefreshRecommended({ status: 503 })).toBe(true);
    expect(isRefreshRecommended({ status: 409 })).toBe(false);
  });
});
