import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isAllowedNavigation } from "./navigation.js";

const staticRoot = resolve("shell-static");
const appOrigin = "http://127.0.0.1:45678";

describe("isAllowedNavigation", () => {
  it("allows the app origin and local shell pages only", () => {
    expect(isAllowedNavigation(`${appOrigin}/decks`, { appOrigin, staticRoot })).toBe(true);
    expect(isAllowedNavigation(pathToFileURL(join(staticRoot, "starting.html")).href, { appOrigin, staticRoot })).toBe(
      true,
    );
  });

  it("refuses another port, a foreign site and a lookalike directory", () => {
    expect(isAllowedNavigation("http://127.0.0.1:45679/", { appOrigin, staticRoot })).toBe(false);
    expect(isAllowedNavigation("https://example.com/", { appOrigin, staticRoot })).toBe(false);
    expect(
      isAllowedNavigation(pathToFileURL(join(`${staticRoot}-copy`, "starting.html")).href, {
        appOrigin,
        staticRoot,
      }),
    ).toBe(false);
  });

  it("refuses non-page schemes and malformed targets", () => {
    expect(isAllowedNavigation("javascript:alert(1)", { appOrigin, staticRoot })).toBe(false);
    expect(isAllowedNavigation("data:text/html,hello", { appOrigin, staticRoot })).toBe(false);
    expect(isAllowedNavigation("not a url", { appOrigin, staticRoot })).toBe(false);
  });
});
