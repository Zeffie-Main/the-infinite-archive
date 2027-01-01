// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { applyAccentPreference, readAccentPreference } from "../accent-preference.js";
import { readCursorPreference } from "../cursor-preference.js";
import { readDeckFormatPreference } from "../deck-format-preference.js";
import { applyFoilPreference, readFoilPreference, toggleFoil, writeFoilPreference } from "../foil-preference.js";
import { manaSymbolAsset } from "../mana-symbols.js";
import type { SettingsSection } from "../navigation.js";
import { printingLanguageKey, readPrintingLanguagePreference } from "../printing-language-preference.js";
import { readSpellbookRefreshPreference, spellbookRefreshKey } from "../spellbook-refresh-preference.js";
import { readStartScreenPreference, writeStartScreenPreference } from "../start-screen-preference.js";
import { applyThemePreference, readThemePreference, writeThemePreference } from "../theme-preference.js";
import { SettingsOverlay } from "./settings-overlay.js";
import type { MaintenanceController } from "./useMaintenance.js";

vi.mock("./MaintenanceSection.js", () => ({ MaintenanceSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};

function navButton(dialog: HTMLElement, label: string): HTMLButtonElement {
  const button = [...dialog.querySelectorAll<HTMLButtonElement>(".settings-nav button")].find(
    (candidate) => candidate.querySelector("strong")?.textContent === label,
  );
  if (!button) throw new Error(`No navigation button named ${label}`);
  return button;
}

function switchNamed(container: HTMLElement, name: string): HTMLInputElement {
  const input = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find(
    (candidate) => document.getElementById(candidate.getAttribute("aria-labelledby") ?? "")?.textContent === name,
  );
  if (!input) throw new Error(`No switch named ${name}`);
  return input;
}

function rowNamed(container: HTMLElement, name: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".settings-row")].find(
    (candidate) => candidate.querySelector(".settings-row__title")?.textContent === name,
  );
  if (!row) throw new Error(`No row named ${name}`);
  return row;
}

