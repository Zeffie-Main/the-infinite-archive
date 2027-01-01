import { describe, expect, it } from "vitest";
import { runNativeDriverSmoke } from "./native-smoke.js";

describe("SQLite native adapter", () => {
  it("executes a Drizzle round trip with foreign keys enabled", () => {
    expect(() => runNativeDriverSmoke()).not.toThrow();
  });
});
