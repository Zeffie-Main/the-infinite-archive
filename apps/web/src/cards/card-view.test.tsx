// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRecentCards } from "../home/recent-cards.js";
import { CardView, type CardViewLot, type CardViewRow, type ShownPrinting } from "./card-view.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};

const oracle = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const id = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const picture = (faceIndex: number) => ({
  faceIndex,
  status: "highres_scan",
  normalUri: { state: "known", value: "https://fixture.invalid/normal.jpg" },
  smallUri: { state: "known", value: "https://fixture.invalid/small.jpg" },
  provider: "fixture",
  sourceSnapshotId: "fixture",
});
const option = (number: number, extra: Record<string, unknown> = {}) => ({
  printingId: id(number),
  canonicalName: "Fixture",
  setCode: "tst",
  setName: "Test set",
  collectorNumber: String(number),
  language: "en",
  finish: "nonfoil",
  eligible: true,
  comparisonPrice: { state: "known", amount: `${number}.25`, observationId: 1 },
  images: [picture(0)],
  ...extra,
});
const cardFace = (faceIndex: number, extra: Record<string, unknown> = {}) => ({
  faceIndex,
  name: faceIndex ? "Back face" : "Fixture",
  manaCost: faceIndex ? null : "{1}{U}",
  typeLine: faceIndex ? "Creature — Insect" : "Artifact",
  oracleText: faceIndex ? "Flying" : "{T}: Draw a card.",
  power: null,
  toughness: null,
  loyalty: null,
  defense: null,
  ...extra,
});
const picker = (variants: unknown[], extra: Record<string, unknown> = {}) => ({
  state: "resolved",
  faces: [cardFace(0)],
  variants,
  ...extra,
});

type Request = { path: string; reply: (body: unknown, status?: number) => Promise<void> };
let requests: Request[];
let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));
beforeEach(() => {
  requests = [];
  // The test sends every reply, even to an aborted request: a late old reply is one of the cases.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (path: string) =>
        new Promise<Response>((resolve) => {
          requests.push({
            path,
            reply: async (body, status = 200) => {
              resolve(Response.json(body, { status }));
              await flush();
            },
          });
        }),
    ),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const last = (...parts: string[]) => {
  const request = requests.filter((item) => parts.every((part) => item.path.includes(part))).at(-1);
  if (!request) throw new Error(`no request for ${parts.join(" ")}`);
  return request;
};
const text = () => container.textContent ?? "";
const title = () => container.querySelector("h2")?.textContent;
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  );
const click = async (name: string) => {
  const target = button(name);
  if (!target) throw new Error(`no button ${name}`);
  await act(async () => target.click());
};

