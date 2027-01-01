// @vitest-environment happy-dom
import { deckEntryIdSchema, type BuildabilityOptions, type DeckEntry, oracleIdSchema } from "@mtg-tool/shared";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CollectionPanel,
  CollectionPill,
  defaultCollectionSettings,
  type CollectionMatches,
  type CollectionMatchRow,
} from "./collection-mode.js";

const entry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("30000000-0000-4000-8000-000000000001"),
  board: "mainboard",
  quantity: 2,
  name: "Gerrard's Verdict",
  identity: { state: "known", oracleId: oracleIdSchema.parse("40000000-0000-4000-8000-000000000001") },
  printing: { state: "unlocked" },
};
const row = (matchedQuantity: number): CollectionMatchRow => ({
  entryId: entry.entryId,
  requiredQuantity: 2,
  matchedQuantity,
  otherPrinting: false,
  collections: [],
});

const buildabilityOptions: BuildabilityOptions = {
  collectionIds: [],
  boards: ["mainboard"],
  includeBasicLands: true,
  useSpecifiedVersions: false,
  lookInOtherDecks: false,
  allowProxies: false,
  languages: null,
};
const matches = (total: number, matched: number): CollectionMatches => ({
  options: buildabilityOptions,
  selections: [],
  rows: total ? [{ ...row(matched), requiredQuantity: total }] : [],
  assignments: [],
  total,
  matched,
});
const renderPanel = (overrides: Partial<Parameters<typeof CollectionPanel>[0]> = {}) =>
  new DOMParser().parseFromString(
    renderToString(
      <CollectionPanel
        pending={false}
        retry={() => {}}
        onRegister={() => {}}
        settings={defaultCollectionSettings}
        onSettings={() => {}}
        {...overrides}
      />,
    ),
    "text/html",
  );
const statusOf = (doc: Document) => doc.querySelector<HTMLElement>('[role="status"]');

describe("deck Collection mode status line", () => {
  it("keeps the status element laid out while checking, done and empty", () => {
    const checking = statusOf(renderPanel());
    expect(checking?.textContent).toBe("Checking your collection…");
    expect(checking?.classList.contains("deck-visually-hidden")).toBe(false);

    const done = statusOf(renderPanel({ data: matches(2, 1) }));
    expect(done?.textContent).toBe("1 of 2 copies available");
    expect(done?.classList.contains("deck-visually-hidden")).toBe(false);

    const empty = statusOf(renderPanel({ data: matches(0, 0) }));
    expect(empty?.textContent).toBe("This deck has no cards to compare.");
    expect(empty?.classList.contains("deck-visually-hidden")).toBe(false);
  });

  it("keeps the Retry action when the comparison fails", () => {
    const doc = renderPanel({ data: matches(2, 1), error: "Collection comparison failed." });
    expect(doc.querySelector('[role="status"]')).toBeNull();
    const alert = doc.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Collection comparison failed.");
    expect(alert?.querySelector("button")?.textContent).toBe("Retry");
  });
});

const headingOf = (doc: Document) => doc.querySelector("h2")?.textContent?.trim();
const expectSameCount = (doc: Document, heading: string, status: string) => {
  expect(headingOf(doc)).toBe(`In collection (${heading})`);
  expect(statusOf(doc)?.textContent).toBe(status);
};

describe("deck Collection mode heading", () => {
  it("matches the status count for a partly filled row", () => {
    expectSameCount(renderPanel({ data: matches(4, 1) }), "1/4", "1 of 4 copies available");
  });

  it("matches the status count when all copies are owned", () => {
    expectSameCount(renderPanel({ data: matches(4, 4) }), "4/4", "4 of 4 copies available");
  });

  it("matches the status count when no copies are owned", () => {
    expectSameCount(renderPanel({ data: matches(4, 0) }), "0/4", "0 of 4 copies available");
  });

  it("matches the status count when basic lands are excluded", () => {
    expectSameCount(renderPanel({ data: matches(11, 7) }), "7/11", "7 of 11 copies available");
    expectSameCount(renderPanel({ data: matches(7, 7) }), "7/7", "7 of 7 copies available");
  });

  it("matches the status count when proxies are allowed", () => {
    const data = { ...matches(4, 2), options: { ...buildabilityOptions, allowProxies: true } };
    expectSameCount(
      renderPanel({ data, settings: { ...defaultCollectionSettings, allowProxies: true } }),
      "2/4",
      "2 of 4 copies available",
    );
  });

  it("matches the status count for an exact-printing match", () => {
    const data = { ...matches(4, 4), options: { ...buildabilityOptions, useSpecifiedVersions: true } };
    expectSameCount(
      renderPanel({ data, settings: { ...defaultCollectionSettings, useSpecifiedVersions: true } }),
      "4/4",
      "4 of 4 copies available",
    );
  });
});

const markerOf = (html: string) => {
  const pill = new DOMParser().parseFromString(html, "text/html").querySelector(".deck-collection-pill");
  return pill?.querySelector<SVGElement>("span[aria-hidden] svg.ui-icon")?.getAttribute("data-icon") ?? "";
};
const pillOf = (html: string) =>
  new DOMParser().parseFromString(html, "text/html").querySelector(".deck-collection-pill");

describe("zero-match marker", () => {
  it("marks an unregistered zero-match row with the grey close icon and keeps its label", () => {
    const unregistered = renderToString(<CollectionPill entry={entry} row={row(0)} />);
    expect(markerOf(unregistered)).toBe("close");
    expect(unregistered).toContain('class="deck-collection-miss"');
    expect(pillOf(unregistered)?.getAttribute("aria-label")).toBe("Gerrard's Verdict: Not in collection, 0 of 2");
    expect(unregistered).not.toContain("not in my collection, deck is registered");
  });

  it("keeps the registered missing close icon and its label", () => {
    const registered = renderToString(<CollectionPill entry={entry} row={row(0)} registered />);
    expect(markerOf(registered)).toBe("close");
    expect(registered).toContain('class="deck-collection-miss"');
    expect(registered).toContain("not in my collection, deck is registered");
  });

  it("keeps owned and partial rows unchanged", () => {
    const full = renderToString(<CollectionPill entry={entry} row={row(2)} />);
    expect(markerOf(full)).toBe("check");
    expect(full).not.toContain("deck-collection-miss");

    const partial = renderToString(<CollectionPill entry={entry} row={row(1)} />);
    expect(markerOf(partial)).toBe("");
    expect(pillOf(partial)?.textContent).toContain("1/2");
    expect(partial).toContain("Partly in collection, 1 of 2");
    expect(partial).not.toContain("deck-collection-miss");
  });

  it("keeps the excluded blocked icon instead of a close icon", () => {
    const excluded = renderToString(<CollectionPill entry={entry} row={{ ...row(0), requiredQuantity: 0 }} />);
    expect(markerOf(excluded)).toBe("blocked");
    expect(excluded).not.toContain("deck-collection-miss");
  });

  it("shows no close icon while checking or after a comparison error", () => {
    expect(markerOf(renderToString(<CollectionPill entry={entry} />))).toBe("");
    const failed = renderToString(<CollectionPill entry={entry} row={row(0)} error="Collection comparison failed." />);
    expect(markerOf(failed)).toBe("");
    expect(failed).not.toContain("deck-collection-miss");
  });
});
