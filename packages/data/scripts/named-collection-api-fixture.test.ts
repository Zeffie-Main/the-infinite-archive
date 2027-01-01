import { describe, expect, it } from "vitest";
import { retryUnseal } from "./named-collection-api-fixture.js";

describe("retryUnseal", () => {
  it("passes when the first unseal fails and the retry succeeds", () => {
    let calls = 0;
    expect(() =>
      retryUnseal(() => {
        calls += 1;
        if (calls === 1) throw new Error("unseal failed");
      }),
    ).not.toThrow();
    expect(calls).toBe(2);
  });

  it("throws when both unseal attempts fail", () => {
    let calls = 0;
    expect(() =>
      retryUnseal(() => {
        calls += 1;
        throw new Error(`unseal failed ${calls}`);
      }),
    ).toThrow("unseal failed 2");
    expect(calls).toBe(2);
  });
});