const calls = { show: vi.fn(), previous: vi.fn(), next: vi.fn(), close: vi.fn() };
async function render(card: { oracleId?: string; printingId?: string; lot?: CardViewLot; row?: CardViewRow }) {
  const { lot, row, ...rest } = card;
  for (const call of Object.values(calls)) call.mockClear();
  await act(async () =>
    root.render(
      <CardView
        {...rest}
        lot={lot}
        row={row}
        actions={(shown: ShownPrinting) => (
          <output title={shown.refusal}>{`${shown.cardName}|${shown.printingId}|${shown.finish}`}</output>
        )}
        onShowPrinting={calls.show}
        onPrevious={calls.previous}
        onNext={calls.next}
        onClose={calls.close}
      />,
    ),
  );
}
const shownPrinting = () => container.querySelector("output")?.textContent;
const sortSelect = () => container.querySelector<HTMLSelectElement>('select[aria-label="Sort printings"]')!;
const sizeSelect = () => container.querySelector<HTMLSelectElement>('select[aria-label="Printing size"]')!;
const chooseSize = (value: string) => chooseOption(sizeSelect(), value);
const chooseSort = (value: string) => chooseOption(sortSelect(), value);
const chooseOption = async (target: HTMLSelectElement, value: string) => {
  await act(async () => {
    target.value = value;
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const setSearch = async (value: string) => {
  const target = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const tileOrder = () =>
  [...container.querySelectorAll(".card-view-tile button")].map(
    (item) => (item.getAttribute("aria-label") ?? "").match(/^Set (\d+)/)?.[1],
  );
const selectedTile = () =>
  container.querySelector('.card-view-tile button[aria-pressed="true"]')?.getAttribute("aria-label");

describe("stepping", () => {
  it("never shows the late answer of a card already left", async () => {
    await render({ oracleId: oracle(1) });
    const old = last("printing-picker", oracle(1));
    await render({ oracleId: oracle(2) });
    await old.reply(picker([option(1)], { faces: [cardFace(0, { name: "Old card" })] }));
    expect(title()).toBe("Loading card…");
    await last("printing-picker", oracle(2)).reply(picker([option(2)], { faces: [cardFace(0, { name: "New card" })] }));
    expect(title()).toContain("New card");
    await render({ oracleId: oracle(3) });
    expect(title()).toBe("Loading card…");
  });

  it("steps with the arrow keys, but not while typing", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(picker(Array.from({ length: 13 }, (_, index) => option(index + 1))));
    const press = (target: Element, key: string) =>
      act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    await press(button("Close card")!, "ArrowRight");
    await press(button("Close card")!, "ArrowLeft");
    expect(calls.next).toHaveBeenCalledTimes(1);
    expect(calls.previous).toHaveBeenCalledTimes(1);
    await press(container.querySelector('input[type="search"]')!, "ArrowRight");
    expect(calls.next).toHaveBeenCalledTimes(1);
  });
});

it("turns the card: name, cost, type and text follow the face shown", async () => {
  await render({ oracleId: oracle(1) });
  await last("printing-picker").reply(
    picker([option(1, { images: [picture(0), picture(1)] })], {
      faces: [cardFace(0), cardFace(1, { power: "3", toughness: "2" })],
    }),
  );
  expect(title()).toContain("Fixture");
  expect(container.querySelector("h2 .mana-cost, h2 [aria-label]")).not.toBeNull();
  expect(text()).toContain("Artifact");
  await act(async () => container.querySelector<HTMLButtonElement>(".card-view-art button")!.click());
  expect(title()).toBe("Back face");
  expect(text()).toContain("Creature — Insect3/2");
  expect(text()).toContain("Flying");
  expect(text()).not.toContain("Draw a card.");
});

it("reads both halves together when one picture carries them", async () => {
  await render({ oracleId: oracle(1) });
  await last("printing-picker").reply(picker([option(1)], { faces: [cardFace(0), cardFace(1)] }));
  expect(container.querySelector(".card-view-art button")).toBeNull();
  expect(text()).toContain("Draw a card.");
  expect(text()).toContain("Flying");
});

describe("printings", () => {
  it("shows the chosen printing and finish, and hands both to the actions", async () => {
    await render({ oracleId: oracle(1), printingId: id(1) });
    await last("printing-picker").reply(
      picker([
        option(1),
        option(2),
        option(2, { finish: "foil", comparisonPrice: { state: "known", amount: "9.50", observationId: 2 } }),
      ]),
    );
    expect(shownPrinting()).toBe(`Fixture|${id(1)}|nonfoil`);
    await click("Test set #2");
    expect(calls.show).toHaveBeenCalledWith(oracle(1), id(2));
    await render({ oracleId: oracle(1), printingId: id(2) });
    expect(container.querySelector(".card-view-printing strong")!.textContent).toBe("$2.25");
    await click("Foil");
    expect(shownPrinting()).toBe(`Fixture|${id(2)}|foil`);
    expect(container.querySelector(".card-view-printing strong")!.textContent).toBe("$9.50");
  });

  it("sorts by displayed price or release date, keeps unknowns last, and restores the default order", async () => {
    await render({ oracleId: oracle(1), printingId: id(1) });
    const priced = (number: number, amount: string, released: string) =>
      option(number, {
        setName: `Set ${number}`,
        comparisonPrice: { state: "known", amount, observationId: number },
        releasedAt: { state: "known", value: released },
      });
    await last("printing-picker").reply(
      picker([
        priced(1, "9.00", "2024-01-01"),
        priced(3, "1.00", "2018-01-01"),
        priced(2, "10.00", "2020-01-01"),
        option(4, {
          setName: "Set 4",
          comparisonPrice: { state: "unknown", reason: "unresolved", observationId: 4 },
          releasedAt: { state: "unknown", reason: "not-in-source" },
        }),
        option(5, { setName: "Set 5", comparisonPrice: { state: "missing" } }),
      ]),
    );
    expect(sortSelect().value).toBe("default");
    expect(tileOrder()).toEqual(["1", "3", "2", "4", "5"]);
    expect(selectedTile()).toBe("Set 1 #1");
    await chooseSort("price-asc");
    expect(tileOrder()).toEqual(["3", "1", "2", "4", "5"]);
    expect(selectedTile()).toBe("Set 1 #1");
    await chooseSort("price-desc");
    expect(tileOrder()).toEqual(["2", "1", "3", "4", "5"]);
    await chooseSort("newest");
    expect(tileOrder()).toEqual(["1", "2", "3", "4", "5"]);
    await chooseSort("oldest");
    expect(tileOrder()).toEqual(["3", "2", "1", "4", "5"]);
    expect(shownPrinting()).toBe(`Fixture|${id(1)}|nonfoil`);
    await chooseSort("default");
    expect(tileOrder()).toEqual(["1", "3", "2", "4", "5"]);
    expect(selectedTile()).toBe("Set 1 #1");
  });

  it("sorts by the price each tile shows for the selected finish", async () => {
    await render({ oracleId: oracle(1), printingId: id(1) });
    await last("printing-picker").reply(
      picker([
        option(1, {
          setName: "Set 1",
          comparisonPrice: { state: "known", amount: "9.00", observationId: 1 },
        }),
        option(1, {
          setName: "Set 1",
          finish: "foil",
          comparisonPrice: { state: "known", amount: "1.00", observationId: 2 },
        }),
        option(2, {
          setName: "Set 2",
          comparisonPrice: { state: "known", amount: "5.00", observationId: 3 },
        }),
      ]),
    );
    expect(tileOrder()).toEqual(["1", "2"]);
    await chooseSort("price-desc");
    expect(tileOrder()).toEqual(["1", "2"]);
    await click("Foil");
    expect(container.querySelector(".card-view-printing strong")?.textContent).toBe("$1.00");
    expect(tileOrder()).toEqual(["2", "1"]);
    await click("Regular");
    expect(tileOrder()).toEqual(["1", "2"]);
  });

  it("closes and opens Printings, and the next card opens the same way", async () => {
    await render({ oracleId: oracle(1), printingId: id(1) });
    await last("printing-picker").reply(picker([option(1), option(2)]));
    const toggle = () => container.querySelector<HTMLButtonElement>(".card-view-printings-toggle")!;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await chooseSize("small");
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().textContent).toBe("Printings 2");
    expect(container.querySelector(".card-view-grid")).toBeNull();
    expect(sizeSelect()).toBeNull();

    await act(async () => root.unmount());
    root = createRoot(container);
    await render({ oracleId: oracle(2), printingId: id(3) });
    await last("printing-picker").reply(picker([option(3), option(4)]));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle().click());
    expect(container.querySelectorAll(".card-view-tile")).toHaveLength(2);
    expect(sizeSelect().value).toBe("small");
  });

  it("lists the printing the card was opened on first and leaves the tiles in place afterwards", async () => {
    await render({ oracleId: oracle(1), printingId: id(3) });
    await last("printing-picker").reply(picker([1, 2, 3].map((n) => option(n, { setName: `Set ${n}` }))));
    expect(tileOrder()).toEqual(["3", "1", "2"]);
    await render({ oracleId: oracle(1), printingId: id(2) });
    expect(selectedTile()).toBe("Set 2 #2");
    expect(tileOrder()).toEqual(["3", "1", "2"]);
  });

  it("uses compact tile size locally and leaves the global card size alone", async () => {
    document.documentElement.style.setProperty("--card-size", "240px");
    try {
      window.localStorage.setItem("mtg-tool.card-size.v1", "3");
      await render({ oracleId: oracle(1), printingId: id(1) });
      await last("printing-picker").reply(picker([option(1), option(2)]));
      const grid = () => container.querySelector(".card-view-grid")!;
      expect(sizeSelect().value).toBe("compact");
      expect(grid().classList.contains("card-view-grid--compact")).toBe(true);
      await chooseSize("regular");
      expect(grid().classList.contains("card-view-grid--compact")).toBe(false);
      expect(document.documentElement.style.getPropertyValue("--card-size")).toBe("240px");
      expect(window.localStorage.getItem("mtg-tool.card-size.v1")).toBe("3");
      await chooseSize("compact");
      expect(grid().classList.contains("card-view-grid--compact")).toBe(true);
      expect(document.documentElement.style.getPropertyValue("--card-size")).toBe("240px");
      expect(window.localStorage.getItem("mtg-tool.card-size.v1")).toBe("3");
    } finally {
      document.documentElement.style.removeProperty("--card-size");
    }
  });

  it("keeps the chosen sort, size and selected printing while filtering printings", async () => {
    await render({ oracleId: oracle(1), printingId: id(14) });
    const variants = Array.from({ length: 14 }, (_, index) => {
      const number = index + 1;
      return option(number, {
        setName: `Set ${number}`,
        comparisonPrice: { state: "known", amount: `${number}.00`, observationId: number },
        releasedAt: { state: "known", value: `20${10 + number}-01-01` },
      });
    });
    await last("printing-picker").reply(picker(variants));
    expect(tileOrder()).toHaveLength(14);
    expect(selectedTile()).toBe("Set 14 #14");
    await chooseSort("price-desc");
    expect(tileOrder()).toEqual(Array.from({ length: 14 }, (_, index) => String(14 - index)));
    await setSearch("1");
    expect(tileOrder()).toEqual(["14", "13", "12", "11", "10", "1"]);
    expect(selectedTile()).toBe("Set 14 #14");
    await chooseSize("regular");
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("1");
    expect(container.querySelector(".card-view-grid")!.classList.contains("card-view-grid--compact")).toBe(false);
    expect(tileOrder()).toEqual(["14", "13", "12", "11", "10", "1"]);
    await chooseSort("oldest");
    expect(tileOrder()).toEqual(["1", "10", "11", "12", "13", "14"]);
    await setSearch("");
    expect(tileOrder()).toEqual(Array.from({ length: 14 }, (_, index) => String(index + 1)));
  });

  it("drops the grid with one printing, and says when there is no price or picture", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(
      picker([option(1, { images: [], comparisonPrice: { state: "unknown", reason: "unresolved" } })]),
    );
    expect(container.querySelector("dialog")!.className).toContain("card-view--single");
    expect(container.querySelector(".card-view-printings")).toBeNull();
    expect(text()).toContain("No price");
    expect(text()).toContain("No picture");
  });

  it("says when a tile picture could not be loaded, apart from a printing without one", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(picker([option(1), option(2), option(3, { images: [] })]));
    const tiles = () => [...container.querySelectorAll(".card-view-tile")];
    const failed = "Fixture image unavailable; not cached locally";
    expect(container.querySelector(`[aria-label="${failed}"]`)).toBeNull();
    await act(async () => void tiles()[1]!.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(tiles()[1]!.querySelector("img")).toBeNull();
    expect(tiles()[1]!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe(failed);
    // Tiles grow with Card size, where the small scan blurs.
    expect(tiles()[0]!.querySelector("img")!.getAttribute("src")).toMatch(/\/normal$/);
    expect(tiles()[2]!.textContent).toContain("No picture");
    await click("Test set #2");
    expect(calls.show).toHaveBeenCalledWith(oracle(1), id(2));
  });

  it("counts printings as the Cards tile does and says how many of them are listed", async () => {
    const heading = () => container.querySelector(".card-view-printings-toggle")!.textContent;
    await render({ oracleId: oracle(1) });
    expect(last("printing-picker").path).not.toContain("otherLanguages");
    await last("printing-picker").reply(picker([option(1), option(2)], { printingCount: 3 }));
    expect(heading()).toBe("Printings 2 · 1 only in other languages");

    window.localStorage.setItem("mtg-tool.printing-languages.v1", "on");
    await render({ oracleId: oracle(2) });
    expect(last("printing-picker").path).toContain("otherLanguages=1");
    // Number 3 exists in two languages and is still one printing.
    const french = option(4, { collectorNumber: "3", language: "fr" });
    const italian = option(5, { collectorNumber: "3", language: "it" });
    await last("printing-picker").reply(picker([option(1), option(2), french, italian], { printingCount: 3 }));
    expect(heading()).toBe("Printings 3");
    expect(container.querySelectorAll(".card-view-tile")).toHaveLength(3);
  });

  it("offers the other languages as a list and reads the exact printing only then", async () => {
    const languages = [
      { language: "ja", printingId: id(7) },
      { language: "en", printingId: id(1) },
    ];
    await render({ oracleId: oracle(1), printingId: id(1) });
    await last("printing-picker").reply(picker([option(1, { languages })]));
    const list = container.querySelector<HTMLSelectElement>('select[aria-label="Language"]')!;
    expect([...list.options].map((item) => item.textContent)).toEqual(["English", "Japanese"]);
    expect(requests.some((request) => request.path.includes("/api/cards/printings"))).toBe(false);
    await render({ oracleId: oracle(1), printingId: id(7) });
    expect(last("/api/cards/printings", id(7)).path).toContain("scope=printing");
  });

  it("shows the price trend under the price, follows the finish and ignores a late answer", async () => {
    const year = new Date().getFullYear();
    await render({ oracleId: oracle(1), printingId: id(700) });
    await last("printing-picker").reply(
      picker([
        option(700),
        option(700, { finish: "foil", comparisonPrice: { state: "known", amount: "9.00", observationId: 2 } }),
      ]),
    );
    const nonfoil = last("price-history", id(700));
    expect(nonfoil.path).toContain("finish=nonfoil");
    expect(nonfoil.path).toContain("currency=USD");
    expect(nonfoil.path).toContain("days=90");
    await nonfoil.reply({
      currency: "USD",
      finish: "nonfoil",
      points: [
        { day: `${year}-11-26`, amount: "8.00" },
        { day: `${year}-12-01`, amount: "9.20" },
      ],
    });
    const row = container.querySelector(".card-view-trend")!;
    expect(row.textContent).toBe("Up $1.20 (15%) since Nov 26");
    expect(container.querySelector(".card-view-printing")!.nextElementSibling).toBe(row);
    await click("Foil");
    const foil = last("price-history", id(700));
    expect(foil).not.toBe(nonfoil);
    expect(foil.path).toContain("finish=foil");
    await foil.reply({
      currency: "USD",
      finish: "foil",
      points: [
        { day: `${year}-11-26`, amount: "9.00" },
        { day: `${year}-12-01`, amount: "7.00" },
      ],
    });
    expect(container.querySelector(".card-view-trend")!.textContent).toBe("Down $2.00 (22%) since Nov 26");
    await nonfoil.reply({
      currency: "USD",
      finish: "nonfoil",
      points: [
        { day: `${year}-11-26`, amount: "8.00" },
        { day: `${year}-12-01`, amount: "20.00" },
      ],
    });
    expect(container.querySelector(".card-view-trend")!.textContent).toBe("Down $2.00 (22%) since Nov 26");
  });
});

describe("owned copies and Commander", () => {
  it("counts the copies and links to who holds them", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(picker([option(1)]));
    await last("printing-counts").reply({
      counts: [
        {
          printingId: id(1),
          finish: "nonfoil",
          quantity: 3,
          holders: [
            { kind: "binder", collectionId: id(50), displayName: "Trades", quantity: 2 },
            { kind: "deck", deckId: id(51), displayName: "Blue deck", quantity: 1 },
          ],
        },
      ],
    });
    expect(text()).toContain("Owned 3");
    expect([...container.querySelectorAll(".card-view-owned a")].map((item) => item.textContent)).toEqual([
      "Trades 2",
      "Blue deck 1",
    ]);
  });

  it("shows no legality text for a banned card", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(picker([option(1)], { commanderBanned: true }));
    expect(text()).not.toContain("Not legal in Commander");
    expect(text()).not.toContain("Commander");
    for (const [number, extra] of [
      [2, { commanderBanned: false }],
      [3, {}],
    ] as const) {
      await render({ oracleId: oracle(number) });
      await last("printing-picker", oracle(number)).reply(picker([option(number)], extra));
      expect(title()).toContain("Fixture");
      expect(text()).not.toContain("Commander");
    }
  });
});

