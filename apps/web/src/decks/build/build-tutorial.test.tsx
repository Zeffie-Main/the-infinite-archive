// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeBuildTutorialPreference } from "../../build-tutorial-preference.js";
import { type BuildTutorialProgress, useBuildTutorial } from "./build-tutorial.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const key = "mtg-tool.build-tutorial.v1";

function progress(patch: Partial<BuildTutorialProgress> = {}): BuildTutorialProgress {
  return {
    commanderFormat: true,
    hasCommander: false,
    hasMainboardCard: false,
    saved: true,
    deckSize: 0,
    ...patch,
  };
}

function Harness({ value, strict }: { value: BuildTutorialProgress; strict?: boolean }) {
  const tutorial = useBuildTutorial(value);
  const tree = (
    <div>
      <div className="build-bar">{tutorial.button}</div>
      {tutorial.reminder}
      {tutorial.overlay}
    </div>
  );
  return strict ? <StrictMode>{tree}</StrictMode> : tree;
}

let container: HTMLDivElement;
let root: Root;

const button = (name: string, within: ParentNode = container) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === name);
const dialog = () => container.querySelector("dialog");
const panel = () => container.querySelector<HTMLElement>('[role="region"][aria-label="Tutorial"]');
const tutorialButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Tutorial"]');
const reminder = () => container.querySelector<HTMLElement>(".build-tutorial-reminder");
const heading = () => panel()?.querySelector<HTMLElement>("h3");
const statusLine = () => panel()?.querySelector<HTMLElement>('[role="status"]');

const mount = async (value = progress(), strict = false) =>
  act(async () => root.render(<Harness value={value} strict={strict} />));
const unmount = async () => act(async () => root.render(null));
const click = async (element: HTMLButtonElement | null | undefined) => {
  if (!element) throw new Error("button missing");
  await act(async () => element.click());
};
const next = () => click(button("Next", panel() ?? container));
const back = () => click(button("Back", panel() ?? container));

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await unmount();
  container.remove();
  document.documentElement.removeAttribute("data-tutorial-step");
  vi.restoreAllMocks();
  window.localStorage.clear();
  writeBuildTutorialPreference("done");
  window.localStorage.clear();
});

describe("Build tutorial first visit and reminder", () => {
  it("shows the offer window on the first visit", async () => {
    await mount();
    expect(dialog()?.textContent).toContain("New to deck building?");
    expect(dialog()?.textContent).toContain(
      "A short guide shows you how to build a Commander deck, one step at a time, right here in Build mode.",
    );
    expect(button("Start tutorial", dialog() ?? container)?.className).toContain("sheet-primary");
    expect(button("Close", dialog() ?? container)?.className).toContain("secondary-button");
  });

  it("reminds once after Close, even under StrictMode, then shows nothing on the third visit", async () => {
    await mount();
    await click(button("Close", dialog() ?? container));
    expect(dialog()).toBeNull();
    expect(window.localStorage.getItem(key)).toBe("closed");

    await unmount();
    await mount(progress(), true);
    expect(reminder()?.textContent).toContain("You can start the tutorial any time with the Tutorial button.");
    expect(button("Got it", reminder() ?? container)).not.toBeNull();
    expect(window.localStorage.getItem(key)).toBe("done");

    await unmount();
    await mount(progress(), true);
    expect(dialog()).toBeNull();
    expect(reminder()).toBeNull();
    expect(panel()).toBeNull();
  });

  it("hides the reminder line when Got it is pressed and keeps it gone", async () => {
    window.localStorage.setItem(key, "closed");
    await mount();
    expect(reminder()).not.toBeNull();
    await click(button("Got it", reminder() ?? container));
    expect(reminder()).toBeNull();
    await unmount();
    await mount();
    expect(reminder()).toBeNull();
  });

  it("scrolls to the top only for steps whose control scrolls away with the page", async () => {
    await mount();
    await click(button("Start tutorial", dialog() ?? container));
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    const calls: number[] = [];
    for (let step = 2; step <= 7; step += 1) {
      await next();
      calls.push(scrollTo.mock.calls.length);
    }
    expect(calls).toEqual([1, 1, 1, 1, 2, 3]);
  });

  it("Start tutorial opens step 1 and later visits show nothing", async () => {
    await mount();
    await click(button("Start tutorial", dialog() ?? container));
    expect(dialog()).toBeNull();
    expect(window.localStorage.getItem(key)).toBe("done");
    expect(panel()).not.toBeNull();
    expect(panel()?.textContent).toContain("Step 1 of 7");
    expect(heading()?.textContent).toBe("A Commander deck in short");
    expect(document.activeElement).toBe(heading());

    await unmount();
    await mount();
    expect(dialog()).toBeNull();
    expect(reminder()).toBeNull();
    expect(panel()).toBeNull();
  });

  it("treats a corrupt stored value as the first visit", async () => {
    window.localStorage.setItem(key, "bogus");
    await mount();
    expect(dialog()).not.toBeNull();
    await click(button("Close", dialog() ?? container));
    await unmount();
    await mount();
    expect(reminder()).not.toBeNull();
  });

  it("shows the window with throwing storage and does not bring it back after Close in the same run", async () => {
    const getItem = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await mount();
    expect(dialog()).not.toBeNull();
    await click(button("Close", dialog() ?? container));
    expect(dialog()).toBeNull();

    await unmount();
    await mount();
    expect(reminder()).not.toBeNull();
    expect(dialog()).toBeNull();

    await unmount();
    await mount();
    expect(dialog()).toBeNull();
    expect(reminder()).toBeNull();
    getItem.mockRestore();
    setItem.mockRestore();
  });

  it("skips the window and reminder for a no-format deck but keeps the Tutorial button working", async () => {
    window.localStorage.setItem(key, "closed");
    await mount(progress({ commanderFormat: false }));
    expect(dialog()).toBeNull();
    expect(reminder()).toBeNull();
    expect(tutorialButton()).not.toBeNull();
    expect(window.localStorage.getItem(key)).toBe("closed");

    await click(tutorialButton());
    expect(panel()?.textContent).toContain("Step 1 of 7");
    expect(window.localStorage.getItem(key)).toBe("done");
  });
});

