// @vitest-environment happy-dom
import type { DeckDocument, DeckEntry } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckEditBuffer, type DeckSaveSnapshot } from "./edit-buffer.js";
import { useDeckSession } from "./use-deck-session.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const base = { deckId, version: { versionId: "v1", revision: 1, entries: [], tokens: [] } } as unknown as DeckDocument;
const added = [{ entryId: "e1" }] as unknown as DeckEntry[];

let container: HTMLDivElement;
let root: Root;
let session: ReturnType<typeof useDeckSession>;
let closeHandler: (() => Promise<boolean | "unsaved">) | undefined;
const decide = () => closeHandler!();
const stop = vi.fn();
// The desktop shell keeps one close decision and its stop clears only that same handler (preload.ts).
const onCloseRequest = vi.fn((fn: () => Promise<boolean | "unsaved">) => {
  closeHandler = fn;
  return () => {
    stop();
    if (closeHandler === fn) closeHandler = undefined;
  };
});

function Harness() {
  session = useDeckSession({ deckId, writeToken: "t" } as Parameters<typeof useDeckSession>[0]);
  return null;
}

function buffer(save: (snapshot: DeckSaveSnapshot) => Promise<DeckSaveSnapshot>, onError = vi.fn()) {
  const made = new DeckEditBuffer(
    { document: base },
    async (_base, entries) => save({ document: { ...base, version: { ...base.version, entries } } as DeckDocument }),
    () => undefined,
    onError,
  );
  session.buffers.current.set(deckId, made);
  return made;
}

beforeEach(async () => {
  closeHandler = undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 500 })),
  );
  (window as unknown as { archiveShell: unknown }).archiveShell = { onCloseRequest };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as unknown as { archiveShell?: unknown }).archiveShell;
  vi.unstubAllGlobals();
  stop.mockClear();
  onCloseRequest.mockClear();
});