describe("digital versions", () => {
  const refusal = () => container.querySelector("output")!.title;
  const labels = (place: string) => [...container.querySelectorAll(`${place} .tag`)].map((item) => item.textContent);

  it("labels a digital card and its printings, and says why it can't be added", async () => {
    const arena = { platforms: ["arena"], versionKind: "rebalanced" };
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(
      picker([option(1, arena), option(2, { platforms: ["mtgo"], versionKind: "digital-only" })], arena),
    );
    expect(labels(".card-view-printing")).toEqual(["Arena", "Rebalanced"]);
    expect(labels(".card-view-tile")).toEqual(["Arena", "Rebalanced", "MTGO"]);
    expect(refusal()).toBe("This card is only on Arena, so it can't go in a paper deck or wishlist.");
  });

  it("refuses only the digital printing of a paper card", async () => {
    const paper = { platforms: ["paper", "mtgo"], versionKind: "paper" };
    const mtgo = option(2, { platforms: ["mtgo"], versionKind: "digital-only" });
    await render({ oracleId: oracle(1), printingId: id(1) });
    await last("printing-picker").reply(picker([option(1, paper), mtgo], paper));
    expect(labels(".card-view-printing")).toEqual([]);
    expect(refusal()).toBe("");
    await render({ oracleId: oracle(1), printingId: id(2) });
    expect(labels(".card-view-printing")).toEqual(["MTGO"]);
    expect(refusal()).toBe("This printing is only on MTGO, so it can't go in a paper deck or wishlist.");
  });

  it("gives an unknown card no label, never Paper", async () => {
    const unknown = { platforms: [], versionKind: "unknown" };
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(picker([option(1, unknown)], unknown));
    expect(labels("dialog")).toEqual([]);
    expect(text()).not.toContain("Paper");
    expect(refusal()).toContain("No paper version of this card is known");
  });
});

