// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askBeforeLeaving, hashChangeVetoed } from "../../navigation.js";
import type { DeckWorkspace } from "../use-deck-workspace.js";
import { BuildLeaveGuard, BuildSaveButton } from "./build-save.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
let container: HTMLDivElement;
let root: Root;
let leaveAction: (() => void) | null;
// Stands in for the shell, which asks the guard before it routes.
const shell = (event: HashChangeEvent) => void hashChangeVetoed(event);
const setLeaveAction = vi.fn((action: (() => void) | null) => {
  leaveAction = action;
});
const saveDraft = vi.fn(async () => true);
const discardUnsavedEdits = vi.fn();
const extras: HTMLElement[] = [];
/** Adds real DOM markup outside the React root for shortcut-guard checks. */
const extra = (tag: "dialog" | "section", attributes: Record<string, string>) => {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  document.body.append(element);
  extras.push(element);
  return element;
};
const pressCtrlS = async () => {
  const press = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => void document.dispatchEvent(press));
  return press;
};

function workspace(patch: Record<string, unknown> = {}) {
  const w = {
    deckId,
    saveState: "unsaved",
    draftUnsaved: true,
    constructionBusy: false,
    leaveAction,
    setLeaveAction,
    saveDraft,
    discardUnsavedEdits,
    guardLeave: (action: () => void) => (w.draftUnsaved ? setLeaveAction(action) : action()),
    ...patch,
  };
  return w as unknown as DeckWorkspace;
}
const render = (patch?: Record<string, unknown>) =>
  act(async () =>
    root.render(
      <>
        <BuildSaveButton workspace={workspace(patch)} />
        <BuildLeaveGuard workspace={workspace(patch)} />
      </>,
    ),
  );
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === name);
const dialogButton = (name: string) => button(name, document.querySelector("dialog") ?? document);

beforeEach(async () => {
  leaveAction = null;
  setLeaveAction.mockClear();
  saveDraft.mockReset().mockResolvedValue(true);
  discardUnsavedEdits.mockClear();
  window.location.hash = `#decks/${deckId}`;
  // Let the previous test's queued hashchange events drain before mounting a guard.
  await new Promise((resolve) => setTimeout(resolve, 20));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  window.addEventListener("hashchange", shell);
});
afterEach(async () => {
  window.removeEventListener("hashchange", shell);
  await act(async () => root.unmount());
  container.remove();
  for (const item of extras.splice(0)) item.remove();
});

describe("Build Save button", () => {
  it("is enabled only while the draft is unsaved or failed, and saves on click and Ctrl+S", async () => {
    await render({ saveState: "idle", draftUnsaved: false });
    expect(button("Save")?.getAttribute("aria-disabled")).toBe("true");
    await render();
    expect(button("Save")?.getAttribute("aria-disabled")).toBe("false");
    await act(async () => button("Save")?.click());
    expect(saveDraft).toHaveBeenCalledTimes(1);
    const press = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => void document.dispatchEvent(press));
    expect(press.defaultPrevented).toBe(true);
    expect(saveDraft).toHaveBeenCalledTimes(2);
  });
  it("does not save on Ctrl+S when the draft is clean", async () => {
    await render({ saveState: "idle", draftUnsaved: false });
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true })));
    expect(saveDraft).not.toHaveBeenCalled();
  });
  it("blocks Ctrl+S behind an open Build decision dialog", async () => {
    await render();
    extra("dialog", { class: "sheet build-leave-dialog", open: "" });
    const press = await pressCtrlS();
    expect(press.defaultPrevented).toBe(true);
    expect(saveDraft).not.toHaveBeenCalled();
  });
  it("blocks Ctrl+S behind Help while open and saves once Help closes", async () => {
    await render();
    const help = extra("dialog", { class: "sheet build-key-help", open: "" });
    const blocked = await pressCtrlS();
    expect(blocked.defaultPrevented).toBe(true);
    expect(saveDraft).not.toHaveBeenCalled();
    help.remove();
    const allowed = await pressCtrlS();
    expect(allowed.defaultPrevented).toBe(true);
    expect(saveDraft).toHaveBeenCalledTimes(1);
  });
  it("blocks Ctrl+S behind open Settings while the closed overlay stays mounted", async () => {
    await render();
    const settings = extra("dialog", {
      id: "settings-overlay",
      class: "settings-overlay",
      role: "dialog",
    });
    await pressCtrlS();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    settings.setAttribute("open", "");
    const blocked = await pressCtrlS();
    expect(blocked.defaultPrevented).toBe(true);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    settings.removeAttribute("open");
    await pressCtrlS();
    expect(saveDraft).toHaveBeenCalledTimes(2);
  });
  it("blocks Ctrl+S behind the printing quantity picker but still saves from the open card detail after it closes", async () => {
    await render();
    const preview = extra("dialog", { class: "sheet card-view", open: "" });
    const picker = extra("section", { class: "deck-printing-sheet", role: "dialog", "aria-modal": "true" });
    const blocked = await pressCtrlS();
    expect(blocked.defaultPrevented).toBe(true);
    expect(saveDraft).not.toHaveBeenCalled();
    picker.remove();
    expect(preview.getAttribute("open")).toBe("");
    const allowed = await pressCtrlS();
    expect(allowed.defaultPrevented).toBe(true);
    expect(saveDraft).toHaveBeenCalledTimes(1);
  });
});

