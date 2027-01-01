// @vitest-environment happy-dom
import { type DeckEntry, deckEntryIdSchema, oracleIdSchema, printingIdSchema } from "@mtg-tool/shared";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { CardStack } from "./card-stack.js";
import { DeckListHoverPreview } from "./deck-hover-preview.js";
import { entryIsFoil, FoilMarker } from "./foil.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  board: "mainboard",
  name: "Card",
  quantity: 1,
  identity: { state: "known", oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000001") },
  printing: { state: "unlocked" },
};
const printingId = printingIdSchema.parse("30000000-0000-4000-8000-000000000001");
const withFinish = (finish: "nonfoil" | "foil" | "etched" | "any"): DeckEntry => ({
  ...base,
  printing: {
    state: "printing",
    printingId,
    finish: finish === "any" ? { state: "any" } : { state: "exact", value: finish },
  },
});

function render(node: React.ReactNode): HTMLElement {
  const container = document.createElement("div");
  act(() => createRoot(container).render(node));
  return container;
}

test("only exact foil or etched entries count as foil", () => {
  expect(entryIsFoil(withFinish("foil"))).toBe(true);
  expect(entryIsFoil(withFinish("etched"))).toBe(true);
  expect(entryIsFoil(withFinish("nonfoil"))).toBe(false);
  expect(entryIsFoil(withFinish("any"))).toBe(false);
  expect(entryIsFoil(base)).toBe(false);
});

test("stacks show the sheen only on foil entries", () => {
  const stack = (entry: DeckEntry) =>
    render(
      <CardStack
        entries={[entry]}
        imageSource={() => "/x.png"}
        onOpenCard={() => {}}
        actionsForEntry={() => undefined}
      />,
    );
  expect(stack(withFinish("foil")).querySelector(".foil-sheen-overlay")).not.toBeNull();
  expect(stack(withFinish("etched")).querySelector(".etched-overlay")).not.toBeNull();
  expect(stack(withFinish("etched")).querySelector(".foil-sheen-overlay")).toBeNull();
  expect(stack(withFinish("nonfoil")).querySelector(".foil-sheen-overlay")).toBeNull();
  expect(stack(withFinish("any")).querySelector(".foil-sheen-overlay")).toBeNull();
});

test("preview shows the sheen for foil, none for any", () => {
  const variant = {
    printingId,
    printedName: "Card",
    setCode: "abc",
    collectorNumber: "1",
    images: [
      {
        faceIndex: 0,
        normalUri: { state: "known", value: "u" },
        smallUri: { state: "known", value: "u" },
      },
    ],
    comparisonPrice: { state: "none" },
    language: "en",
    finish: "foil",
    releasedAt: { state: "unknown" },
    textFaces: [],
  } as never;
  const preview = (entry: DeckEntry) =>
    render(<DeckListHoverPreview entry={entry} preview={{ entryId: entry.entryId, state: "ready", variant }} />);
  expect(preview(withFinish("etched")).querySelector(".etched-overlay")).not.toBeNull();
  expect(preview(withFinish("etched")).querySelector(".foil-sheen-overlay")).toBeNull();
  expect(preview(withFinish("any")).querySelector(".foil-sheen-overlay")).toBeNull();
});

test("preview marks a low-resolution picture, but not a sharp or unknown one (#2007)", () => {
  const known = { state: "known", value: "u" };
  const preview = (status?: string) =>
    render(
      <DeckListHoverPreview
        entry={base}
        preview={{
          entryId: base.entryId,
          state: "ready",
          variant: {
            printingId,
            printedName: "Card",
            setCode: "abc",
            collectorNumber: "1",
            images: [{ faceIndex: 0, status, normalUri: known, smallUri: known }],
            comparisonPrice: { state: "none" },
            language: "en",
            finish: "foil",
            releasedAt: { state: "unknown" },
            textFaces: [],
          } as never,
        }}
      />,
    ).querySelector(".low-res-mark");
  expect(preview("lowres")).not.toBeNull();
  expect(preview("highres_scan")).toBeNull();
  expect(preview()).toBeNull();
});

test("list and table marker has no sheen and nonfoil has none", () => {
  const foil = render(<FoilMarker entry={withFinish("foil")} />);
  expect(foil.querySelector(".deck-foil-marker")).not.toBeNull();
  expect(foil.querySelector(".foil-sheen-overlay")).toBeNull();
  expect(render(<FoilMarker entry={withFinish("nonfoil")} />).querySelector(".deck-foil-marker")).toBeNull();
});

