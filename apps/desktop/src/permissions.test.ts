import { describe, expect, it } from "vitest";
import { allowPermission, CLIPBOARD_PERMISSIONS } from "./permissions.js";

const appOrigin = "http://127.0.0.1:45678";

describe("allowPermission", () => {
  it.each(["clipboard-read", "clipboard-sanitized-write"])("allows %s only for the app origin", (permission) => {
    expect(allowPermission(permission, appOrigin, appOrigin)).toBe(true);
    expect(allowPermission(permission, `${appOrigin}/decks`, appOrigin)).toBe(true);
    expect(allowPermission(permission, "https://example.com", appOrigin)).toBe(false);
    expect(allowPermission(permission, "http://127.0.0.1:45679", appOrigin)).toBe(false);
    expect(allowPermission(permission, appOrigin, undefined)).toBe(false);
    expect(allowPermission(permission, "bad URL", appOrigin)).toBe(false);
    expect(allowPermission(permission, undefined, appOrigin)).toBe(false);
  });

  it("limits the allowlist to the two clipboard permissions", () => {
    expect(CLIPBOARD_PERMISSIONS).toEqual(["clipboard-read", "clipboard-sanitized-write"]);
  });

  it.each(["media", "geolocation", "notifications", "openExternal", "deprecated-sync-clipboard-read"])(
    "denies %s even for the app origin",
    (permission) => {
      expect(allowPermission(permission, appOrigin, appOrigin)).toBe(false);
    },
  );
});