describe("a binder lot", () => {
  const textUnknown = { state: "unknown", reason: "unresolved" };
  const textFace = (faceIndex = 0) => ({
    faceIndex,
    oracleText: textUnknown,
    printedText: textUnknown,
    flavorText: textUnknown,
    oracleSource: textUnknown,
    printingSource: textUnknown,
  });
  const exactBody = (variant: Record<string, unknown>) => ({
    state: "resolved",
    card: { oracleId: oracle(1), canonicalName: "Fixture", platforms: ["paper"], versionKind: "paper" },
    filters: {
      comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
      asOf: "2026-01-01",
    },
    variants: [
      {
        ...variant,
        printedName: "Fixture",
        rarity: { state: "known", value: "rare" },
        releasedAt: { state: "known", value: "2026-01-01" },
        games: ["paper"],
        exclusionReasons: [],
        observations: [],
        textFaces: [textFace(0)],
        comparisonPrice: { state: "missing" },
        isResolvedPrinting: true,
      },
    ],
    coverage: {
      totalPrintings: 1,
      totalVariants: 1,
      eligibleVariants: 1,
      knownComparisonPrices: 0,
      unknownComparisonPrices: 0,
      missingComparisonPrices: 1,
      conflictingObservations: 0,
      providers: [],
    },
  });
  const lot = (overrides: Partial<CardViewLot> = {}): CardViewLot => ({
    finish: "foil",
    price: "$2.50",
    language: "ja",
    displayName: "Reskinned Name",
    cardName: "Fixture",
    setCode: "ex",
    setName: "Exact Set",
    collectorNumber: "99",
    rarity: "rare",
    imageSource: "/api/images/fallback/0/normal",
    facts: <p className="lot-facts">2 copies · Near mint · Paid $1.00</p>,
    ...overrides,
  });

  it("drops the printings grid, uses the lot finish and language as text, and renders its facts", async () => {
    await render({ oracleId: oracle(1), printingId: id(1), lot: lot() });
    await last("printing-picker").reply(
      picker([option(1), option(1, { finish: "foil" })], { faces: [cardFace(0, { name: "Fixture" })] }),
    );
    expect(container.querySelector("dialog")!.className).toContain("card-view--single");
    expect(container.querySelector(".card-view-printings")).toBeNull();
    expect(container.querySelector(".card-view-finishes")).toBeNull();
    expect(container.querySelector('select[aria-label="Language"]')).toBeNull();
    expect(container.querySelector(".card-view-printing .card-view-set")?.textContent).toBe("Exact Set");
    expect(container.querySelector(".card-view-number")?.textContent).toBe("#99 · Foil · Japanese");
    expect(container.querySelector(".card-view-printing strong")?.textContent).toBe("$2.50");
    expect(container.querySelector(".lot-facts")?.textContent).toBe("2 copies · Near mint · Paid $1.00");
    expect(title()).toContain("Reskinned Name");
    expect(container.querySelector(".sheet-title small")?.textContent).toBe("Fixture");
    expect(shownPrinting()).toBe(`Fixture|${id(1)}|foil`);
    expect(container.querySelector(".foil-sheen-overlay")).not.toBeNull();
  });

  it("reads and shows the exact lot printing when the picker list leaves it out", async () => {
    const exactLot = lot({
      finish: "nonfoil",
      price: "$4.00",
      displayName: undefined,
      cardName: "Exact Fixture",
      collectorNumber: "99",
      setName: "Exact Set",
    });
    await render({ oracleId: oracle(1), printingId: id(9), lot: exactLot });
    await last("printing-picker").reply(picker([option(1)], { faces: [cardFace(0, { name: "Exact Fixture" })] }));
    await last("/api/cards/printings", id(9)).reply(
      exactBody(
        option(9, {
          canonicalName: "Exact Fixture",
          setCode: "ex",
          setName: "Exact Set",
          collectorNumber: "99",
          language: "ja",
          finish: "nonfoil",
        }),
      ),
    );
    expect(shownPrinting()).toBe(`Exact Fixture|${id(9)}|nonfoil`);
    expect(container.querySelector(".card-view-art img")?.getAttribute("src")).toContain(id(9));
    expect(container.querySelector(".card-view-number")?.textContent).toBe("#99 · Regular · Japanese");
    expect(container.querySelector(".card-view-printing strong")?.textContent).toBe("$4.00");
    expect(text()).not.toContain("Card details are not available.");
  });

  it("opens a lot with no printing id, using the fallback picture and keeping the action", async () => {
    await render({ lot: lot({ finish: "nonfoil", price: "", language: undefined, displayName: undefined }) });
    expect(text()).toContain("Card details are not available.");
    expect(text()).not.toContain("Rules text");
    expect(container.querySelector(".card-view-art img")?.getAttribute("src")).toBe("/api/images/fallback/0/normal");
    expect(container.querySelector(".card-view-number")?.textContent).toBe("#99 · Regular · Language unknown");
    const price = container.querySelector(".card-view-printing strong");
    expect(price?.textContent).toBe("No price");
    expect(price?.className).toContain("card-view-no-price");
    expect(shownPrinting()).toBe("Fixture|undefined|nonfoil");
  });

  it("shows the price trend for the lot's own finish directly under its printing row", async () => {
    const year = new Date().getFullYear();
    await render({ oracleId: oracle(1), printingId: id(701), lot: lot() });
    await last("printing-picker").reply(picker([option(701), option(701, { finish: "foil" })]));
    const history = last("price-history", id(701));
    expect(history.path).toContain("finish=foil");
    await history.reply({
      currency: "USD",
      finish: "foil",
      points: [
        { day: `${year}-11-26`, amount: "2.50" },
        { day: `${year}-12-01`, amount: "2.50" },
      ],
    });
    const row = container.querySelector(".card-view-trend")!;
    expect(row.textContent).toBe("No change since Nov 26");
    expect(container.querySelector(".card-view-printing")!.nextElementSibling).toBe(row);
    expect(row.nextElementSibling?.className).toBe("lot-facts");
  });

  it("asks no price history when the lot's finish is unknown", async () => {
    await render({ oracleId: oracle(1), printingId: id(702), lot: lot({ finish: null }) });
    await last("printing-picker").reply(picker([option(702, { finish: null })]));
    expect(requests.filter((request) => request.path.includes("/api/price-history/"))).toHaveLength(0);
    expect(container.querySelector(".card-view-trend")).toBeNull();
  });
});