// happy-dom has no layout or stacking, so these pin the CSS rules that keep the Stacks sheen on its own card (#1166).
test("stack sheen is isolated per card and keeps rounded corners at rest, hover and focus", () => {
  const css = readFileSync("src/decks/card-stack.css", "utf8");
  const declarations = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`${escaped}\\s*(?:,|\\{)`).exec(css);
    expect(match, selector).not.toBeNull();
    const open = css.indexOf("{", match!.index);
    return css.slice(open, css.indexOf("}", open));
  };
  expect(declarations(".card-stack-card")).toContain("isolation: isolate");
  const overlay = declarations(".card-stack .card-stack-card .foil-sheen-overlay");
  expect(overlay).toContain("inset: 0 auto auto 0");
  expect(overlay).toContain("inline-size: 100%");
  expect(overlay).toContain("aspect-ratio: 5 / 7");
  // The art, the sheen and the plates behind them share one corner, so no edge shows past the card (#1832).
  const app = readFileSync("src/styles.css", "utf8");
  expect(app).toMatch(/\.collection-overview-cover\) \{\s*border-radius: var\(--card-corner\);/);
  expect(app.slice(app.indexOf(".foil-sheen-overlay {")).split("}")[0]).toContain("border-radius: var(--card-corner);");
  expect(overlay).not.toContain("border-radius");
  // Binder tiles, Columns and card details: the plate must not peek out past the art (#1894).
  const rule = (source: string, selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`${escaped}\\s*(?:,|\\{)`).exec(source);
    expect(match, selector).not.toBeNull();
    const open = source.indexOf("{", match!.index);
    return source.slice(open, source.indexOf("}", open));
  };
  const browse = readFileSync("src/shared/browse-layout.css", "utf8");
  expect(rule(browse, ".browse-page .browse-tile-image")).toContain("border-radius: var(--card-corner);");
  for (const selector of [
    ".deck-content--columns .deck-board li.deck-entry-row--commander",
    ".deck-content--columns .deck-entry-row--commander .deck-entry-thumbnail",
  ]) {
    expect(rule(app, selector)).toContain("border-radius: var(--card-corner);");
  }
  const cardView = readFileSync("src/cards/card-view.css", "utf8");
  expect(rule(cardView, ".card-view-art img")).toContain("border-radius: inherit;");
  expect(rule(cardView, ".card-view-art :is(.foil-sheen-overlay, .etched-overlay)")).toContain(
    "inset: 0;\n  border-radius: inherit;",
  );
});

test("reduced motion stops the shared sheen animation", () => {
  const css = readFileSync("src/styles.css", "utf8");
  expect(css).toMatch(/prefers-reduced-motion: reduce\)[\s\S]*\.foil-sheen-overlay \{\s*animation: none/);
  // Static means one band parked on the card, not several stray layers.
  expect(css).toMatch(/\.foil-sheen-overlay \{\s*animation: none;\s*opacity: 0\.56;\s*background-position: 50% 0;/);
});

test("the shared sheen is exactly one rainbow band moving left to right", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const start = css.indexOf(".foil-sheen-overlay {");
  expect(start).toBeGreaterThanOrEqual(0);
  const rule = css.slice(start, css.indexOf("\n}", start));
  // One band and one animation: no second wash and no repeating stripe layer.
  expect(rule.match(/linear-gradient\(/g)).toHaveLength(1);
  expect(rule).not.toContain("repeating-linear-gradient");
  expect(rule.match(/background-position:/g)).toHaveLength(1);
  expect(rule).toContain("animation: foil-sheen 12s linear infinite;");
  expect(rule).not.toMatch(/rgba\(255, 255, 255|rgba\(212, 212, 212/);
  // The band is transparent at both gradient ends. The start must reach 16% so the tilted
  // 260%-wide tile seam cannot cut the rainbow with a hard vertical line.
  expect(rule.match(/transparent \d+%/g)).toEqual(["transparent 16%", "transparent 80%"]);
  const firstColor = Number(rule.match(/rgba\(255, 57, 170, 0\.58\) (\d+)%/)![1]);
  expect(firstColor - 16).toBeGreaterThanOrEqual(10);

  const keyframeStart = css.indexOf("@keyframes foil-sheen {");
  const keyframes = css.slice(keyframeStart, css.indexOf("\n}", keyframeStart));
  // One way, one tile per end: no midpoint (no reverse), no extra layer positions.
  expect(keyframes).not.toMatch(/\b50% \{/);
  expect(keyframes.match(/background-position:/g)).toHaveLength(2);
  expect(keyframes).toContain("125% 0");
  expect(keyframes).toContain("-37.5% 0");
});

test("etched cards get their own drifting glint and the foil preference dims or hides both", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const start = css.indexOf(".etched-overlay {");
  expect(start).toBeGreaterThanOrEqual(0);
  const etched = css.slice(start, css.indexOf("\n}", start));
  expect(etched).toContain("position: absolute;");
  expect(etched).toContain("z-index: 2;");
  expect(etched).toContain("display: block;");
  expect(etched).toContain("pointer-events: none;");
  expect(etched).toContain("border-radius: var(--card-corner);");
  expect(etched).toContain("mix-blend-mode: screen;");
  // The scans already carry the etched grain: a drifting band only, no drawn lines.
  expect(etched).toContain("animation: foil-sheen 12s linear infinite;");
  expect(etched).not.toContain("repeating-linear-gradient");
  expect(css).toMatch(/:root:not\(\[data-motion="always"\]\) \.etched-overlay \{\s*animation: none;/);
  expect(css).toMatch(
    /:root\[data-foil="dim"\] \.foil-sheen-overlay \{\s*opacity: 0\.28;\s*\}\s*:root\[data-foil="dim"\] \.etched-overlay \{\s*opacity: 0\.22;/,
  );
  expect(css).toMatch(
    /:root\[data-foil="off"\] \.foil-sheen-overlay,\s*:root\[data-foil="off"\] \.etched-overlay \{\s*display: none;/,
  );
  // Dim must come after the reduced-motion rule, whose selector ties on specificity.
  expect(css.lastIndexOf(':root[data-foil="dim"] .foil-sheen-overlay')).toBeGreaterThan(
    css.indexOf("@media (prefers-reduced-motion: reduce)"),
  );
});
