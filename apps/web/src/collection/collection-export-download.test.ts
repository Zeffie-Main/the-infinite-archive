// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadAllCollectionsCsv, downloadBinderCsv } from "./collection-export-download.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("downloadBinderCsv", () => {
  it("refuses a non-CSV response instead of downloading its bytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<html>not a csv</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await expect(downloadBinderCsv("binder-1", "Alpha Binder")).rejects.toThrow(
      "The local service did not return a CSV file.",
    );
    expect(click).not.toHaveBeenCalled();
  });
});

describe("downloadAllCollectionsCsv", () => {
  it("refuses a non-CSV response without firing a download", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<html>not a csv</html>", {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-disposition": 'attachment; filename="mtg-collections.csv"',
            },
          }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await expect(downloadAllCollectionsCsv()).rejects.toThrow("The local service did not return a CSV file.");
    expect(click).not.toHaveBeenCalled();
  });
});
