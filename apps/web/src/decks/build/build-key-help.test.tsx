// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { cardKeyCommand } from "./build-key-help.js";

function press(key: string, target: Element, extra: Partial<Parameters<typeof cardKeyCommand>[0]> = {}) {
  return cardKeyCommand({
    key,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    target,
    ...extra,
  });
}

describe("cardKeyCommand", () => {
  it("maps keys on a focused card and ignores everything else", () => {
    document.body.innerHTML = `<div data-entry-id="e1"><button id="b">x</button></div><input id="i" /><button id="plain">y</button>`;
    const button = document.getElementById("b")!;
    expect(press("+", button)).toEqual({ command: "increase", entryId: "e1" });
    expect(press("-", button)?.command).toBe("decrease");
    expect(press("R", button)?.command).toBe("remove");
    expect(press("?", button)?.command).toBe("help");
    expect(press("+", document.getElementById("i")!)).toBeUndefined();
    expect(press("+", document.getElementById("plain")!)).toBeUndefined();
    expect(press("+", button, { ctrlKey: true })).toBeUndefined();
    expect(press("+", button, { repeat: true })).toBeUndefined();
    expect(press("+", button, { isComposing: true })).toBeUndefined();
    document.body.insertAdjacentHTML("beforeend", `<div role="dialog" aria-modal="true"></div>`);
    expect(press("+", button)).toBeUndefined();
  });
});
