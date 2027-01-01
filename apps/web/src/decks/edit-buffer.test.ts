import { type DeckEntry, type DeckToken, deckVersionIdSchema, printingIdSchema } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { document } from "./edit-buffer.fixture.js";
import { DeckEditBuffer, type DeckSaveSnapshot } from "./edit-buffer.js";

const entries = (quantity: number) => document.version.entries.map((entry) => ({ ...entry, quantity }));
function acknowledged(base: DeckSaveSnapshot, desired: DeckEntry[]): DeckSaveSnapshot {
  return {
    ...base,
    document: {
      ...base.document,
      version: {
        ...base.document.version,
        entries: desired,
        revision: base.document.version.revision + 1,
        previousVersionId: base.document.version.versionId,
        versionId: deckVersionIdSchema.parse(
          `20000000-0000-4000-8000-${String(base.document.version.revision + 1).padStart(12, "0")}`,
        ),
      },
    },
  };
}
function setup(
  save = vi.fn(async (base: DeckSaveSnapshot, desired: DeckEntry[], _tokens: DeckToken[]) =>
    acknowledged(base, desired),
  ),
) {
  const publish = vi.fn(),
    error = vi.fn();
  return { save, publish, error, buffer: new DeckEditBuffer({ document }, save, publish, error) };
}
describe("buffered guarded deck saves", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("publishes each click immediately and saves one batch after 400 ms of inactivity", async () => {
    const { buffer, save, publish } = setup();
    for (let quantity = 2; quantity <= 12; quantity++) {
      buffer.edit(entries(quantity));
      expect(buffer.document.version.entries[0]?.quantity).toBe(quantity);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(349);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(buffer.document.version.entries[0]?.quantity).toBe(12);
    expect(buffer.document.version.revision).toBe(2);
    expect(publish).toHaveBeenLastCalledWith(buffer.document, "idle");
  });
  it("caps the debounce wait at two seconds during continuous clicking", async () => {
    const { buffer, save } = setup();
    for (let quantity = 2; quantity <= 21; quantity++) {
      buffer.edit(entries(quantity));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(save).toHaveBeenCalledTimes(1);
    expect(buffer.document.version.entries[0]?.quantity).toBe(21);
  });
  it("retains clicks during a slow save and chains the acknowledged head and catalog review", async () => {
    let resolve!: (snapshot: DeckSaveSnapshot) => void;
    const save = vi.fn(async (base: DeckSaveSnapshot, desired: DeckEntry[]) => {
      if (base.document.version.revision === 1)
        return new Promise<DeckSaveSnapshot>((r) => {
          resolve = r;
        });
      return acknowledged(base, desired);
    });
    const { buffer } = setup(save);
    buffer.edit(entries(2));
    await vi.advanceTimersByTimeAsync(400);
    buffer.edit(entries(3));
    buffer.edit(entries(4));
    await vi.advanceTimersByTimeAsync(1200);
    expect(save).toHaveBeenCalledTimes(1);
    expect(buffer.document.version.entries[0]?.quantity).toBe(4);
    const receipt = {
      ...acknowledged({ document }, entries(2)),
      catalogReview: {
        version: 1,
        storeId: "fixture",
        generationId: "fixture",
        dependencySetId: "a".repeat(64),
        activationSequence: "1",
        referenceEpoch: "2",
        gateRevision: "1",
        sourceSnapshotId: "fixture",
      },
    } as DeckSaveSnapshot;
    resolve(receipt);
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toEqual(receipt);
    expect(buffer.document.version.entries[0]?.quantity).toBe(4);
    expect(buffer.document.version.revision).toBe(3);
  });
  it("flushes before the debounce deadline for navigation", async () => {
    const { buffer, save } = setup();
    buffer.edit(entries(8));
    expect(await buffer.flush()).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(buffer.pending).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(save).toHaveBeenCalledTimes(1);
  });
  it("does not create an empty history entry when plus and minus cancel", async () => {
    const { buffer, save } = setup();
    buffer.edit(entries(2));
    buffer.edit(entries(1));
    expect(await buffer.flush()).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(buffer.pending).toBe(false);
  });
  it("keeps the unsaved edits on failure, reports the error and never replays on its own", async () => {
    let reject!: (error: Error) => void;
    const save = vi.fn(
      async (_base: DeckSaveSnapshot, _desired: DeckEntry[]) =>
        new Promise<DeckSaveSnapshot>((_resolve, r) => {
          reject = r;
        }),
    );
    const { buffer, error, publish } = setup(save);
    buffer.edit(entries(2));
    await vi.advanceTimersByTimeAsync(400);
    buffer.edit(entries(8));
    const flushing = buffer.flush();
    reject(new Error("Conflict"));
    expect(await flushing).toBe(false);
    expect(error).toHaveBeenCalledOnce();
    expect(buffer.document.version.entries[0]?.quantity).toBe(8);
    expect(publish).toHaveBeenLastCalledWith(buffer.document, "failed");
    expect(buffer.pending).toBe(true);
    expect(buffer.hasKept).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(save).toHaveBeenCalledOnce();
    expect(await buffer.flush()).toBe(false);
    expect(() => buffer.edit(entries(9))).toThrow(/Save or discard them before editing again\./);
  });
  it("retry saves the kept edits once against the same base, and a repeat failure keeps them", async () => {
    const save = vi
      .fn(async (base: DeckSaveSnapshot, desired: DeckEntry[]) => acknowledged(base, desired))
      .mockRejectedValueOnce(new Error("Offline"))
      .mockRejectedValueOnce(new Error("Still offline"));
    const { buffer, error } = setup(save);
    buffer.edit(entries(5));
    expect(await buffer.flush()).toBe(false);
    expect(await buffer.retry()).toBe(false);
    expect(error).toHaveBeenCalledTimes(2);
    expect(buffer.document.version.entries[0]?.quantity).toBe(5);
    expect(await buffer.retry()).toBe(true);
    expect(save).toHaveBeenCalledTimes(3);
    expect(save.mock.calls.every((call) => call[0].document === document)).toBe(true);
    expect(buffer.document.version.entries[0]?.quantity).toBe(5);
    expect(buffer.document.version.revision).toBe(2);
    expect(await buffer.retry()).toBe(true);
    expect(save).toHaveBeenCalledTimes(3);
  });
  describe("manual Build draft", () => {
    it("keeps edits as an unsaved draft until commit writes them as one revision", async () => {
      const { buffer, save, publish } = setup();
      buffer.manual = true;
      buffer.edit(entries(2));
      buffer.edit(entries(3));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(save).not.toHaveBeenCalled();
      expect(publish).toHaveBeenLastCalledWith(buffer.document, "unsaved");
      expect(buffer.dirty && buffer.unsaved).toBe(true);
      // Autosave paths (navigation, unmount, export) must not write the draft.
      expect(await buffer.flush()).toBe(true);
      expect(save).not.toHaveBeenCalled();
      expect(await buffer.commit()).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(buffer.document.version.revision).toBe(2);
      expect(buffer.document.version.entries[0]?.quantity).toBe(3);
      expect(buffer.unsaved).toBe(false);
      expect(publish).toHaveBeenLastCalledWith(buffer.document, "idle");
    });
    it("is clean again when the draft returns to the saved entries", () => {
      const { buffer, publish } = setup();
      buffer.manual = true;
      buffer.edit(entries(2));
      buffer.edit(entries(1));
      expect(buffer.pending).toBe(false);
      expect(publish).toHaveBeenLastCalledWith(buffer.document, "idle");
    });
    it("keeps the draft when the save fails and writes it on retry", async () => {
      const save = vi
        .fn(async (base: DeckSaveSnapshot, desired: DeckEntry[]) => acknowledged(base, desired))
        .mockRejectedValueOnce(new Error("conflict"));
      const { buffer, publish, error } = setup(save);
      buffer.manual = true;
      buffer.edit(entries(4));
      expect(await buffer.commit()).toBe(false);
      expect(error).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenLastCalledWith(buffer.document, "failed");
      expect(buffer.document.version.entries[0]?.quantity).toBe(4);
      expect(buffer.unsaved && buffer.hasKept).toBe(true);
      expect(await buffer.retry()).toBe(true);
      expect(save).toHaveBeenCalledTimes(2);
      expect(buffer.document.version.revision).toBe(2);
      expect(buffer.unsaved).toBe(false);
    });
    it("keeps a token printing edit in the Build draft and writes it on commit", async () => {
      const save = vi.fn(async (base: DeckSaveSnapshot, desired: DeckEntry[], tokens: DeckToken[]) => {
        const next = acknowledged(base, desired);
        return { ...next, document: { ...next.document, version: { ...next.document.version, tokens } } };
      });
      const { buffer } = setup(save);
      buffer.manual = true;
      const token: DeckToken = {
        relatedScryfallId: printingIdSchema.parse("50000000-0000-4000-8000-000000000001"),
        name: "Treasure",
        typeLine: "Token Artifact — Treasure",
      };
      buffer.edit(entries(1), [token]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(save).not.toHaveBeenCalled();
      expect(buffer.document.version.tokens).toEqual([token]);
      expect(buffer.unsaved).toBe(true);
      expect(await buffer.commit()).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(buffer.document.version.tokens).toEqual([token]);
    });
    it("keeps an edit made during Save as an unsaved draft for the next Save", async () => {
      let release!: (snapshot: DeckSaveSnapshot) => void;
      const save = vi.fn(async (base: DeckSaveSnapshot, desired: DeckEntry[]) => {
        if (base.document.version.revision === 1)
          return new Promise<DeckSaveSnapshot>((resolve) => {
            release = resolve;
          });
        return acknowledged(base, desired);
      });
      const { buffer, publish } = setup(save);
      buffer.manual = true;
      buffer.edit(entries(2));
      const committing = buffer.commit();
      buffer.edit(entries(3));
      release(acknowledged({ document }, entries(2)));
      expect(await committing).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0]?.[1][0]?.quantity).toBe(2);
      expect(buffer.unsaved).toBe(true);
      expect(publish).toHaveBeenLastCalledWith(buffer.document, "unsaved");
      expect(buffer.document.version.entries[0]?.quantity).toBe(3);
      expect(await buffer.commit()).toBe(true);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]?.[1][0]?.quantity).toBe(3);
    });
    it("writes one revision when Save is clicked twice", async () => {
      let release!: (snapshot: DeckSaveSnapshot) => void;
      const save = vi.fn(async (base: DeckSaveSnapshot, desired: DeckEntry[]) => {
        if (base.document.version.revision === 1)
          return new Promise<DeckSaveSnapshot>((resolve) => {
            release = resolve;
          });
        return acknowledged(base, desired);
      });
      const { buffer } = setup(save);
      buffer.manual = true;
      buffer.edit(entries(2));
      const first = buffer.commit();
      const second = buffer.commit();
      release(acknowledged({ document }, entries(2)));
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
    });
    it("keeps an edit made during a failed Save as the kept draft", async () => {
      let reject!: (error: Error) => void;
      const save = vi.fn(
        async (_base: DeckSaveSnapshot, _desired: DeckEntry[], _tokens: DeckToken[]) =>
          new Promise<DeckSaveSnapshot>((_resolve, r) => {
            reject = r;
          }),
      );
      const { buffer } = setup(save);
      buffer.manual = true;
      buffer.edit(entries(2));
      const committing = buffer.commit();
      buffer.edit(entries(3));
      reject(new Error("Fixture failure"));
      expect(await committing).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);
      expect(buffer.hasKept).toBe(true);
    });
    it("autosaves as before when not manual", async () => {
      const { buffer, save } = setup();
      buffer.edit(entries(2));
      expect(buffer.unsaved).toBe(false);
      await vi.advanceTimersByTimeAsync(400);
      expect(save).toHaveBeenCalledTimes(1);
    });
  });
});

