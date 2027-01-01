// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { readDeckCardView } from "./deck-card-view.js";

const key = "mtg-tool.deck-card-view.v1";

describe("saved deck card view", () => {
  beforeEach(() => localStorage.clear());

  it("opens on List for a fresh profile and for a retired or unknown stored value", () => {
    expect(readDeckCardView()).toBe("list");
    for (const value of ["table", "nonsense", "", "compact", "compact-grid"]) {
      localStorage.setItem(key, value);
      expect(readDeckCardView()).toBe("list");
    }
  });

  it("keeps the supported List, Columns and Stacks choices", () => {
    for (const view of ["list", "columns", "stacks"] as const) {
      localStorage.setItem(key, view);
      expect(readDeckCardView()).toBe(view);
    }
  });
});
