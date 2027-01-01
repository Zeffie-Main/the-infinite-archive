import { describe, expect, it } from "vitest";
import { binderMenuNote } from "./binder-box-menu.js";
import { binderDeleteReadiness } from "./binder-lifecycle.js";

const base = {
  collectionId: "22222222-2222-4222-8222-222222222222",
  canDelete: true,
  reason: null,
  displayName: "Binder A",
  activeSnapshotId: "snap-1",
  deletion: {
    registeredDecks: [] as { deckId: string; title: string; copies: number }[],
    registeredCopies: 0,
    relocatedCopies: 0,
  },
};

describe("binder menu deletion notes", () => {
  it("keeps the checking and unknown states explicit", () => {
    expect(binderMenuNote("checking")).toBe("Checking…");
    expect(binderMenuNote("unknown")).toContain("Could not check");
  });
});

describe("binder menu delete readiness", () => {
  it("keeps Delete disabled without a write token even when the binder is deletable", () => {
    const readiness = binderDeleteReadiness({ ...base, canDelete: true, reason: null }, "", false);
    expect(readiness.ready).toBe(false);
    expect(readiness.note).toContain("write permission");
  });

  it("keeps Delete disabled while another retirement is pending", () => {
    expect(binderDeleteReadiness({ ...base, canDelete: true, reason: null }, "token", true).ready).toBe(false);
  });

  it("enables Delete only for a deletable binder with a token and no pending write", () => {
    expect(binderDeleteReadiness({ ...base, canDelete: true, reason: null }, "token", false)).toEqual({
      ready: true,
      note: "",
    });
  });
});