describe("recovery after a failed write (#1669)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const review = (referenceEpoch: string) => ({
    version: 1,
    storeId: "fixture",
    generationId: "fixture",
    dependencySetId: "a".repeat(64),
    activationSequence: "1",
    referenceEpoch,
    gateRevision: "1",
    sourceSnapshotId: "fixture",
  });
  const token = (suffix: string): DeckToken => ({
    relatedScryfallId: printingIdSchema.parse(`50000000-0000-4000-8000-00000000000${suffix}`),
    name: `Token ${suffix}`,
  });
  /** What the server stores: a freshly minted ID and the base as predecessor. */
  function head(
    base: DeckSaveSnapshot,
    desired: DeckEntry[],
    options: { tokens?: DeckToken[]; id?: string; revision?: number; previous?: string; catalogReview?: object } = {},
  ): DeckSaveSnapshot {
    const version = base.document.version;
    return {
      ...(options.catalogReview ? { catalogReview: options.catalogReview as never } : {}),
      document: {
        ...base.document,
        version: {
          ...version,
          entries: [...desired].reverse(),
          tokens: options.tokens ?? [],
          revision: options.revision ?? version.revision + 1,
          previousVersionId: deckVersionIdSchema.parse(options.previous ?? version.versionId),
          versionId: deckVersionIdSchema.parse(options.id ?? "20000000-0000-4000-8000-0000000000aa"),
        },
      },
    };
  }
  const lost = () =>
    vi
      .fn<(base: DeckSaveSnapshot, entries: DeckEntry[], tokens: DeckToken[]) => Promise<DeckSaveSnapshot>>()
      .mockRejectedValue(new Error("Save response unavailable"));
  function recover(readHead: () => Promise<DeckSaveSnapshot>, save = lost()) {
    const adopted = vi.fn();
    const publish = vi.fn();
    const read = vi.fn(readHead);
    const buffer = new DeckEditBuffer({ document }, save, publish, vi.fn(), { readHead: read, adopted });
    buffer.manual = true;
    return { buffer, save, read, adopted, publish };
  }

  it("adopts a lost response only when the head is the exact successor with the same contents", async () => {
    const { buffer, save, adopted } = recover(async () => head({ document }, entries(2)));
    buffer.edit(entries(2));
    expect(await buffer.commit()).toBe(true);
    expect(adopted).toHaveBeenCalledOnce();
    expect(buffer.baseDocument.version.revision).toBe(2);
    expect(buffer.hasKept).toBe(false);
    expect(buffer.unsaved).toBe(false);
    expect(await buffer.retry()).toBe(true);
    expect(save).toHaveBeenCalledOnce();
  });

  it("keeps edits made after a lost response separate and never replays them on its own", async () => {
    const { buffer, save, adopted } = recover(async () => head({ document }, entries(2)));
    buffer.edit(entries(2));
    const committing = buffer.commit();
    buffer.edit(entries(4));
    expect(await committing).toBe(false);
    expect(adopted).toHaveBeenCalledOnce();
    expect(buffer.failure).toEqual({ kind: "committed" });
    expect(buffer.document.version.entries[0]?.quantity).toBe(4);
    expect(buffer.baseDocument.version.entries[0]?.quantity).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await buffer.flush()).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    // The user's own Retry writes them once, on top of the verified head.
    save.mockImplementation(async (base, desired) => acknowledged(base, desired));
    expect(await buffer.retry()).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0].document.version.versionId).toBe("20000000-0000-4000-8000-0000000000aa");
    expect(save.mock.calls[1]?.[1][0]?.quantity).toBe(4);
    expect(buffer.document.version.revision).toBe(3);
  });

  it("matches tokens as well as entries, in canonical order", async () => {
    const tokens = [token("2"), token("1")];
    const matching = recover(async () => head({ document }, entries(2), { tokens: [token("1"), token("2")] }));
    matching.buffer.edit(entries(2), tokens);
    expect(await matching.buffer.commit()).toBe(true);
    // Same entries, but the head carries a different token: another editor's revision, not ours.
    const differing = recover(async () => head({ document }, entries(2), { tokens: [token("3")] }));
    differing.buffer.edit(entries(2), [token("1")]);
    expect(await differing.buffer.commit()).toBe(false);
    expect(differing.buffer.failure?.kind).toBe("conflict");
    expect(differing.adopted).not.toHaveBeenCalled();
    // A token-only draft is not matched by a head that has no tokens.
    const missing = recover(async () => head({ document }, entries(1)));
    missing.buffer.edit(entries(1), [token("1")]);
    expect(await missing.buffer.commit()).toBe(false);
    expect(missing.buffer.failure?.kind).toBe("conflict");
  });

  it.each([
    [
      "the same total with different cards",
      (b: DeckSaveSnapshot) =>
        head(
          b,
          entries(2).map((e) => ({ ...e, name: "Other" })),
        ),
    ],
    ["a successor two revisions ahead", (b: DeckSaveSnapshot) => head(b, entries(2), { revision: 3 })],
    [
      "a head whose predecessor is not our base",
      (b: DeckSaveSnapshot) => head(b, entries(2), { previous: "20000000-0000-4000-8000-0000000000bb" }),
    ],
  ])("never adopts %s", async (_name, make) => {
    const { buffer, adopted, save } = recover(async () => make({ document }));
    buffer.edit(entries(2));
    expect(await buffer.commit()).toBe(false);
    expect(buffer.failure?.kind).toBe("conflict");
    expect(adopted).not.toHaveBeenCalled();
    expect(await buffer.retry()).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });

  it("keeps a conflicted draft inspectable, refuses every resend and follows a second concurrent update", async () => {
    let latest = head({ document }, entries(6), { id: "20000000-0000-4000-8000-0000000000b1" });
    const { buffer, save, read } = recover(async () => latest);
    buffer.edit(entries(16));
    expect(await buffer.commit()).toBe(false);
    expect(buffer.failure).toEqual({ kind: "conflict", head: latest });
    expect(buffer.document.version.entries[0]?.quantity).toBe(16);
    expect(await buffer.commit()).toBe(false);
    expect(await buffer.flush()).toBe(false);
    expect(await buffer.retry()).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    expect(() => buffer.edit(entries(17))).toThrow(/Save or discard them before editing again\./);
    // Another writer saves again while the draft is being reviewed.
    latest = head({ document }, entries(7), {
      id: "20000000-0000-4000-8000-0000000000b2",
      revision: 3,
      previous: "20000000-0000-4000-8000-0000000000b1",
    });
    await buffer.recheck();
    expect(buffer.failure).toEqual({ kind: "conflict", head: latest });
    expect(read).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenCalledOnce();
    expect(buffer.document.version.entries[0]?.quantity).toBe(16);
  });

  it.each(["resolve", "reject"] as const)(
    "ignores an abandoned Review recheck after a conflict when the read later %ss",
    async (outcome) => {
      const latest = head({ document }, entries(6), { id: "20000000-0000-4000-8000-0000000000b1" });
      let settle!: { resolve: (snapshot: DeckSaveSnapshot) => void; reject: (error: Error) => void };
      let reads = 0;
      const { buffer, adopted, publish } = recover(() => {
        reads++;
        if (reads === 1) return Promise.resolve(latest);
        return new Promise<DeckSaveSnapshot>((resolve, reject) => {
          settle = { resolve, reject };
        });
      });
      buffer.edit(entries(16));
      expect(await buffer.commit()).toBe(false);
      expect(buffer.failure).toEqual({ kind: "conflict", head: latest });
      publish.mockClear();
      const checking = buffer.recheck();
      expect(reads).toBe(2);
      buffer.abandon();
      if (outcome === "resolve")
        settle.resolve(head({ document }, entries(7), { id: "20000000-0000-4000-8000-0000000000b2" }));
      else settle.reject(new Error("Offline"));
      expect(await checking).toBe(false);
      expect(adopted).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("ignores a recovery read that finishes after the draft was abandoned", async () => {
    let release!: (snapshot: DeckSaveSnapshot) => void;
    const { buffer, adopted } = recover(() => new Promise((resolve) => (release = resolve)));
    buffer.edit(entries(2));
    const committing = buffer.commit();
    await vi.advanceTimersByTimeAsync(0);
    buffer.abandon();
    release(head({ document }, entries(2)));
    expect(await committing).toBe(false);
    expect(adopted).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)(
    "does not publish or adopt an in-flight initial recovery that settles after abandon (%s)",
    async (outcome) => {
      let settle!: { resolve: (snapshot: DeckSaveSnapshot) => void; reject: (error: Error) => void };
      const { buffer, read, adopted, publish } = recover(
        () =>
          new Promise<DeckSaveSnapshot>((resolve, reject) => {
            settle = { resolve, reject };
          }),
      );
      buffer.edit(entries(2));
      const committing = buffer.commit();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledOnce();
      publish.mockClear();
      buffer.abandon();
      if (outcome === "resolve") settle.resolve(head({ document }, entries(2)));
      else settle.reject(new Error("Offline"));
      expect(await committing).toBe(false);
      expect(adopted).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(buffer.baseDocument).toBe(document);
      expect(buffer.failure).toBeNull();
    },
  );

  it("offers a fresh reviewed binding for an unchanged head, and only the user's choice resends once", async () => {
    const saved = vi
      .fn<(base: DeckSaveSnapshot, entries: DeckEntry[], tokens: DeckToken[]) => Promise<DeckSaveSnapshot>>()
      .mockRejectedValueOnce(new Error("Catalog or user state changed after preview; review again"))
      .mockImplementation(async (base, desired) => acknowledged(base, desired));
    const fresh = { document, catalogReview: review("2") as never };
    const adopted = vi.fn();
    const buffer = new DeckEditBuffer({ document, catalogReview: review("1") as never }, saved, vi.fn(), vi.fn(), {
      readHead: async () => fresh,
      adopted,
    });
    buffer.manual = true;
    buffer.edit(entries(3));
    expect(await buffer.commit()).toBe(false);
    expect(buffer.failure).toEqual({ kind: "catalog", head: fresh });
    // Save, Ctrl+S and the leave dialog all arrive here: they look again but never resend.
    expect(await buffer.retry()).toBe(false);
    expect(saved).toHaveBeenCalledOnce();
    expect(await buffer.retry(true)).toBe(true);
    expect(saved).toHaveBeenCalledTimes(2);
    expect(saved.mock.calls[1]?.[0].catalogReview).toEqual(review("2"));
    expect(saved.mock.calls[1]?.[0].document).toBe(document);
    expect(buffer.document.version.entries[0]?.quantity).toBe(3);
  });

  it("serializes an explicit catalog retry behind a pending recheck without writing", async () => {
    const fresh = { document, catalogReview: review("2") as never };
    const latest = { document, catalogReview: review("3") as never };
    let settle!: (snapshot: DeckSaveSnapshot) => void;
    let reads = 0;
    const read = vi.fn(() => {
      reads++;
      if (reads === 1) return Promise.resolve(fresh);
      return new Promise<DeckSaveSnapshot>((resolve) => {
        settle = resolve;
      });
    });
    const save = vi
      .fn<(base: DeckSaveSnapshot, entries: DeckEntry[], tokens: DeckToken[]) => Promise<DeckSaveSnapshot>>()
      .mockRejectedValueOnce(new Error("Catalog or user state changed after preview; review again"))
      .mockImplementation(async (base, desired) => acknowledged(base, desired));
    const publish = vi.fn();
    const adopted = vi.fn();
    const buffer = new DeckEditBuffer({ document, catalogReview: review("1") as never }, save, publish, vi.fn(), {
      readHead: read,
      adopted,
    });
    buffer.manual = true;
    buffer.edit(entries(3));
    expect(await buffer.commit()).toBe(false);
    expect(buffer.failure).toEqual({ kind: "catalog", head: fresh });
    expect(save).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    const checking = buffer.retry();
    expect(read).toHaveBeenCalledTimes(2);
    const explicit = buffer.retry(true);
    expect(save).toHaveBeenCalledOnce();
    expect(explicit).toBe(checking);
    settle(latest);
    expect(await explicit).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    expect(adopted).not.toHaveBeenCalled();
    expect(buffer.failure).toEqual({ kind: "catalog", head: latest });
    expect(await buffer.retry(true)).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0].catalogReview).toEqual(review("3"));
    expect(buffer.document.version.entries[0]?.quantity).toBe(3);
  });

  it("keeps a transient failure retryable against the same base", async () => {
    const save = vi
      .fn<(base: DeckSaveSnapshot, entries: DeckEntry[], tokens: DeckToken[]) => Promise<DeckSaveSnapshot>>()
      .mockRejectedValueOnce(new Error("Fixture save failure"))
      .mockImplementation(async (base, desired) => acknowledged(base, desired));
    const { buffer } = recover(async () => ({ document }), save);
    buffer.edit(entries(3));
    expect(await buffer.commit()).toBe(false);
    expect(buffer.failure).toEqual({ kind: "transient" });
    expect(await buffer.retry()).toBe(true);
    expect(save.mock.calls[1]?.[0].document).toBe(document);
  });

  it("keeps the draft when the check itself fails and allows a read-only check again", async () => {
    let reachable = false;
    const save = vi
      .fn<(base: DeckSaveSnapshot, entries: DeckEntry[], tokens: DeckToken[]) => Promise<DeckSaveSnapshot>>()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementation(async (base, desired) => acknowledged(base, desired));
    const { buffer, read } = recover(async () => {
      if (!reachable) throw new Error("Offline");
      return { document };
    }, save);
    buffer.edit(entries(3));
    expect(await buffer.commit()).toBe(false);
    expect(buffer.failure).toEqual({ kind: "unknown" });
    expect(await buffer.retry()).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    reachable = true;
    expect(await buffer.recheck()).toBe(false);
    expect(buffer.failure).toEqual({ kind: "transient" });
    expect(read).toHaveBeenCalledTimes(3);
    expect(await buffer.retry()).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });
});