describe("Build tutorial guide", () => {
  it("walks Next, Back and Finish, moving focus to each heading and back to the Tutorial button", async () => {
    await mount(progress({ commanderFormat: false }));
    const trigger = tutorialButton();
    expect(trigger?.getAttribute("aria-pressed")).toBe("false");
    await click(trigger);
    expect(trigger?.getAttribute("aria-pressed")).toBe("true");
    expect(heading()?.textContent).toBe("A Commander deck in short");
    expect(document.activeElement).toBe(heading());
    expect(button("Back", panel() ?? container)).toBeUndefined();

    await next();
    expect(panel()?.textContent).toContain("Step 2 of 7");
    expect(heading()?.textContent).toBe("Pick your commander");
    expect(document.activeElement).toBe(heading());

    await back();
    expect(panel()?.textContent).toContain("Step 1 of 7");
    expect(heading()?.textContent).toBe("A Commander deck in short");
    expect(document.activeElement).toBe(heading());

    for (let index = 1; index < 7; index++) await next();
    expect(panel()?.textContent).toContain("Step 7 of 7");
    expect(heading()?.textContent).toBe("See how it plays");
    expect(button("Next", panel() ?? container)).toBeUndefined();
    await click(button("Finish", panel() ?? container));
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger?.getAttribute("aria-pressed")).toBe("false");
  });

  it("ends on Escape inside the panel and End tutorial, but not on Escape elsewhere", async () => {
    await mount(progress({ commanderFormat: false }));
    const trigger = tutorialButton();
    await click(trigger);
    await act(async () => {
      heading()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await click(trigger);
    const outside = document.createElement("div");
    document.body.append(outside);
    await act(async () => {
      outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(panel()).not.toBeNull();
    outside.remove();

    await click(panel()?.querySelector<HTMLButtonElement>('button[aria-label="End tutorial"]'));
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("ticks commander, first card, saved and 100 cards only when done", async () => {
    await mount(
      progress({ commanderFormat: false, hasCommander: false, hasMainboardCard: false, saved: false, deckSize: 0 }),
    );
    await click(tutorialButton());
    await next();
    expect(statusLine()?.textContent).toBe("");
    await mount(
      progress({ commanderFormat: false, hasCommander: true, hasMainboardCard: false, saved: false, deckSize: 0 }),
    );
    expect(statusLine()?.textContent?.trim()).toBe("You have a commander.");
    expect(statusLine()?.querySelector("svg")).not.toBeNull();

    await next();
    expect(statusLine()?.textContent).toBe("");
    await mount(
      progress({ commanderFormat: false, hasCommander: true, hasMainboardCard: true, saved: false, deckSize: 2 }),
    );
    expect(statusLine()?.textContent?.trim()).toBe("You added a card.");

    await next();
    expect(statusLine()?.textContent).toBe("");
    await mount(
      progress({ commanderFormat: false, hasCommander: true, hasMainboardCard: true, saved: true, deckSize: 2 }),
    );
    expect(statusLine()?.textContent?.trim()).toBe("Everything is saved.");

    await next();
    expect(statusLine()?.textContent).toBe("");
    await mount(
      progress({ commanderFormat: false, hasCommander: true, hasMainboardCard: true, saved: true, deckSize: 100 }),
    );
    expect(statusLine()?.textContent?.trim()).toBe("Your deck has 100 cards.");
  });

  it("sets the document marker for the open step and removes it on close and unmount", async () => {
    await mount(progress({ commanderFormat: false }));
    expect(document.documentElement.dataset.tutorialStep).toBeUndefined();
    await click(tutorialButton());
    expect(document.documentElement.dataset.tutorialStep).toBe("intro");
    const ids = ["intro", "commander", "search", "save", "fill", "check", "play"];
    for (const id of ids) {
      expect(document.documentElement.dataset.tutorialStep).toBe(id);
      if (id !== "play") await next();
    }
    await click(button("Finish", panel() ?? container));
    expect(document.documentElement.dataset.tutorialStep).toBeUndefined();
    await click(tutorialButton());
    expect(document.documentElement.dataset.tutorialStep).toBe("intro");
    await unmount();
    expect(document.documentElement.dataset.tutorialStep).toBeUndefined();
  });
});
