import { describe, expect, it } from "vitest";
import { isAppSender } from "./folder-picker.js";

const appOrigin = "http://127.0.0.1:45678";

describe("isAppSender", () => {
  it("accepts a page on the app origin", () => {
    expect(isAppSender(`${appOrigin}/maintenance`, appOrigin)).toBe(true);
  });

  it("refuses another origin, the shell pages and malformed frames", () => {
    expect(isAppSender("http://127.0.0.1:45679/maintenance", appOrigin)).toBe(false);
    expect(isAppSender("http://localhost:45678/maintenance", appOrigin)).toBe(false);
    expect(isAppSender("https://example.com/", appOrigin)).toBe(false);
    expect(isAppSender("file:///C:/shell/starting.html", appOrigin)).toBe(false);
    expect(isAppSender("not a url", appOrigin)).toBe(false);
  });

  it("refuses a frame before the app origin exists", () => {
    expect(isAppSender(`${appOrigin}/`, undefined)).toBe(false);
    expect(isAppSender(undefined, appOrigin)).toBe(false);
  });
});