it("opens a section, switches to About, and restores gear focus on Escape", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const providerUpdatedAt = "2026-12-20T00:00:00.000Z";
  const localDay = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(providerUpdatedAt));
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [section, setSection] = useState<SettingsSection | null>(null);
    return (
      <>
        <button type="button" ref={trigger} onClick={() => setSection("backups")}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={section}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  try {
    await act(async () => root.render(<Fixture />));
    // A closed Settings dialog must not read as an open modal, or right-click menus and deck undo stop working.
    expect(document.querySelector("[role='dialog'][aria-modal='true']")).toBeNull();
    const gear = container.querySelector("button")!;
    await act(async () => gear.click());
    const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const current = dialog.querySelector("[aria-current]")!;
    expect(current.querySelector("strong")?.textContent).toBe("Backups");
    expect(document.getElementById(current.getAttribute("aria-labelledby")!)?.textContent).toBe("Backups");
    expect(document.getElementById(current.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Keep a safe copy of your work",
    );
    expect(dialog.querySelector(".settings-breadcrumb")).toBeNull();
    expect(dialog.querySelector(".settings-section-head h3")?.textContent).toBe("Backups");
    expect(dialog.contains(document.activeElement)).toBe(true);
    const about = navButton(dialog, "About");
    await act(async () => about.click());
    expect(about.getAttribute("aria-current")).toBe("page");
    expect(dialog.textContent).toMatch(/Version \d+\.\d+\.\d+/);
    expect(dialog.textContent).toContain("THIRD-PARTY-NOTICES.txt");
    expect(dialog.textContent).toContain(`Card data comes from Scryfall, as of ${localDay}.`);
    expect(dialog.textContent).toContain("Scryfall does not produce or endorse");
    expect(dialog.textContent).toContain(
      "When present, the deck builder also uses card roles from Scryfall Tagger's community tags, official precon lists from MTGJSON, reference decks from pfirpfel/commander-decks (Michael Kuenzli, CC BY 4.0) and the cEDH Decklist Database (© 2020 AverageDragon, MIT), and lists from your own Forge installation (GPL-3.0). These files stay on this PC.",
    );
    expect(dialog.textContent).toContain(
      "The Infinite Archive is unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.",
    );
    expect(dialog.textContent).toContain(
      "The Windows installer places THIRD-PARTY-NOTICES.txt, LICENSE.electron.txt, and LICENSES.chromium.html beside the app executable.",
    );
    expect(dialog.textContent).toContain("Combo data comes from Commander Spellbook.");
    expect(dialog.textContent).toContain(
      "free software under the GNU General Public License v3.0, without any warranty",
    );
    const details = [...dialog.querySelectorAll("details")];
    expect(details.map((item) => item.querySelector("summary")?.textContent)).toEqual([
      "Where the data comes from",
      "Fan content and licences",
    ]);
    for (const item of details) expect(item.open).toBe(false);
    const support = dialog.querySelector<HTMLAnchorElement>(".settings-nav a")!;
    expect(support.href).toBe("https://ko-fi.com/infinitearchive");
    expect(support.textContent).toBe("Support the app on Ko-fi");
    expect(support.querySelector("img")?.getAttribute("src")).toBe("/assets/kofi-cup.png");
    expect(support.querySelector("img")?.getAttribute("alt")).toBe("");
    expect(support.parentElement?.lastElementChild).toBe(support);
    const link = dialog.querySelector<HTMLAnchorElement>(".settings-content a")!;
    expect(link.href).toBe("https://github.com/Zeffie-Main/the-infinite-archive/releases/latest");
    expect(link.textContent).toBe("See new versions");
    await act(async () =>
      about.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(gear);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("persists the other-language printings setting from Cards and decks and restores it on reopen", async () => {
  window.localStorage.clear();
  const container = document.createElement("div");
  document.body.append(container);
  let root: ReturnType<typeof createRoot> | null = createRoot(container);
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt: "2026-12-01T12:00:00.000Z" }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [section, setSection] = useState<SettingsSection | null>(null);
    return (
      <>
        <button type="button" ref={trigger} onClick={() => setSection("cards-and-decks")}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={section}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  try {
    await act(async () => root!.render(<Fixture />));
    await act(async () => container.querySelector("button")!.click());
    let dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    let checkbox = switchNamed(dialog, "Show cards in other languages");
    expect(checkbox.checked).toBe(false);
    checkbox.focus();
    await act(async () => checkbox.click());
    expect(checkbox.checked).toBe(true);
    expect(window.localStorage.getItem(printingLanguageKey)).toBe("on");
    const spellbook = switchNamed(dialog, "Check decks for combos");
    expect(spellbook.checked).toBe(true);
    expect(dialog.textContent).toContain("the app sends its card list to the Commander Spellbook website");
    await act(async () => spellbook.click());
    expect(window.localStorage.getItem(spellbookRefreshKey)).toBe("off");
    await act(async () =>
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(dialog.open).toBe(false);
    await act(async () => root!.unmount());
    root = createRoot(container);
    await act(async () => root!.render(<Fixture />));
    await act(async () => container.querySelector("button")!.click());
    dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    checkbox = switchNamed(dialog, "Show cards in other languages");
    expect(checkbox.checked).toBe(true);
    const reopened = switchNamed(dialog, "Check decks for combos");
    expect(reopened.checked).toBe(false);
  } finally {
    if (root) await act(async () => root!.unmount());
    container.remove();
    window.localStorage.clear();
  }
});

it("shows and persists the Foil shine segments and reflects a binder toggle on reopen", async () => {
  window.localStorage.clear();
  applyFoilPreference("full");
  const container = document.createElement("div");
  document.body.append(container);
  let root: ReturnType<typeof createRoot> | null = createRoot(container);
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt: "2026-12-01T12:00:00.000Z" }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [section, setSection] = useState<SettingsSection | null>(null);
    return (
      <>
        <button type="button" ref={trigger} onClick={() => setSection("display")}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={section}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  try {
    await act(async () => root!.render(<Fixture />));
    await act(async () => container.querySelector("button")!.click());
    let dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    const rows = [...dialog.querySelectorAll(".settings-row")];
    expect(rows[0]?.querySelector("h4")?.textContent).toBe("Open the app on");
    expect(rows[1]?.querySelector("h4")?.textContent).toBe("Animations");
    expect(rows[2]?.querySelector("h4")?.textContent).toBe("Theme");
    expect(rows[3]?.querySelector("h4")?.textContent).toBe("Accent color");
    expect(rows[4]?.querySelector("h4")?.textContent).toBe("Guild themes");
    expect(rows[5]?.querySelector("h4")?.textContent).toBe("Custom cursor");
    expect(rows[6]?.querySelector("h4")?.textContent).toBe("Foil shine");
    expect(rows[7]?.querySelector("h4")?.textContent).toBe("Restore defaults");
    expect(rows[6]?.textContent).toContain("The shine drawn over foil and etched cards.");
    const group = rowNamed(dialog, "Foil shine").querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe("Foil shine");
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => [radio.value, radio.parentElement?.textContent])).toEqual([
      ["full", "Full"],
      ["dim", "Dim"],
      ["off", "Off"],
    ]);
    expect(radios[0]?.checked).toBe(true);
    await act(async () => radios[1]!.click());
    expect(readFoilPreference()).toBe("dim");
    expect(window.localStorage.getItem("mtg-tool.foil.v1")).toBe("dim");
    expect(window.localStorage.getItem("mtg-tool.foil-shown.v1")).toBe("dim");
    expect(document.documentElement.dataset.foil).toBe("dim");
    await act(async () => radios[2]!.click());
    expect(readFoilPreference()).toBe("off");
    expect(window.localStorage.getItem("mtg-tool.foil.v1")).toBe("off");
    expect(document.documentElement.dataset.foil).toBe("off");
    await act(async () =>
      radios[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(toggleFoil()).toBe("dim");
    await act(async () => container.querySelector("button")!.click());
    dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    const reopened = [...rowNamed(dialog, "Foil shine").querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(reopened.find((radio) => radio.checked)?.value).toBe("dim");
    writeFoilPreference("full");
  } finally {
    if (root) await act(async () => root!.unmount());
    container.remove();
    window.localStorage.clear();
    applyFoilPreference("full");
  }
});

function hexColor(value: string): string {
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) return `#${hex[1]!.toLowerCase()}`;
  const rgb = value.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i);
  if (rgb) return `#${[rgb[1], rgb[2], rgb[3]].map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;
  return value;
}

it("shows the seven Accent color choices with swatches, applies one at once and reflects it on reopen", async () => {
  window.localStorage.clear();
  applyAccentPreference("gold");
  const container = document.createElement("div");
  document.body.append(container);
  let root: ReturnType<typeof createRoot> | null = createRoot(container);
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt: "2026-12-01T12:00:00.000Z" }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [section, setSection] = useState<SettingsSection | null>(null);
    return (
      <>
        <button type="button" ref={trigger} onClick={() => setSection("display")}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={section}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  try {
    await act(async () => root!.render(<Fixture />));
    await act(async () => container.querySelector("button")!.click());
    let dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    const rows = [...dialog.querySelectorAll<HTMLElement>(".settings-row")];
    expect(rows.map((row) => row.querySelector(".settings-row__title")?.textContent)).toEqual([
      "Open the app on",
      "Animations",
      "Theme",
      "Accent color",
      "Guild themes",
      "Custom cursor",
      "Foil shine",
      "Restore defaults",
    ]);
    const row = rowNamed(dialog, "Accent color");
    expect(row.querySelector(".settings-row__description")?.textContent).toBe(
      "The color of buttons, highlights and selected items.",
    );
    const group = row.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe("Accent color");
    expect(group.getAttribute("aria-describedby")).toBe("accent-color-description");
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => [radio.value, radio.parentElement?.textContent])).toEqual([
      ["gold", "Gold"],
      ["white", "White"],
      ["blue", "Blue"],
      ["black", "Black"],
      ["red", "Red"],
      ["green", "Green"],
      ["grey", "Grey"],
    ]);
    expect(radios.every((radio) => radio.name === "accent-color")).toBe(true);
    const swatchColours = {
      gold: "#d3a951",
      white: "#e2d9bf",
      blue: "#6aa9e0",
      black: "#a98fd0",
      red: "#e0795f",
      green: "#74b982",
      grey: "#b9bcc2",
    };
    for (const radio of radios) {
      const swatch = radio.parentElement?.querySelector<HTMLElement>(".accent-swatch")!;
      expect(swatch.getAttribute("aria-hidden")).toBe("true");
      expect(hexColor(swatch.style.backgroundColor)).toBe(swatchColours[radio.value as keyof typeof swatchColours]);
    }
    expect(radios[0]?.checked).toBe(true);
    await act(async () => radios[2]!.click());
    expect(readAccentPreference()).toBe("blue");
    expect(window.localStorage.getItem("mtg-tool.accent.v1")).toBe("blue");
    expect(document.documentElement.dataset.accent).toBe("blue");
    await act(async () => radios[4]!.click());
    expect(readAccentPreference()).toBe("red");
    expect(window.localStorage.getItem("mtg-tool.accent.v1")).toBe("red");
    expect(document.documentElement.dataset.accent).toBe("red");
    await act(async () =>
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(dialog.open).toBe(false);
    await act(async () => container.querySelector("button")!.click());
    dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    const reopened = [...rowNamed(dialog, "Accent color").querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(reopened.find((radio) => radio.checked)?.value).toBe("red");
    await act(async () => reopened[0]!.click());
    expect(readAccentPreference()).toBe("gold");
    expect(window.localStorage.getItem("mtg-tool.accent.v1")).toBe("gold");
    expect(document.documentElement.dataset.accent).toBeUndefined();
  } finally {
    if (root) await act(async () => root!.unmount());
    container.remove();
    window.localStorage.clear();
    applyAccentPreference("gold");
  }
});

it("shows the ten Guild themes with their hybrid mana symbols and shares the accent state with plain colours", async () => {
  window.localStorage.clear();
  applyAccentPreference("gold");
  const { dialog, cleanup } = await openSettingsAt("display");
  try {
    const row = rowNamed(dialog, "Guild themes");
    expect(row.querySelector(".settings-row__description")?.textContent).toBe(
      "Two colors together. They change the whole app, not only the buttons.",
    );
    const group = row.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe("Guild themes");
    expect(group.getAttribute("aria-describedby")).toBe("guild-theme-description");
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => [radio.value, radio.parentElement?.textContent])).toEqual([
      ["azorius", "Azorius"],
      ["dimir", "Dimir"],
      ["rakdos", "Rakdos"],
      ["gruul", "Gruul"],
      ["selesnya", "Selesnya"],
      ["orzhov", "Orzhov"],
      ["izzet", "Izzet"],
      ["golgari", "Golgari"],
      ["boros", "Boros"],
      ["simic", "Simic"],
    ]);
    expect(radios.every((radio) => radio.name === "guild-theme")).toBe(true);
    const mana: Record<string, string> = {
      azorius: "W/U",
      dimir: "U/B",
      rakdos: "B/R",
      gruul: "R/G",
      selesnya: "G/W",
      orzhov: "W/B",
      izzet: "U/R",
      golgari: "B/G",
      boros: "R/W",
      simic: "G/U",
    };
    for (const radio of radios) {
      const symbols = [...radio.parentElement!.querySelectorAll<HTMLImageElement>("img.mana-symbol")];
      const file = manaSymbolAsset(mana[radio.value]!)?.file;
      expect(file).toBeTruthy();
      expect(symbols.map((symbol) => symbol.getAttribute("src"))).toEqual([`/assets/mana/symbols/${file}`]);
      expect(symbols.every((symbol) => symbol.alt === "")).toBe(true);
    }
    expect(radios.some((radio) => radio.checked)).toBe(false);
    const plain = [...rowNamed(dialog, "Accent color").querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(plain.find((radio) => radio.checked)?.value).toBe("gold");
    await act(async () => radios.find((radio) => radio.value === "boros")!.click());
    expect(readAccentPreference()).toBe("boros");
    expect(window.localStorage.getItem("mtg-tool.accent.v1")).toBe("boros");
    expect(document.documentElement.dataset.guild).toBe("boros");
    expect(document.documentElement.dataset.accent).toBeUndefined();
    expect(radios.find((radio) => radio.checked)?.value).toBe("boros");
    expect(plain.some((radio) => radio.checked)).toBe(false);
    await act(async () => plain.find((radio) => radio.value === "blue")!.click());
    expect(readAccentPreference()).toBe("blue");
    expect(window.localStorage.getItem("mtg-tool.accent.v1")).toBe("blue");
    expect(document.documentElement.dataset.accent).toBe("blue");
    expect(document.documentElement.dataset.guild).toBeUndefined();
    expect(plain.find((radio) => radio.checked)?.value).toBe("blue");
    expect(radios.some((radio) => radio.checked)).toBe(false);
    await act(async () => restoreButton(dialog).click());
    expect(readAccentPreference()).toBe("gold");
    expect(window.localStorage.getItem("mtg-tool.accent.v1")).toBe("gold");
    expect(document.documentElement.dataset.accent).toBeUndefined();
    expect(document.documentElement.dataset.guild).toBeUndefined();
    expect(plain.find((radio) => radio.checked)?.value).toBe("gold");
    expect(radios.some((radio) => radio.checked)).toBe(false);
  } finally {
    await cleanup();
    window.localStorage.clear();
    applyAccentPreference("gold");
  }
});

async function openAboutAt(hash: string) {
  const base = window.location.href.split("#")[0];
  const previousHash = window.location.hash;
  const previousState = window.history.state;
  window.history.replaceState(null, "", `${base}${hash}`);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt: "2026-12-01T12:00:00.000Z" }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [section, setSection] = useState<SettingsSection | null>(null);
    return (
      <>
        <button type="button" ref={trigger} onClick={() => setSection("about")}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={section}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  await act(async () => root.render(<Fixture />));
  await act(async () => container.querySelector("button")!.click());
  const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
  return {
    dialog,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
      window.history.replaceState(previousState, "", previousHash ? `${base}${previousHash}` : base);
    },
  };
}

function ideaLink(dialog: HTMLElement): HTMLAnchorElement {
  const link = rowNamed(dialog, "Have an idea?").querySelector<HTMLAnchorElement>("a");
  if (!link) throw new Error("No Send an idea link");
  return link;
}

it("shows the Send an idea link below Version with the Cards screen filled in", async () => {
  const { dialog, cleanup } = await openAboutAt("#cards");
  try {
    const rows = [...dialog.querySelectorAll<HTMLElement>(".settings-row")];
    expect(rows.slice(0, 2).map((row) => row.querySelector(".settings-row__title")?.textContent)).toEqual([
      expect.stringMatching(/^Version /),
      "Have an idea?",
    ]);
    const row = rowNamed(dialog, "Have an idea?");
    expect(row.querySelector(".settings-row__description")?.textContent).toBe(
      "Opens a short form on GitHub. Nothing is sent until you submit it.",
    );
    const link = ideaLink(dialog);
    expect(link.className).toBe("safety-action safety-action--quiet");
    expect(link.textContent).toBe("Send an idea");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noreferrer");
    const url = new URL(link.href);
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/Zeffie-Main/the-infinite-archive/issues/new");
    expect(url.searchParams.get("template")).toBe("idea.yml");
    expect(url.searchParams.get("where")).toBe("Cards");
  } finally {
    await cleanup();
  }
});

it("keeps the deck id and name out of the Send an idea link inside a deck", async () => {
  const { dialog, cleanup } = await openAboutAt(
    `#decks/11111111-1111-4111-8111-111111111111?title=Urza%27s%20Secret%20List`,
  );
  try {
    const link = ideaLink(dialog);
    const url = new URL(link.href);
    expect(url.searchParams.get("where")).toBe("Decks, inside a deck");
    expect(link.href).not.toContain("11111111-1111-4111-8111-111111111111");
    expect(decodeURIComponent(link.href)).not.toContain("Urza's Secret List");
  } finally {
    await cleanup();
  }
});

it("names binders, Build mode, and wishlists plainly in the Send an idea link", async () => {
  const binder = await openAboutAt("#collection/named/22222222-2222-4222-8222-222222222222");
  try {
    expect(new URL(ideaLink(binder.dialog).href).searchParams.get("where")).toBe("Collections, inside a binder");
    expect(ideaLink(binder.dialog).href).not.toContain("22222222-2222-4222-8222-222222222222");
  } finally {
    await binder.cleanup();
  }
  const buildScreen = document.createElement("section");
  buildScreen.className = "decks-screen decks-screen--detail decks-screen--build";
  document.body.append(buildScreen);
  const build = await openAboutAt("#decks/11111111-1111-4111-8111-111111111111");
  try {
    expect(new URL(ideaLink(build.dialog).href).searchParams.get("where")).toBe("Decks, Build mode");
  } finally {
    await build.cleanup();
    buildScreen.remove();
  }
  const wishlist = await openAboutAt("#wishlist/33333333-3333-4333-8333-333333333333");
  try {
    expect(new URL(ideaLink(wishlist.dialog).href).searchParams.get("where")).toBe("Wishlist");
  } finally {
    await wishlist.cleanup();
  }
});

it("leaves where out of the Send an idea link on an unknown screen", async () => {
  const { dialog, cleanup } = await openAboutAt("#not-a-screen");
  try {
    const url = new URL(ideaLink(dialog).href);
    expect(url.searchParams.get("template")).toBe("idea.yml");
    expect(url.searchParams.has("where")).toBe(false);
  } finally {
    await cleanup();
  }
});

it("writes the same motion localStorage key from the Animations segments", async () => {
  window.localStorage.clear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt: "2026-12-01T12:00:00.000Z" }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [section, setSection] = useState<SettingsSection | null>(null);
    return (
      <>
        <button type="button" ref={trigger} onClick={() => setSection("display")}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={section}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  try {
    await act(async () => root.render(<Fixture />));
    await act(async () => container.querySelector("button")!.click());
    const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    const group = rowNamed(dialog, "Animations").querySelector<HTMLElement>('[role="radiogroup"]')!;
    const always = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
      (radio) => radio.parentElement?.textContent === "Always on",
    )!;
    await act(async () => always.click());
    expect(window.localStorage.getItem("mtg-tool.motion.v1")).toBe("always");
    expect(document.documentElement.dataset.motion).toBe("always");
    const system = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
      (radio) => radio.parentElement?.textContent === "Follow Windows",
    )!;
    await act(async () => system.click());
    expect(window.localStorage.getItem("mtg-tool.motion.v1")).toBe("system");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.localStorage.clear();
    delete document.documentElement.dataset.motion;
  }
});