describe("Build leave prompt", () => {
  it("asks nothing for a clean draft and shows no dialog until a leave is requested", async () => {
    const action = vi.fn();
    workspace({ draftUnsaved: false }).guardLeave(action);
    expect(action).toHaveBeenCalledTimes(1);
    await render({ draftUnsaved: false });
    expect(document.querySelector("dialog")).toBeNull();
  });
  it("Keep editing closes the dialog and does not leave", async () => {
    const action = vi.fn();
    leaveAction = action;
    await render();
    await act(async () => dialogButton("Keep editing")?.click());
    expect(setLeaveAction).toHaveBeenLastCalledWith(null);
    expect(action).not.toHaveBeenCalled();
    expect(discardUnsavedEdits).not.toHaveBeenCalled();
  });
  it("Leave without saving discards the draft, then leaves", async () => {
    const action = vi.fn();
    leaveAction = action;
    await render();
    await act(async () => dialogButton("Leave without saving")?.click());
    expect(discardUnsavedEdits).toHaveBeenCalledTimes(1);
    expect(saveDraft).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
  });
  it("Save writes the draft, then leaves", async () => {
    const action = vi.fn();
    leaveAction = action;
    await render();
    await act(async () => dialogButton("Save")?.click());
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(1);
  });
  it("lists Leave without saving, Save, Keep editing in that order", async () => {
    leaveAction = vi.fn();
    await render();
    const names = [...document.querySelectorAll("dialog button")].map((item) => item.textContent);
    expect(names).toEqual(["Leave without saving", "Save", "Keep editing"]);
    expect(document.activeElement?.textContent).toBe("Keep editing");
  });

  it("a failed Save keeps the draft and the user on the deck", async () => {
    const action = vi.fn();
    leaveAction = action;
    saveDraft.mockResolvedValue(false);
    await render();
    await act(async () => dialogButton("Save")?.click());
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
    expect(discardUnsavedEdits).not.toHaveBeenCalled();
    expect(setLeaveAction).toHaveBeenLastCalledWith(null);
  });
  it("other navigation with a dirty draft puts the address back and asks", async () => {
    await render();
    const from = window.location.href;
    window.location.hash = "#wishlist";
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(window.location.href).toBe(from);
    expect(setLeaveAction).toHaveBeenCalledTimes(1);
    // Leaving runs the held navigation.
    leaveAction?.();
    expect(window.location.hash).toBe("#wishlist");
  });
  it("several links before the answer return to the first address and ask once", async () => {
    await render();
    const from = window.location.href;
    window.location.hash = "#wishlist";
    window.location.hash = "#cards";
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(window.location.href).toBe(from);
    expect(setLeaveAction).toHaveBeenCalledTimes(1);
    leaveAction?.();
    expect(window.location.hash).toBe("#wishlist");
  });
  it("tells the shell to hold its route for a dirty leave and to follow a clean one", async () => {
    await render();
    const hold = (hash: string) =>
      hashChangeVetoed({
        oldURL: window.location.href,
        newURL: new URL(hash, window.location.href).href,
      } as HashChangeEvent);
    expect(hold("#wishlist")).toBe(true);
    await render({ draftUnsaved: false });
    expect(hold("#wishlist")).toBe(false);
  });
  it("navigation inside the same deck, or with a clean draft, is not interrupted", async () => {
    await render();
    window.location.hash = `#decks/${deckId}/printing/50000000-0000-4000-8000-000000000001`;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(setLeaveAction).not.toHaveBeenCalled();
    await render({ draftUnsaved: false });
    window.location.hash = "#wishlist";
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(setLeaveAction).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#wishlist");
  });
  it("asks before a link that is not a hash change, such as the brand, and stays silent when clean", async () => {
    await render();
    const action = vi.fn();
    expect(askBeforeLeaving(action)).toBe(true);
    expect(action).not.toHaveBeenCalled();
    leaveAction?.();
    expect(action).toHaveBeenCalledTimes(1);
    await render({ draftUnsaved: false });
    expect(askBeforeLeaving(action)).toBe(false);
  });
  it("lets the Settings overlay open over a dirty draft without asking", async () => {
    await render();
    const event = { oldURL: window.location.href, newURL: new URL("#settings/backups", window.location.href).href };
    expect(hashChangeVetoed(event as HashChangeEvent)).toBe(false);
    expect(setLeaveAction).not.toHaveBeenCalled();
  });
  it("keeps Keep editing usable and focused while a save hangs, closes the dialog and does not leave", async () => {
    const action = vi.fn();
    leaveAction = action;
    saveDraft.mockImplementation(() => new Promise<boolean>(() => {}));
    await render();
    dialogButton("Save")?.focus();
    await act(async () => dialogButton("Save")?.click());
    expect(dialogButton("Leave without saving")?.disabled).toBe(true);
    expect(dialogButton("Saving…")?.disabled).toBe(true);
    expect(dialogButton("Keep editing")?.disabled).toBe(false);
    expect(document.activeElement?.textContent).toBe("Keep editing");
    await act(async () => dialogButton("Keep editing")?.click());
    expect(setLeaveAction).toHaveBeenLastCalledWith(null);
    expect(action).not.toHaveBeenCalled();
    await render();
    expect(document.querySelector("dialog")).toBeNull();
  });
  it("does not leave when a save finishes true after Keep editing", async () => {
    const action = vi.fn();
    leaveAction = action;
    let resolveSave: (saved: boolean) => void = () => {};
    saveDraft.mockImplementation(() => new Promise<boolean>((resolve) => (resolveSave = resolve)));
    await render();
    await act(async () => dialogButton("Save")?.click());
    await act(async () => dialogButton("Keep editing")?.click());
    await render();
    expect(document.querySelector("dialog")).toBeNull();
    setLeaveAction.mockClear();
    await act(async () => resolveSave(true));
    expect(action).not.toHaveBeenCalled();
    expect(setLeaveAction).not.toHaveBeenCalled();
  });
  it("keeps a second leave dialog open and enabled when the abandoned save answers late", async () => {
    const first = vi.fn();
    const second = vi.fn();
    leaveAction = first;
    let resolveSave: (saved: boolean) => void = () => {};
    saveDraft.mockImplementation(() => new Promise<boolean>((resolve) => (resolveSave = resolve)));
    await render();
    await act(async () => dialogButton("Save")?.click());
    await act(async () => dialogButton("Keep editing")?.click());
    await render();
    expect(document.querySelector("dialog")).toBeNull();
    leaveAction = second;
    await render();
    expect(dialogButton("Leave without saving")?.disabled).toBe(false);
    expect(dialogButton("Save")?.disabled).toBe(false);
    expect(dialogButton("Keep editing")?.disabled).toBe(false);
    setLeaveAction.mockClear();
    await act(async () => resolveSave(true));
    expect(document.querySelector("dialog")).not.toBeNull();
    expect(dialogButton("Save")?.disabled).toBe(false);
    expect(dialogButton("Leave without saving")?.disabled).toBe(false);
    expect(dialogButton("Keep editing")?.disabled).toBe(false);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(setLeaveAction).not.toHaveBeenCalled();
  });
});

