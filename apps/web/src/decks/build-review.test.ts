import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BuildReview, cardsLabel, type ReviewGroup } from "./build-review.js";
import { mixedImageAvailability } from "./mixed-image-availability.fixture.js";

describe("Build review", () => {
  it("renders source and missing cards with local artwork or a quiet placeholder", () => {
    const groups: ReviewGroup[] = [
      {
        key: "missing",
        title: "Missing",
        kind: "missing",
        lines: [{ key: "e2", name: "Plains", detail: "Not in your collection", quantity: 2 }],
      },
      {
        key: "binder",
        title: "Binder",
        kind: "source",
        lines: [
          { key: "e1", name: "Sol Ring", detail: "Regular", quantity: 1, art: { printingId: "p1", faceIndex: -1 } },
        ],
      },
    ];
    const html = renderToString(createElement(BuildReview, { groups }));
    expect(html).toContain("2 cards");
    expect(html).toContain("1 card");
    expect(html).toContain("Not in your collection");
    expect(html).not.toContain("deck-entry-row--commander");
    expect(html.match(/class="deck-entry-thumbnail build-review-thumb"/gu)).toHaveLength(2);
    expect(html.match(/<img /gu)).toHaveLength(1);
    // Art without a small-image flag requests the normal scan.
    expect(html).toContain("/normal");
  });

  it("requests small only for a face flagged with a small scan", () => {
    const groups: ReviewGroup[] = [
      {
        key: "binder",
        title: "Binder",
        kind: "source",
        lines: [
          {
            key: "normal-only",
            name: "Normal Only",
            detail: "Regular",
            quantity: 1,
            art: { printingId: mixedImageAvailability.printingId, faceIndex: 0 },
          },
          {
            key: "small",
            name: "Small",
            detail: "Regular",
            quantity: 1,
            art: { printingId: mixedImageAvailability.printingId, faceIndex: 1, smallImage: true },
          },
        ],
      },
    ];
    const html = renderToString(createElement(BuildReview, { groups }));
    const sources = [...html.matchAll(/src="([^"]+)"/gu)].map((match) => match[1]!);
    expect(sources).toEqual([
      `/api/images/${mixedImageAvailability.printingId}/0/normal`,
      `/api/images/${mixedImageAvailability.printingId}/1/small`,
    ]);
  });

  it("offers Copy missing cards only in the missing group", () => {
    const groups: ReviewGroup[] = [
      {
        key: "binder",
        title: "Binder",
        kind: "source",
        lines: [{ key: "e1", name: "Sol Ring", detail: "Regular", quantity: 1 }],
      },
      {
        key: "missing",
        title: "Missing",
        kind: "missing",
        note: "These cards are not confirmed in your collection.",
        lines: [{ key: "e2", name: "Fire // Ice", detail: "Not in your collection", quantity: 2 }],
      },
    ];
    const html = renderToString(createElement(BuildReview, { groups }));
    const missing = html.slice(html.indexOf("build-review-group--missing"));
    expect(missing).toContain("</summary>");
    expect(missing.indexOf("Copy missing cards")).toBeGreaterThan(missing.indexOf("</summary>"));
    const source = html.slice(0, html.indexOf("build-review-group--missing"));
    expect(source).toContain("build-review-group--source");
    expect(source).not.toContain("Copy missing cards");
  });

  it("pluralises card counts", () => {
    expect(cardsLabel(1)).toBe("1 card");
    expect(cardsLabel(0)).toBe("0 cards");
    expect(cardsLabel(12)).toBe("12 cards");
  });
});
