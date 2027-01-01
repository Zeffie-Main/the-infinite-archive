import { describe, expect, it } from "vitest";
import { isExternalBrowserUrl } from "./external-links.js";

describe("isExternalBrowserUrl", () => {
  it("allows an absolute HTTPS URL", () => {
    expect(isExternalBrowserUrl("https://example.com/listing")).toBe(true);
  });

  it.each([
    "http://example.com/",
    "file:///C:/example",
    "javascript:alert(1)",
    "data:text/plain,hello",
    "/x",
    "",
    "not a URL",
  ])("denies %j", (target) => {
    expect(isExternalBrowserUrl(target)).toBe(false);
  });
});
