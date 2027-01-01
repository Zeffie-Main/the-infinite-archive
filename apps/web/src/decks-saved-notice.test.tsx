// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeckSaveState } from "./decks/edit-buffer.js";
import { DeckValidationSummary } from "./decks/validation.js";
import { useSavedNotice } from "./decks.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckIds = ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002"];
const versionIds = ["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"];

function Harness() {
  const [saveState, setSaveState] = useState<DeckSaveState>("idle");
  const [deck, setDeck] = useState(0);
  const savedNotice = useSavedNotice(saveState, deckIds[deck]!);
  return (
    <>
      {(["waiting", "saving", "failed", "idle"] as const).map((state) => (
        <button key={state} type="button" onClick={() => setSaveState(state)}>
          {state}
        </button>
      ))}
      <button type="button" onClick={() => setDeck(1)}>
        next deck
      </button>
      <DeckValidationSummary
        entries={[]}
        deckId={deckIds[deck]!}
        versionId={versionIds[deck]!}
        revision={1}
        playableQuantity={0}
        reportTarget={null}
        savedNotice={savedNotice}
      />
    </>
  );
}

describe("saved notice", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 500 })),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  const click = (label: string) =>
    act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === label)
        ?.click(),
    );
  const notice = () => {
    const state = container.querySelector(".deck-save-state:not(.deck-save-state--announcer)");
    return state?.textContent?.includes("All changes saved") ? "All changes saved" : "";
  };

  it("clears on a new save attempt and returns only after a save completes", async () => {
    await click("saving");
    expect(notice()).toBe("");
    await click("idle");
    expect(notice()).toBe("All changes saved");
    await click("waiting");
    expect(notice()).toBe("");
    await click("failed");
    expect(notice()).toBe("");
    await click("saving");
    expect(notice()).toBe("");
    await click("idle");
    expect(notice()).toBe("All changes saved");
  });

  it("hides after four seconds and when another deck opens", async () => {
    vi.useFakeTimers();
    await click("saving");
    await click("idle");
    expect(notice()).toBe("All changes saved");
    await act(async () => vi.advanceTimersByTime(4000));
    expect(notice()).toBe("");
    await click("saving");
    await click("idle");
    expect(notice()).toBe("All changes saved");
    await click("next deck");
    expect(notice()).toBe("");
  });
});
