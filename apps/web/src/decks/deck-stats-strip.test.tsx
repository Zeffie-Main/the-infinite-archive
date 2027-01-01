// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeckEntry } from "@mtg-tool/shared";
import { DeckStatsPinned, DeckStatsPopover, StatsBars, useStatsPin } from "./deck-stats-strip.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entries = [{ entryId: "a", quantity: 1, board: "mainboard" }] as DeckEntry[];
const facts = new Map([
  [
    "a",
    {
      entryId: "a",
      type: { state: "known", value: "Instant" },
      manaValue: { state: "known", value: 2 },
      colors: { state: "known", value: ["U"] },
    },
  ],
]) as never;

function Harness() {
  const [pinned, setPinned] = useState(false);
  return (
    <>
      <DeckStatsPopover entries={entries} facts={facts} pinned={pinned} onPinnedChange={setPinned} />
      {pinned && <DeckStatsPinned entries={entries} facts={facts} />}
    </>
  );
}

describe("StatsBars", () => {
  const barWidths = (html: string) =>
    [...html.matchAll(/class="deck-stats-bar-fill" style="width:([^"]+)"/g)].map((match) => match[1]);

  it("scales each row to this chart's largest value and names every value in its label", () => {
    const html = renderToString(
      <StatsBars
        label="Coverage"
        rows={[
          { key: "g", name: "Green", value: 8, note: "sources · 2 of 2 on time", className: "deck-stats-color--G" },
          { key: "u", name: "Blue", value: 2, note: "sources" },
        ]}
      />,
    ).replaceAll("<!-- -->", "");
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Coverage: Green 8 sources · 2 of 2 on time; Blue 2 sources"');
    expect(html).toContain("Green 8 sources · 2 of 2 on time");
    expect(html).toContain("Blue 2 sources");
    expect(barWidths(html)).toEqual(["100%", "25%"]);
  });

  it("renders nothing for an empty chart", () => {
    expect(renderToString(<StatsBars label="Coverage" rows={[]} />)).toBe("");
  });

  it("keeps an all-zero chart at zero width", () => {
    const html = renderToString(<StatsBars label="Coverage" rows={[{ key: "a", name: "A", value: 0 }]} />).replaceAll(
      "<!-- -->",
      "",
    );
    expect(barWidths(html)).toEqual(["0%"]);
  });
});