// A stand-in for window.navigation: history entries with identity, so repeated URLs stay distinct.
describe("Build leave prompt with the Navigation API", () => {
  let entries: { key: string; url: string }[];
  let index: number;
  let listeners: (() => void)[];
  const traverseTo = vi.fn((key: string) => {
    index = entries.findIndex((entry) => entry.key === key);
    for (const listener of listeners) listener();
    return { committed: Promise.resolve(), finished: Promise.resolve() };
  });
  const base = () => window.location.href.split("#")[0];
  const at = (hash: string, key: string) => ({ key, url: `${base()}${hash}` });
  const arrive = (hash: string, key: string) => {
    const old = entries[index]?.url ?? "";
    entries = [...entries.slice(0, index + 1), at(hash, key)];
    index = entries.length - 1;
    for (const listener of listeners) listener();
    return { oldURL: old, newURL: entries[index]?.url ?? "" } as HashChangeEvent;
  };
  const back = () => {
    const old = entries[index]?.url ?? "";
    index -= 1;
    for (const listener of listeners) listener();
    return { oldURL: old, newURL: entries[index]?.url ?? "" } as HashChangeEvent;
  };
  const key = () => entries[index]?.key;
  beforeEach(() => {
    listeners = [];
    traverseTo.mockClear();
    entries = [at("#home", "home"), at(`#decks/${deckId}`, "deck")];
    index = 1;
    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: {
        get currentEntry() {
          return entries[index];
        },
        entries: () => entries,
        traverseTo,
        addEventListener: (_: string, listener: () => void) => listeners.push(listener),
        removeEventListener: (_: string, listener: () => void) => {
          listeners = listeners.filter((item) => item !== listener);
        },
      },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(window, "navigation");
  });

  it("Back with a dirty draft returns to the deck entry; Save then retraces Back so Forward still reaches the deck", async () => {
    await render();
    expect(hashChangeVetoed(back())).toBe(true);
    expect(traverseTo).toHaveBeenLastCalledWith("deck");
    expect(key()).toBe("deck");
    expect(setLeaveAction).toHaveBeenCalledTimes(1);
    leaveAction?.();
    expect(traverseTo).toHaveBeenLastCalledWith("home");
    expect(key()).toBe("home");
    // No hash was pushed after Back: the deck entry is still ahead of Home.
    expect(entries.map((entry) => entry.key)).toEqual(["home", "deck"]);
  });
  it("a repeated address picks the entry the user was on, not the nearest copy of its URL", async () => {
    entries = [at(`#decks/${deckId}`, "deck-old"), at("#home", "home"), at(`#decks/${deckId}`, "deck")];
    index = 2;
    await render();
    expect(hashChangeVetoed(arrive("#home", "home-2"))).toBe(true);
    expect(traverseTo).toHaveBeenLastCalledWith("deck");
    leaveAction?.();
    expect(traverseTo).toHaveBeenLastCalledWith("home-2");
  });
  it("another Back while the dialog is open returns to the deck and keeps the first decision", async () => {
    await render();
    expect(hashChangeVetoed(back())).toBe(true);
    traverseTo.mockClear();
    index = 0;
    expect(hashChangeVetoed({ oldURL: entries[1]?.url, newURL: entries[0]?.url } as HashChangeEvent)).toBe(true);
    expect(traverseTo).toHaveBeenLastCalledWith("deck");
    expect(setLeaveAction).toHaveBeenCalledTimes(1);
  });
  it("Keep editing drops the pending leave, so the next link asks again", async () => {
    await render();
    hashChangeVetoed(back());
    await render();
    await act(async () => dialogButton("Keep editing")?.click());
    await render();
    hashChangeVetoed(back());
    expect(setLeaveAction.mock.calls.filter(([action]) => action).length).toBe(2);
  });
  it("settling on a Settings entry over a dirty deck lets a later link leave it from there", async () => {
    await render();
    arrive("#settings", "settings");
    expect(hashChangeVetoed({ oldURL: entries[1]?.url, newURL: entries[2]?.url } as HashChangeEvent)).toBe(false);
    expect(hashChangeVetoed(arrive("#wishlist", "wishlist"))).toBe(true);
    expect(traverseTo).toHaveBeenLastCalledWith("settings");
  });
});
