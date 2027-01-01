import { describe, expect, it } from "vitest";
import { isOrganizationDefault } from "./deck-card-list.js";

describe("organization defaults", () => {
  it("detects each modified control", () => {
    expect(isOrganizationDefault("name", "asc", "name", "", "none")).toBe(true);
    expect(isOrganizationDefault("type", "asc", "name", "", "none")).toBe(false);
    expect(isOrganizationDefault("name", "desc", "name", "", "none")).toBe(false);
    expect(isOrganizationDefault("name", "asc", "type", "", "none")).toBe(false);
    expect(isOrganizationDefault("name", "asc", "name", "x", "none")).toBe(false);
    expect(isOrganizationDefault("name", "asc", "name", "", "type")).toBe(false);
  });
});