async function openSettingsAt(section: SettingsSection) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const controller = {
    managedStorage: { status: null },
    catalogMaintenance: { active: { providerUpdatedAt: "2026-12-01T12:00:00.000Z" }, refresh: { state: "idle" } },
  } as MaintenanceController;
  function Fixture() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [current, setSection] = useState<SettingsSection | null>(section);
    return (
      <>
        <button type="button" ref={trigger}>
          Settings
        </button>
        <SettingsOverlay
          trigger={trigger}
          section={current}
          onNavigate={setSection}
          onClose={() => setSection(null)}
          controller={controller}
          writeToken=""
          browserOnline
        />
      </>
    );
  }
  await act(async () => root.render(<Fixture />));
  const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
  return {
    dialog,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function radioNamed(rowTitle: string, container: HTMLElement, label: string): HTMLInputElement {
  const group = rowNamed(container, rowTitle).querySelector<HTMLElement>('[role="radiogroup"]')!;
  const radio = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (candidate) => candidate.parentElement?.textContent === label,
  );
  if (!radio) throw new Error(`No ${label} radio in ${rowTitle}`);
  return radio;
}

function restoreButton(container: HTMLElement): HTMLButtonElement {
  const button = rowNamed(container, "Restore defaults").querySelector<HTMLButtonElement>("button");
  if (!button) throw new Error("No Restore defaults button");
  return button;
}