describe("deck stats button", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const button = () => container.querySelector<HTMLButtonElement>(".deck-stats-trigger") as HTMLButtonElement;
  const popover = () => container.querySelector(".deck-stats-popover");
  const pinnedPanel = () => container.querySelector(".deck-stats-pinned");
  const click = () => act(async () => button().click());
  const hover = () => act(async () => void button().dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));

  it("opens the popover on hover when not pinned", async () => {
    await hover();
    expect(popover()).not.toBeNull();
    expect(pinnedPanel()).toBeNull();
  });

  it("pins inline on click, shows no popover on hover, and unpins on a second click", async () => {
    await click();
    expect(pinnedPanel()).not.toBeNull();
    expect(popover()).toBeNull();
    expect(button().getAttribute("aria-expanded")).toBe("true");
    await hover();
    expect(popover()).toBeNull();
    await click();
    expect(pinnedPanel()).toBeNull();
  });

  it("unpins on Escape", async () => {
    await click();
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(pinnedPanel()).toBeNull();
  });

  it("opens on keyboard focus and, once pinned, points aria-controls at the inline panel", async () => {
    expect(button().getAttribute("aria-controls")).toBeNull();
    await act(async () => button().focus());
    expect(popover()).not.toBeNull();
    await click();
    expect(button().getAttribute("aria-controls")).toBe(pinnedPanel()?.id);
  });

  it("leaves Escape to another field but unpins from the button or an idle page", async () => {
    await click();
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(pinnedPanel()).not.toBeNull();
    field.remove();
    await act(async () => button().focus());
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(pinnedPanel()).toBeNull();
  });

  const renderedStats = (statsEntries: DeckEntry[]) =>
    renderToString(<DeckStatsPinned entries={statsEntries} facts={facts} />).replaceAll("<!-- -->", "");
  const legendRows = (html: string) =>
    [...html.matchAll(/class="deck-stats-legend-name">([^<]+)<\/span><span class="deck-stats-value">(\d+)</g)].map(
      (match) => `${match[1]}: ${match[2]}`,
    );
  const hiddenRows = (html: string) => [...html.matchAll(/<li>([^<>]+: \d+)<\/li>/g)].map((match) => match[1]);

  it("shows the average mana cost in the same stats block, including the pinned view", () => {
    const html = renderedStats(entries);
    expect(html).toContain("Average mana cost (nonland cards) 2.00");
    expect(html).not.toContain("known cards only");
  });

  it("omits the average when some cards have unknown values", () => {
    const html = renderedStats([...entries, { entryId: "b", quantity: 2, board: "mainboard" } as DeckEntry]);
    expect(html).not.toContain("Average mana cost");
  });

  it("omits the average when no card value is known", () => {
    const html = renderedStats([{ entryId: "b", quantity: 2, board: "mainboard" } as DeckEntry]);
    expect(html).not.toContain("Average mana cost");
    expect(html).not.toContain("known cards only");
  });

  const fixtureEntries = [
    { entryId: "w", quantity: 2, board: "mainboard" },
    { entryId: "u", quantity: 1, board: "mainboard" },
    { entryId: "land", quantity: 3, board: "mainboard" },
    { entryId: "multi", quantity: 1, board: "mainboard" },
    { entryId: "planeswalker", quantity: 1, board: "mainboard" },
    { entryId: "battle", quantity: 1, board: "mainboard" },
    { entryId: "sorcery", quantity: 1, board: "mainboard" },
    { entryId: "artifact", quantity: 1, board: "mainboard" },
    { entryId: "enchantment", quantity: 1, board: "mainboard" },
  ] as DeckEntry[];
  const fixtureFacts = new Map([
    [
      "w",
      {
        entryId: "w",
        type: { state: "known", value: "Creature — Elf" },
        manaValue: { state: "known", value: 1 },
        colors: { state: "known", value: ["W"] },
      },
    ],
    [
      "u",
      {
        entryId: "u",
        type: { state: "known", value: "Instant" },
        manaValue: { state: "known", value: 3 },
        colors: { state: "known", value: ["U"] },
      },
    ],
    [
      "land",
      {
        entryId: "land",
        type: { state: "known", value: "Basic Land — Forest" },
        manaValue: { state: "known", value: 0 },
        colors: { state: "known", value: [] },
      },
    ],
    [
      "multi",
      {
        entryId: "multi",
        type: { state: "known", value: "Artifact Creature — Golem" },
        manaValue: { state: "known", value: 9 },
        colors: { state: "known", value: ["G", "R"] },
      },
    ],
    [
      "planeswalker",
      {
        entryId: "planeswalker",
        type: { state: "known", value: "Planeswalker — Test" },
        manaValue: { state: "known", value: 4 },
        colors: { state: "known", value: [] },
      },
    ],
    [
      "battle",
      {
        entryId: "battle",
        type: { state: "known", value: "Battle — Siege" },
        manaValue: { state: "known", value: 5 },
        colors: { state: "known", value: ["R"] },
      },
    ],
    [
      "sorcery",
      {
        entryId: "sorcery",
        type: { state: "known", value: "Sorcery" },
        manaValue: { state: "known", value: 2 },
        colors: { state: "known", value: ["G"] },
      },
    ],
    [
      "artifact",
      {
        entryId: "artifact",
        type: { state: "known", value: "Artifact" },
        manaValue: { state: "known", value: 6 },
        colors: { state: "known", value: [] },
      },
    ],
    [
      "enchantment",
      {
        entryId: "enchantment",
        type: { state: "known", value: "Enchantment" },
        manaValue: { state: "known", value: 2 },
        colors: { state: "known", value: ["W", "B"] },
      },
    ],
  ]) as never;
  const curveCounts = (html: string) =>
    [...html.matchAll(/deck-stats-curve-count">([^<]+)</g)].map((match) => match[1]);

  it("lists every colour and type when all categories are non-zero", () => {
    const html = renderToString(<DeckStatsPinned entries={fixtureEntries} facts={fixtureFacts} />).replaceAll(
      "<!-- -->",
      "",
    );
    expect(curveCounts(html)).toEqual(["0", "2", "2", "1", "1", "1", "1", "1"]);
    expect(html).toContain("Average mana cost (nonland cards) 3.67");
    for (const title of [
      "3 white cards",
      "1 blue cards",
      "1 black cards",
      "2 red cards",
      "2 green cards",
      "5 colorless cards",
      "3 Creature cards",
      "1 Planeswalker cards",
      "1 Battle cards",
      "1 Instant cards",
      "1 Sorcery cards",
      "1 Artifact cards",
      "1 Enchantment cards",
      "3 Land cards",
    ]) {
      expect(html).toContain(`title="${title}"`);
    }
    expect(html.match(/class="deck-stats-slice /g)).toHaveLength(14);
    expect(legendRows(html)).toEqual([
      "White: 3",
      "Blue: 1",
      "Black: 1",
      "Red: 2",
      "Green: 2",
      "Colorless: 5",
      "Creature: 3",
      "Planeswalker: 1",
      "Battle: 1",
      "Instant: 1",
      "Sorcery: 1",
      "Artifact: 1",
      "Enchantment: 1",
      "Land: 3",
    ]);
    expect(hiddenRows(html)).toEqual(legendRows(html));
    expect(html.match(/class="deck-stats-slice deck-stats-type--(\d+)"/g)).toHaveLength(8);
  });

  const monoEntries = [
    { entryId: "black", quantity: 2, board: "mainboard" },
    { entryId: "colorless", quantity: 1, board: "mainboard" },
  ] as DeckEntry[];
  const monoFacts = new Map([
    [
      "black",
      {
        entryId: "black",
        type: { state: "known", value: "Creature — Zombie" },
        manaValue: { state: "known", value: 2 },
        colors: { state: "known", value: ["B"] },
      },
    ],
    [
      "colorless",
      {
        entryId: "colorless",
        type: { state: "known", value: "Artifact" },
        manaValue: { state: "known", value: 3 },
        colors: { state: "known", value: [] },
      },
    ],
  ]) as never;
  const renderedMono = () =>
    renderToString(<DeckStatsPinned entries={monoEntries} facts={monoFacts} />).replaceAll("<!-- -->", "");

  it("lists only Black and Colorless for a mono-black plus colorless deck", () => {
    const html = renderedMono();
    expect(legendRows(html).filter((row) => /^(White|Blue|Black|Red|Green|Colorless):/.test(row))).toEqual([
      "Black: 2",
      "Colorless: 1",
    ]);
    expect(hiddenRows(html)).toEqual(legendRows(html));
    for (const swatch of ["--W", "--U", "--R", "--G"]) expect(html).not.toContain(`deck-stats-color--${swatch}`);
  });

  it("omits the Battle row, swatch and hidden text when the deck has none", () => {
    const html = renderedMono();
    expect(legendRows(html)).not.toContain("Battle: 0");
    expect(hiddenRows(html)).not.toContain("Battle: 0");
    expect(html).not.toContain("Battle");
    expect(html).not.toContain("deck-stats-type--2");
  });

  it("shows no stats for an empty deck", () => {
    expect(renderedStats([])).toBe("");
  });

  it("shows zeros in the curve and no average for a lands-only deck", () => {
    const lands = [{ entryId: "land", quantity: 4, board: "mainboard" }] as DeckEntry[];
    const landFacts = new Map([
      [
        "land",
        {
          entryId: "land",
          type: { state: "known", value: "Basic Land — Forest" },
          manaValue: { state: "known", value: 0 },
          colors: { state: "known", value: [] },
        },
      ],
    ]) as never;
    const html = renderToString(<DeckStatsPinned entries={lands} facts={landFacts} />).replaceAll("<!-- -->", "");
    expect(curveCounts(html)).toEqual(Array.from({ length: 8 }, () => "0"));
    expect(html).not.toContain("Average mana cost");
    expect(html).toContain("Land: 4");
  });

  it("renders empty donuts without an error when no facts are known", () => {
    const html = renderToString(
      <DeckStatsPinned entries={[{ entryId: "x", quantity: 2, board: "mainboard" } as DeckEntry]} facts={new Map()} />,
    ).replaceAll("<!-- -->", "");
    expect(html).not.toMatch(/class="deck-stats-slice /);
    expect(html).not.toMatch(/unknown|missing catalog facts/i);
    expect(curveCounts(html)).toEqual(Array.from({ length: 8 }, () => "0"));
  });

  it("reserves the pinned notes area while facts change or fail", () => {
    const render = (known: boolean, status: "current" | "updating" | "stale") =>
      renderToString(<DeckStatsPinned entries={entries} facts={known ? facts : new Map()} factsStatus={status} />);
    const current = render(true, "current");
    const updating = render(false, "updating");
    const stale = render(true, "stale");
    expect(updating).toContain('aria-busy="true"');
    expect(updating).toContain("Updating catalog facts…");
    expect(updating).not.toMatch(/missing catalog facts/i);
    expect(stale).toContain("Could not load card facts.");
    expect(stale).toContain('aria-busy="false"');
    expect(current).toContain("deck-stats-notes--reserved");
    // Facts still loading leave every category at zero, so no zero rows appear.
    expect(updating).not.toContain("deck-stats-legend-name");
    expect(updating).toContain("deck-stats-notes--reserved");
  });

  it("uses its larger #980 button size while the deck-actions dots keep theirs", () => {
    const app = readFileSync("src/styles.css", "utf8");
    const stats = readFileSync("src/decks/deck-stats.css", "utf8");
    const dots = /\.deck-actions-trigger \{[^}]*\}/.exec(app)?.[0] ?? "";
    expect(dots).toContain("min-width: var(--deck-icon-button-size)");
    expect(dots).toContain("min-height: var(--deck-icon-button-size)");
    const stat = /\.deck-stats-trigger \{[^}]*\}/.exec(stats)?.[0] ?? "";
    expect(stat).toContain("width: var(--deck-stats-button-size)");
    expect(stat).toContain("height: var(--deck-stats-button-size)");
    const statIcon = /\.deck-stats-trigger \.ui-icon--button \{[^}]*\}/.exec(stats)?.[0] ?? "";
    expect(statIcon).toContain("width: 26px");
    expect(statIcon).toContain("height: 26px");
    expect(app).toMatch(/\.decks-screen--detail \{\s*--deck-icon-button-size: 34px;\s*--deck-stats-button-size: 44px;/);
    expect(app).toMatch(
      /@media \(max-width: 760px\)[\s\S]*\.decks-screen--detail \{\s*--deck-icon-button-size: 44px;\s*--deck-stats-button-size: 48px;/,
    );
  });

  it("flows the stats slot into the search row and hides it while the title is visible", () => {
    const app = readFileSync("src/styles.css", "utf8");
    const slot = /\.deck-bar-stats-slot \{[^}]*\}/.exec(app)?.[0] ?? "";
    expect(slot).toContain("display: inline-flex");
    expect(slot).not.toContain("position: absolute");
    expect(app).toMatch(/\.deck-bar-stats-slot\[hidden\] \{\s*display: none;/);
    const summary = /\.deck-bar-summary \{[^}]*\}/.exec(app)?.[0] ?? "";
    expect(summary).not.toContain("padding-right");
    expect(app).not.toContain("padding-right: 3.25rem");
  });

  it("sizes card-list and build headings with text tokens and weight 700", () => {
    const app = readFileSync("src/styles.css", "utf8");
    const board = /\.deck-board h3 \{[^}]*\}/.exec(app)?.[0] ?? "";
    expect(board).toContain("font-size: var(--text-large)");
    expect(board).toContain("font-weight: 700");
    const group = /\.deck-group-label h4 \{[^}]*\}/.exec(app)?.[0] ?? "";
    expect(group).toContain("font-size: var(--text-body)");
    expect(group).toContain("font-weight: 700");
    expect(/\.deck-group-label-value \{[^}]*\}/.exec(app)?.[0] ?? "").toContain("font-weight: 700");
    expect(/\.deck-board h3 span \{[^}]*\}/.exec(app)?.[0] ?? "").toContain("font-weight: 500");
    const build = readFileSync("src/decks/build/build.css", "utf8");
    const stack = /\.deck-board \.build-type > :is\(h3, h4\)[\s\S]*?\}/.exec(build)?.[0] ?? "";
    expect(stack).toContain("font-size: var(--text-body)");
    expect(stack).toContain("font-weight: 700");
    expect(build).toMatch(/\.build-type--commander > h3 \{/);
    const buildBoard = /\.build-board\.deck-board > h3 \{[^}]*\}/.exec(build)?.[0] ?? "";
    expect(buildBoard).toContain("font-size: var(--text-large)");
    expect(buildBoard).toContain("font-weight: 700");
    expect(/\.build-type :is\(h3, h4\) span \{[^}]*\}/.exec(build)?.[0] ?? "").toContain("font-weight: 500");
  });

  it("starts unpinned when another deck opens", async () => {
    function Decks() {
      const [deckId, setDeckId] = useState("a");
      const [pinned, setPinned] = useStatsPin(deckId);
      return (
        <>
          <button type="button" className="switch" onClick={() => setDeckId("b")} />
          <DeckStatsPopover entries={entries} facts={facts} pinned={pinned} onPinnedChange={setPinned} />
        </>
      );
    }
    await act(async () => root.render(<Decks />));
    await click();
    expect(button().getAttribute("aria-expanded")).toBe("true");
    await act(async () => container.querySelector<HTMLButtonElement>(".switch")?.click());
    expect(button().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes a hover preview when the compact bar hides it", async () => {
    function Bar() {
      const [hidden, setHidden] = useState(false);
      const [pinned, setPinned] = useStatsPin("a");
      return (
        <>
          <button type="button" className="hide" onClick={() => setHidden(true)} />
          <DeckStatsPopover
            hidden={hidden}
            entries={entries}
            facts={facts}
            pinned={pinned}
            onPinnedChange={setPinned}
          />
        </>
      );
    }
    await act(async () => root.render(<Bar />));
    await hover();
    expect(popover()).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".hide")?.click());
    expect(popover()).toBeNull();
  });

  it("starts unpinned after the deck id changes away and back", async () => {
    function Decks() {
      const [deckId, setDeckId] = useState("a");
      const [pinned, setPinned] = useStatsPin(deckId);
      return (
        <>
          <button type="button" className="away" onClick={() => setDeckId("")} />
          <button type="button" className="back" onClick={() => setDeckId("a")} />
          <DeckStatsPopover entries={entries} facts={facts} pinned={pinned} onPinnedChange={setPinned} />
        </>
      );
    }
    await act(async () => root.render(<Decks />));
    await click();
    expect(button().getAttribute("aria-expanded")).toBe("true");
    await act(async () => container.querySelector<HTMLButtonElement>(".away")?.click());
    expect(button().getAttribute("aria-expanded")).toBe("false");
    await act(async () => container.querySelector<HTMLButtonElement>(".back")?.click());
    expect(button().getAttribute("aria-expanded")).toBe("false");
  });
});