describe("desktop Close decision of the deck session (#1682)", () => {
  it("registers once with the shell and unregisters on unmount", async () => {
    expect(onCloseRequest).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    expect(stop).toHaveBeenCalledOnce();
    root = createRoot(container);
  });

  it("a clean deck may close", async () => {
    await expect(decide()).resolves.toBe(true);
    expect(session.message).not.toMatch(/window stayed open/);
  });

  it("a pending autosave is written first, then the window may close", async () => {
    const save = vi.fn(async (saved: DeckSaveSnapshot) => saved);
    const pending = buffer(save);
    pending.edit(added);
    await expect(decide()).resolves.toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(pending.pending).toBe(false);
  });

  it("a failed autosave resolves unsaved, keeps the window open and says why", async () => {
    const onError = vi.fn();
    const pending = buffer(async () => Promise.reject(new Error("write refused")), onError);
    pending.edit(added);
    let result: boolean | "unsaved" | undefined;
    await act(async () => void (result = await decide()));
    expect(result).toBe("unsaved");
    expect(onError).toHaveBeenCalledOnce();
    expect(pending.unsaved).toBe(true);
    expect(session.message).toMatch(/window stayed open/);
    // Close again: the failed edits are still there, so it still reports unsaved.
    await act(async () => void (result = await decide()));
    expect(result).toBe("unsaved");
  });

  it("unmount with a slow final flush holds a close request until it settles, then answers true", async () => {
    const gate = Promise.withResolvers<void>();
    const pending = buffer(async (saved) => {
      await gate.promise;
      return saved;
    });
    pending.edit(added);
    await act(async () => root.unmount());
    const closing = decide();
    let settled: boolean | "unsaved" | undefined;
    void closing.then((value) => (settled = value));
    await act(async () => undefined);
    expect(settled).toBeUndefined();
    gate.resolve();
    await expect(closing).resolves.toBe(true);
    expect(pending.unsaved).toBe(false);
  });

  it("unmount with a failed final flush holds a close request until it settles, then answers unsaved", async () => {
    const gate = Promise.withResolvers<void>();
    const pending = buffer(async () => {
      await gate.promise;
      throw new Error("write refused");
    });
    pending.edit(added);
    await act(async () => root.unmount());
    const closing = decide();
    let settled: boolean | "unsaved" | undefined;
    void closing.then((value) => (settled = value));
    await act(async () => undefined);
    expect(settled).toBeUndefined();
    gate.resolve();
    await expect(closing).resolves.toBe("unsaved");
    expect(pending.unsaved).toBe(true);
  });

  describe("autosave close wait (#1682)", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("a save that never settles resolves unsaved after 10 seconds, not before", async () => {
      vi.useFakeTimers();
      const pending = buffer(() => new Promise<DeckSaveSnapshot>(() => undefined));
      pending.edit(added);
      let result: boolean | "unsaved" | undefined;
      void decide().then((value) => (result = value));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_999);
      });
      expect(result).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result).toBe("unsaved");
      expect(session.message).toMatch(/window stayed open/);
    });

    it("a failed save resolves unsaved and sets the message", async () => {
      vi.useFakeTimers();
      const onError = vi.fn();
      const pending = buffer(async () => Promise.reject(new Error("write refused")), onError);
      pending.edit(added);
      let result: boolean | "unsaved" | undefined;
      await act(async () => {
        void decide().then((value) => (result = value));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result).toBe("unsaved");
      expect(onError).toHaveBeenCalledOnce();
      expect(session.message).toMatch(/window stayed open/);
    });

    it("a save finishing at 5 seconds resolves true", async () => {
      vi.useFakeTimers();
      const pending = buffer(async (saved) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
        return saved;
      });
      pending.edit(added);
      let result: boolean | "unsaved" | undefined;
      void decide().then((value) => (result = value));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_999);
      });
      expect(result).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result).toBe(true);
      expect(pending.unsaved).toBe(false);
    });

    it("the unmount handler resolves unsaved for a save that never settles", async () => {
      vi.useFakeTimers();
      const pending = buffer(() => new Promise<DeckSaveSnapshot>(() => undefined));
      pending.edit(added);
      await act(async () => root.unmount());
      // The handler outlives the wait: a Close long after leaving still asks instead of dropping the edit.
      await vi.advanceTimersByTimeAsync(60_000);
      let result: boolean | "unsaved" | undefined;
      void decide().then((value) => (result = value));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_999);
      });
      expect(result).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result).toBe("unsaved");
      root = createRoot(container);
    });
  });

  it("a remounted session answers with its own handler; the old release never removes it", async () => {
    const gate = Promise.withResolvers<void>();
    const pending = buffer(async (saved) => {
      await gate.promise;
      return saved;
    });
    pending.edit(added);
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
    expect(onCloseRequest).toHaveBeenCalledTimes(3);
    await expect(decide()).resolves.toBe(true);
    expect(stop).not.toHaveBeenCalled();
    gate.resolve();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(stop).toHaveBeenCalledOnce();
    await expect(decide()).resolves.toBe(true);
  });

  describe("an unsaved Build draft", () => {
    const startDraft = async () => {
      const draft = buffer(async (saved) => saved);
      draft.manual = true;
      draft.edit(added);
      await act(async () => {
        session.setBuildMode(true);
        session.setSaveState("unsaved");
      });
      return draft;
    };

    it("asks the existing leave decision and writes nothing by itself", async () => {
      const draft = await startDraft();
      let result: boolean | "unsaved" | undefined;
      void decide().then((value) => (result = value));
      await act(async () => undefined);
      expect(session.leaveAction).toBeTypeOf("function");
      expect(result).toBeUndefined();
      expect(draft.unsaved).toBe(true);
    });

    it("Save or Leave without saving approve it", async () => {
      await startDraft();
      let result: boolean | "unsaved" | undefined;
      void decide().then((value) => (result = value));
      await act(async () => undefined);
      const approve = session.leaveAction;
      await act(async () => {
        session.setLeaveAction(null);
        approve?.();
      });
      expect(result).toBe(true);
    });

    it("Keep editing, or a failed Save that closes the decision, keeps the window open", async () => {
      await startDraft();
      let result: boolean | "unsaved" | undefined;
      void decide().then((value) => (result = value));
      await act(async () => undefined);
      await act(async () => session.setLeaveAction(null));
      expect(result).toBe(false);
      // The next Close asks again.
      void decide().then((value) => (result = value));
      await act(async () => undefined);
      expect(session.leaveAction).toBeTypeOf("function");
    });

    it("a repeated Close joins the open decision instead of stacking another", async () => {
      await startDraft();
      const first = decide();
      await act(async () => undefined);
      const open = session.leaveAction;
      const second = decide();
      await act(async () => undefined);
      expect(session.leaveAction).toBe(open);
      await act(async () => session.setLeaveAction(null));
      await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    });

    it("another leave decision already on screen holds the window open", async () => {
      await act(async () => session.setLeaveAction(() => () => undefined));
      await expect(decide()).resolves.toBe(false);
    });

    it("closing the screen while the decision is open keeps the window open", async () => {
      await startDraft();
      const open = decide();
      await act(async () => undefined);
      await act(async () => root.unmount());
      await expect(open).resolves.toBe(false);
      root = createRoot(container);
    });
  });
});