it("restores Appearance defaults, keeps focus on the button and clears the status on change", async () => {
  window.localStorage.clear();
  applyAccentPreference("gold");
  applyFoilPreference("full");
  try {
    writeStartScreenPreference("decks");
    const { dialog, cleanup } = await openSettingsAt("display");
    try {
      expect(document.getElementById("settings-nav-display-description")?.textContent).toBe(
        "Start screen, colors and animations",
      );
      expect(dialog.querySelector(".settings-section-head p")).toBeNull();
      const startRow = rowNamed(dialog, "Open the app on");
      expect(startRow.querySelector(".settings-row__description")?.textContent).toBe(
        "The screen you see when the app starts.",
      );
      const startRadios = [...startRow.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
      expect(startRadios.map((radio) => [radio.value, radio.parentElement?.textContent])).toEqual([
        ["home", "Home"],
        ["cards", "Cards"],
        ["collection", "Collections"],
        ["decks", "Decks"],
        ["wishlist", "Wishlist"],
        ["last-used", "Last used"],
      ]);
      expect(startRadios.find((radio) => radio.checked)?.value).toBe("decks");
      await act(async () => radioNamed("Accent color", dialog, "Blue").click());
      await act(async () => radioNamed("Foil shine", dialog, "Dim").click());
      await act(async () => radioNamed("Animations", dialog, "Always on").click());
      const cursorSwitch = rowNamed(dialog, "Custom cursor").querySelector<HTMLElement>('[role="switch"]')!;
      await act(async () => cursorSwitch.click());
      expect(readCursorPreference()).toBe(false);
      expect(readAccentPreference()).toBe("blue");
      expect(readFoilPreference()).toBe("dim");
      expect(window.localStorage.getItem("mtg-tool.motion.v1")).toBe("always");
      const restore = restoreButton(dialog);
      expect(restore.className).toBe("safety-action safety-action--quiet");
      expect(restore.getAttribute("aria-disabled")).toBeNull();
      restore.focus();
      await act(async () => restore.click());
      expect(readAccentPreference()).toBe("gold");
      expect(readFoilPreference()).toBe("full");
      expect(readCursorPreference()).toBe(true);
      expect(readStartScreenPreference()).toBe("home");
      expect(window.localStorage.getItem("mtg-tool.motion.v1")).toBe("system");
      expect(document.documentElement.dataset.accent).toBeUndefined();
      expect(document.documentElement.dataset.foil).toBeUndefined();
      expect(document.documentElement.dataset.motion).toBeUndefined();
      expect(radioNamed("Open the app on", dialog, "Home").checked).toBe(true);
      expect(radioNamed("Animations", dialog, "Follow Windows").checked).toBe(true);
      expect(radioNamed("Accent color", dialog, "Gold").checked).toBe(true);
      expect(radioNamed("Foil shine", dialog, "Full").checked).toBe(true);
      expect(restore.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(restore);
      const row = rowNamed(dialog, "Restore defaults");
      const status = row.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent).toBe("Defaults restored.");
      expect(status?.parentElement).toBe(restore.parentElement);
      await act(async () => radioNamed("Animations", dialog, "Always on").click());
      expect(row.querySelector('[role="status"]')).toBeNull();
      expect(restore.getAttribute("aria-disabled")).toBeNull();
    } finally {
      await cleanup();
    }
  } finally {
    window.localStorage.clear();
    applyAccentPreference("gold");
    applyFoilPreference("full");
    delete document.documentElement.dataset.motion;
  }
});

it("shows the Theme row, saves the choice, re-reads it on open and restores Dark", async () => {
  window.localStorage.clear();
  applyAccentPreference("gold");
  applyFoilPreference("full");
  applyThemePreference("dark");
  const { dialog, cleanup } = await openSettingsAt("display");
  try {
    const row = rowNamed(dialog, "Theme");
    expect(row.querySelector(".settings-row__description")?.textContent).toBe(
      "System follows the light or dark setting of your computer.",
    );
    const group = row.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe("Theme");
    expect(group.getAttribute("aria-describedby")).toBe("theme-description");
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => [radio.value, radio.parentElement?.textContent])).toEqual([
      ["dark", "Dark"],
      ["light", "Light"],
      ["system", "System"],
    ]);
    expect(radios.every((radio) => radio.name === "theme")).toBe(true);
    expect(radios.find((radio) => radio.checked)?.value).toBe("dark");
    const restore = restoreButton(dialog);
    expect(restore.getAttribute("aria-disabled")).toBe("true");

    await act(async () => radios.find((radio) => radio.value === "light")!.click());
    expect(readThemePreference()).toBe("light");
    expect(window.localStorage.getItem("mtg-tool.theme.v1")).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(restore.getAttribute("aria-disabled")).toBeNull();

    restore.focus();
    await act(async () => restore.click());
    expect(readThemePreference()).toBe("dark");
    expect(window.localStorage.getItem("mtg-tool.theme.v1")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(radioNamed("Theme", dialog, "Dark").checked).toBe(true);
    expect(restore.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(restore);

    writeThemePreference("light");
    await act(async () => navButton(dialog, "Cards and decks").click());
    await act(async () => navButton(dialog, "Appearance").click());
    expect(radioNamed("Theme", dialog, "Light").checked).toBe(true);
  } finally {
    await cleanup();
    window.localStorage.clear();
    applyAccentPreference("gold");
    applyFoilPreference("full");
    applyThemePreference("dark");
  }
});

it("starts new decks with the saved default format and restores Cards and decks defaults", async () => {
  window.localStorage.clear();
  try {
    const { dialog, cleanup } = await openSettingsAt("cards-and-decks");
    try {
      expect(document.getElementById("settings-nav-cards-and-decks-description")?.textContent).toBe(
        "New decks, languages and combo check",
      );
      const rows = [...dialog.querySelectorAll<HTMLElement>(".settings-row")];
      expect(rows.map((row) => row.querySelector(".settings-row__title")?.textContent)).toEqual([
        "New decks start as",
        "Show cards in other languages",
        "Check decks for combos",
        "Restore defaults",
      ]);
      const formatRow = rowNamed(dialog, "New decks start as");
      expect(formatRow.querySelector(".settings-row__description")?.textContent).toBe(
        "The format already chosen when you make a new deck. You can still change it for each deck.",
      );
      expect(
        [...formatRow.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((radio) => [
          radio.value,
          radio.parentElement?.textContent,
        ]),
      ).toEqual([
        ["commander-paper-multiplayer", "Commander"],
        ["modern-paper", "Modern"],
        ["no-format", "No format"],
      ]);
      expect(formatRow.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value).toBe(
        "commander-paper-multiplayer",
      );
      const restore = restoreButton(dialog);
      expect(restore.getAttribute("aria-disabled")).toBe("true");
      expect(rowNamed(dialog, "Restore defaults").querySelector('[role="status"]')).toBeNull();
      await act(async () => radioNamed("New decks start as", dialog, "Modern").click());
      expect(readDeckFormatPreference()).toBe("modern-paper");
      await act(async () => switchNamed(dialog, "Show cards in other languages").click());
      expect(readPrintingLanguagePreference()).toBe(true);
      await act(async () => switchNamed(dialog, "Check decks for combos").click());
      expect(readSpellbookRefreshPreference()).toBe(false);
      expect(restore.getAttribute("aria-disabled")).toBeNull();
      restore.focus();
      await act(async () => restore.click());
      expect(readDeckFormatPreference()).toBe("commander-paper-multiplayer");
      expect(readPrintingLanguagePreference()).toBe(false);
      expect(readSpellbookRefreshPreference()).toBe(true);
      expect(radioNamed("New decks start as", dialog, "Commander").checked).toBe(true);
      expect(switchNamed(dialog, "Show cards in other languages").checked).toBe(false);
      expect(switchNamed(dialog, "Check decks for combos").checked).toBe(true);
      expect(restore.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(restore);
      const row = rowNamed(dialog, "Restore defaults");
      const status = row.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent).toBe("Defaults restored.");
      expect(status?.parentElement).toBe(restore.parentElement);
      await act(async () => switchNamed(dialog, "Check decks for combos").click());
      expect(row.querySelector('[role="status"]')).toBeNull();
      expect(restore.getAttribute("aria-disabled")).toBeNull();
    } finally {
      await cleanup();
    }
  } finally {
    window.localStorage.clear();
  }
});