describe("recently viewed", () => {
  it("records a shown card and a shown token printing, following another token printing", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply(picker([option(1)], { faces: [cardFace(0, { name: "Fixture" })] }));
    expect(loadRecentCards()).toEqual([{ oracleId: oracle(1), printingId: id(1), name: "Fixture" }]);

    window.localStorage.clear();
    await render({
      printingId: id(2),
      row: {
        printingSaved: true,
        token: {
          name: "Goblin Token",
          typeLine: "Token Creature — Goblin",
          options: [option(2)] as unknown as NonNullable<CardViewRow["token"]>["options"],
        },
      },
    });
    expect(loadRecentCards()).toEqual([
      { printingId: id(2), name: "Goblin Token", typeLine: "Token Creature — Goblin" },
    ]);
    await render({
      printingId: id(3),
      row: {
        printingSaved: true,
        token: {
          name: "Goblin Token",
          typeLine: "Token Creature — Goblin",
          options: [option(2), option(3)] as unknown as NonNullable<CardViewRow["token"]>["options"],
        },
      },
    });
    expect(loadRecentCards()).toEqual([
      { printingId: id(3), name: "Goblin Token", typeLine: "Token Creature — Goblin" },
      { printingId: id(2), name: "Goblin Token", typeLine: "Token Creature — Goblin" },
    ]);
  });
});

describe("a read that fails", () => {
  it("offers Retry and keeps the focus in the view", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply({ error: "Service broke" }, 500);
    expect(text()).toContain("This card could not be opened.");
    button("Retry")!.focus();
    await click("Retry");
    expect(container.querySelector("dialog")!.contains(document.activeElement)).toBe(true);
    await last("printing-picker").reply(picker([option(1)]));
    expect(title()).toContain("Fixture");
    expect(text()).not.toContain("could not be opened");
  });

  it("names an unknown card without Retry, and an unknown printing next to the card", async () => {
    await render({ oracleId: oracle(1) });
    await last("printing-picker").reply({ state: "not-found" }, 404);
    expect(title()).toBe("Card not found");
    expect(button("Retry")).toBeUndefined();
    await render({ oracleId: oracle(2), printingId: id(9) });
    await last("printing-picker", oracle(2)).reply(picker([option(1)]));
    await last("/api/cards/printings", id(9)).reply({ state: "not-found" }, 404);
    expect(title()).toContain("Fixture");
    expect(text()).toContain("The linked printing was not found.");
  });
});
