// @vitest-environment happy-dom
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  oracleIdSchema,
  type CommanderDeckValidationIssue,
  type CommanderDeckValidationResponse,
  type DeckEntry,
} from "@mtg-tool/shared";
import {
  assertValidationResponseTarget,
  displayedPartnerHint,
  DeckValidationSummary,
  deckPricePresentation,
  deckValidationUrl,
  validationDetail,
  validationIssueCards,
  validationReasons,
} from "./validation.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = deckIdSchema.parse("10000000-0000-4000-8000-000000000001");
const versionId = deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000002");

const fixtureCommander: DeckEntry = {
  entryId: "10000000-0000-4000-8000-000000000010",
  name: "Fixture Commander",
  board: "commander",
  quantity: 1,
  identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000010" },
  printing: { state: "unlocked" },
} as DeckEntry;

function fixtureCard(entryId: string, board: DeckEntry["board"] = "mainboard"): DeckEntry {
  return {
    entryId,
    name: `Fixture Card ${entryId}`,
    board,
    quantity: 1,
    identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000011" },
    printing: { state: "unlocked" },
  } as DeckEntry;
}

function validationSummary(props: {
  entries: DeckEntry[];
  playableQuantity: number;
  savedPlayableQuantity?: number;
  reportTarget?: HTMLElement | null;
  flushPending?: (saveDraft: boolean) => Promise<string | undefined>;
  draftUnsaved?: boolean;
  storedValidation?: CommanderDeckValidationResponse | { state: "not-validated" };
}) {
  return (
    <DeckValidationSummary
      entries={props.entries}
      deckId={deckId}
      versionId={versionId}
      revision={4}
      playableQuantity={props.playableQuantity}
      {...(props.savedPlayableQuantity === undefined ? {} : { savedPlayableQuantity: props.savedPlayableQuantity })}
      reportTarget={props.reportTarget ?? null}
      storedValidation={props.storedValidation}
      {...(props.flushPending ? { flushPending: props.flushPending } : {})}
      draftUnsaved={props.draftUnsaved ?? false}
    />
  );
}

function legalityReport() {
  const profileId = "commander-fixture-v1";
  const catalogSnapshotId = "90000000-0000-4000-8000-000000000001";
  return {
    state: "evaluated",
    deckId,
    deckVersionId: versionId,
    deckRevision: 4,
    profileId,
    effectiveDate: "2026-09-25",
    catalogSnapshotId,
    result: {
      schemaVersion: 1,
      state: "legal",
      profileId,
      effectiveDate: "2026-09-25",
      catalogSnapshotId,
      findings: [{ state: "legal", reason: "deck-size", profileId, scope: "deck" }],
    },
  };
}

function namedCard(
  entryId: string,
  name: string,
  oracleId: string,
  board: DeckEntry["board"] = "mainboard",
): DeckEntry {
  return {
    ...fixtureCard(entryId, board),
    name,
    identity: { state: "known", oracleId },
  } as DeckEntry;
}

function unmatchedCard(entryId: string): DeckEntry {
  return {
    ...fixtureCard(entryId),
    identity: { state: "unknown", unresolvedId: "unresolved-fixture", reason: "unresolved" },
  } as DeckEntry;
}

function evaluated(): Extract<CommanderDeckValidationResponse, { state: "evaluated" }> {
  return {
    state: "evaluated",
    deckId,
    deckVersionId: versionId,
    deckRevision: 4,
    result: {
      schemaVersion: 1,
      state: "invalid",
      format: "commander-paper-multiplayer",
      playableQuantity: 100,
      requiredPlayableQuantity: 100,
      issues: ["duplicate-name"],
    },
  };
}

function evaluatedAs(
  state: "valid" | "invalid" | "unknown",
  issues: CommanderDeckValidationIssue[],
): Extract<CommanderDeckValidationResponse, { state: "evaluated" }> {
  const base = evaluated();
  return { ...base, result: { ...base.result, state, issues } };
}

describe("passive Decks validation presentation", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
  });

  it("shows every actionable reason while keeping unknown facts distinct from structural failures", () => {
    expect(validationReasons("invalid", ["duplicate-name", "off-color", "duplicate-name"])).toEqual([
      "One or more card names exceed their allowed quantity.",
      "One or more cards are outside the Commander's color identity.",
    ]);
    expect(validationReasons("unknown", [])).toEqual(["Missing card facts prevent a legal result."]);
    expect(validationReasons("valid", [])).toHaveLength(1);
  });
  it("requests the passive endpoint for the exact immutable version", () => {
    expect(deckValidationUrl("deck id/one", "version id/two")).toBe(
      "/api/decks/deck%20id%2Fone/validation?versionId=version%20id%2Ftwo",
    );
    expect(deckValidationUrl(deckId, versionId)).not.toContain("/legality");
  });

  it("keeps the compact explanation focused on the first actionable issue", () => {
    expect(validationDetail("in-progress", ["count-under", "commander-missing"])).toContain("100 playable cards");
    expect(validationDetail("invalid", ["duplicate-name", "off-color"])).toBe(
      "One or more card names exceed their allowed quantity.",
    );
    expect(validationDetail("unknown", ["card-color-unknown"])).toBe(
      "A playable card's sourced color identity is unavailable.",
    );
  });

  it("labels complete, partial, and unavailable deck prices without treating missing cards as free", () => {
    expect(
      deckPricePresentation({
        state: "complete",
        amount: "12.5",
        currency: "USD",
        pricedQuantity: 100,
        totalQuantity: 100,
      }),
    ).toMatchObject({ label: "$12.50", state: "complete" });
    expect(
      deckPricePresentation({
        state: "partial",
        amount: "8.25",
        currency: "USD",
        pricedQuantity: 98,
        totalQuantity: 100,
        unpriced: [
          {
            entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000020"),
            name: "Fixture Card",
            quantity: 2,
          },
        ],
      }),
    ).toMatchObject({ label: "$8.25 +2 unpriced", detail: expect.stringContaining("98 of 100"), state: "partial" });
    expect(
      deckPricePresentation({
        state: "unavailable",
        currency: "USD",
        pricedQuantity: 0,
        totalQuantity: 100,
      }),
    ).toMatchObject({ label: "—", state: "unavailable" });
    expect(deckPricePresentation(undefined)).toMatchObject({ label: "…", state: "checking" });
  });

  it("shows the priced subtotal and unpriced count in the header", () => {
    const summary = (priceSummary: NonNullable<Parameters<typeof DeckValidationSummary>[0]["priceSummary"]>) =>
      renderToString(
        <DeckValidationSummary
          entries={[]}
          deckId={deckId}
          versionId={versionId}
          revision={1}
          playableQuantity={100}
          reportTarget={null}
          priceSummary={priceSummary}
        />,
      );
    expect(
      summary({ state: "complete", amount: "12.50", currency: "USD", pricedQuantity: 100, totalQuantity: 100 }),
    ).toContain("$12.50");
    expect(
      summary({
        state: "partial",
        amount: "8.25",
        currency: "USD",
        pricedQuantity: 99,
        totalQuantity: 100,
        unpriced: [
          {
            entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000020"),
            name: "Fixture Card",
            quantity: 1,
          },
        ],
      }),
    ).toContain(">unpriced</button>");
    const unavailable = summary({ state: "unavailable", currency: "USD", pricedQuantity: 0, totalQuantity: 100 });
    expect(unavailable).not.toContain("deck-price-summary");
    const complete = summary({
      state: "complete",
      amount: "12.50",
      currency: "USD",
      pricedQuantity: 100,
      totalQuantity: 100,
    });
    expect(complete).not.toContain("deck-unpriced-toggle");
    expect(unavailable).not.toContain("deck-unpriced");
  });

  it("lists the unpriced cards from the price summary and hides the box until clicked", async () => {
    const priceSummary = {
      state: "partial" as const,
      amount: "8.25",
      currency: "USD" as const,
      pricedQuantity: 97,
      totalQuantity: 100,
      unpriced: [
        {
          entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000020"),
          name: "Foil Sol Ring",
          quantity: 2,
          setCode: "tst",
          collectorNumber: "001",
        },
        {
          entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000021"),
          name: "Unpriced Island",
          quantity: 1,
        },
      ],
    };
    // The header count N equals the quantities of the listed unpriced entries.
    expect(priceSummary.unpriced.reduce((sum, card) => sum + card.quantity, 0)).toBe(
      priceSummary.totalQuantity - priceSummary.pricedQuantity,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "missing-card-cache" })),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DeckValidationSummary
          entries={[]}
          deckId={deckId}
          versionId={versionId}
          revision={1}
          playableQuantity={100}
          reportTarget={null}
          priceSummary={priceSummary}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-price-summary")?.textContent).toBe("$8.25 +3 unpriced");
    const button = container.querySelector<HTMLButtonElement>(".deck-unpriced-toggle")!;
    const box = container.querySelector<HTMLElement>(".deck-unpriced")!;
    expect(button.textContent).toBe("unpriced");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.getAttribute("aria-controls")).toBe(box.id);
    expect(box.getAttribute("aria-label")).toBe("Unpriced cards");
    expect(box.hidden).toBe(true);

    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(box.hidden).toBe(false);
    expect([...box.querySelectorAll(".deck-unpriced-list li")].map((item) => item.textContent)).toEqual([
      "Foil Sol Ring ×2 (TST #001)",
      "Unpriced Island ×1",
    ]);

    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(box.hidden).toBe(true);
  });

  it("names each card behind an issue once and renders nothing without references", () => {
    const oracleId = "50000000-0000-4000-8000-000000000001";
    const otherOracleId = "50000000-0000-4000-8000-000000000002";
    const entry = (entryId: string, name: string, id: string): DeckEntry =>
      ({
        entryId,
        name,
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: id },
        printing: { state: "unlocked" },
      }) as DeckEntry;
    const entries = [
      entry("e1", "Sol Ring", oracleId),
      entry("e2", "Sol Ring", oracleId),
      entry("e3", "Island", otherOracleId),
    ];
    expect(validationIssueCards("duplicate-name", { "duplicate-name": [oracleId as never] }, entries)).toEqual([
      { entryId: "e1", name: "Sol Ring" },
    ]);
    expect(validationIssueCards("off-color", { "off-color": [otherOracleId as never] }, entries)).toEqual([
      { entryId: "e3", name: "Island" },
    ]);
    expect(validationIssueCards("duplicate-name", undefined, entries)).toEqual([]);
    expect(validationIssueCards("off-color", { "off-color": ["missing" as never] }, entries)).toEqual([]);
  });

  it("names the saved revision on the price and hides the bracket while the draft is unsaved (#1674)", () => {
    const html = (saveState: "idle" | "waiting" | "saving" | "unsaved" | "failed") =>
      renderToString(
        <DeckValidationSummary
          entries={[]}
          deckId={deckId}
          versionId={versionId}
          revision={3}
          playableQuantity={0}
          reportTarget={null}
          saveState={saveState}
          priceSummary={
            {
              state: "complete",
              amount: 6.86,
              currency: "USD",
              pricedQuantity: 1,
              totalQuantity: 1,
              unpriced: [],
            } as never
          }
        />,
      );
    expect(html("idle")).not.toContain("Saved revision");
    expect(html("unsaved")).toContain("Saved revision 3: ");
    expect(html("unsaved")).toContain("$6.86");
    expect(html("failed")).toContain("Saved revision 3: ");
    // An autosave in flight is not a held draft: no prefix, bracket untouched.
    expect(html("waiting")).not.toContain("Saved revision");
    expect(html("saving")).not.toContain("Saved revision");
  });

  it("shows the save state beside the validity summary, transient only when idle", () => {
    const summary = (savedNotice: boolean, saveState?: "idle" | "waiting" | "saving" | "failed") =>
      renderToString(
        <DeckValidationSummary
          entries={[]}
          deckId={deckId}
          versionId={versionId}
          revision={1}
          playableQuantity={0}
          reportTarget={null}
          savedNotice={savedNotice}
          saveState={saveState}
        />,
      );
    expect(summary(true)).toContain("All changes saved");
    expect(summary(true)).toContain('class="deck-save-state deck-validation-saved"');
    expect(summary(false)).not.toContain('class="deck-save-state deck-validation-saved"');
    expect(summary(false)).toContain("deck-save-state--announcer");
    expect(summary(false, "saving")).toContain("Saving deck changes…");
    expect(summary(false, "waiting")).toContain("Saving…");
    expect(summary(false, "failed")).toContain("Changes not saved");
    expect(summary(false, "saving")).not.toContain("deck-save-state--announcer");
    // The live region is stable; only its text changes, so hiding the visual notice cannot suppress a re-announcement.
    expect(summary(false)).toContain('class="deck-visually-hidden" role="status" aria-atomic="true"></span>');
    expect(summary(false, "failed")).toContain(
      'class="deck-visually-hidden" role="status" aria-atomic="true">Changes not saved</span>',
    );
    expect(summary(true)).toContain('aria-busy="false" data-stale="false"');
    expect(summary(false, "saving")).toContain('aria-busy="true" data-stale="true"');
    expect(summary(false, "failed")).toContain('aria-busy="false" data-stale="true"');
  });

  it("keeps the status in the one-line ellipsis slot, and leaves it empty when there is no status", () => {
    const summary = (entries: DeckEntry[], playableQuantity: number) =>
      renderToString(
        <DeckValidationSummary
          entries={entries}
          deckId={deckId}
          versionId={versionId}
          revision={1}
          playableQuantity={playableQuantity}
          reportTarget={null}
        />,
      );
    expect(summary([], 0)).toContain('class="deck-validation-state-text"');
    expect(summary([], 0)).toContain("Not legal yet");
    // An empty status keeps the panel's :empty rule, so no placeholder dot appears before Validate.
    expect(summary([fixtureCommander], 100)).not.toContain("deck-validation-state-text");
  });

  it("hides the saved partner hint while a save is pending or failed, or once the draft holds two Commanders", () => {
    const hint = { kind: "partner-keyed", key: "survivors", label: "Survivors" } as const;
    const commander = (entryId: string): DeckEntry =>
      ({
        entryId,
        name: "Fixture Commander",
        board: "commander",
        quantity: 1,
        identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000003" },
        printing: { state: "unlocked" },
      }) as DeckEntry;
    const one = [commander("50000000-0000-4000-8000-000000000004")];
    expect(displayedPartnerHint(hint, one, "idle")).toBe(hint);
    for (const saveState of ["waiting", "saving", "failed"] as const) {
      expect(displayedPartnerHint(hint, one, saveState)).toBeUndefined();
    }
    expect(
      displayedPartnerHint(hint, [...one, commander("50000000-0000-4000-8000-000000000005")], "idle"),
    ).toBeUndefined();
    expect(displayedPartnerHint(undefined, one, "idle")).toBeUndefined();
  });

  it("renders stored legality immediately without fetching; missing and corrupt results offer Validate", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const valid = evaluatedAs("valid", []);
    const summary = (storedValidation?: CommanderDeckValidationResponse | { state: "not-validated" }) =>
      validationSummary({ entries: [fixtureCommander], playableQuantity: 100, storedValidation });
    expect(renderToString(summary(valid))).toContain(">Legal<");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(summary(valid)));
    expect(container.querySelector(".deck-validation-state--valid")?.textContent).toBe("Legal");
    expect(container.querySelector(".deck-validation-validate")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    for (const value of [undefined, { state: "not-validated" }, { state: "evaluated" }] as const) {
      await act(async () => root!.render(summary(value as typeof valid)));
      expect(container.querySelector(".deck-validation-state--valid")).toBeNull();
      expect(container.querySelector(".deck-validation-validate")).not.toBeNull();
    }
  });

  it("shows a stale saved result while refreshing it once", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) =>
      String(input).includes("/bracket") ? Promise.reject(new Error("offline")) : pending.promise,
    );
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const valid = evaluatedAs("valid", []);
    await act(async () =>
      root!.render(
        <DeckValidationSummary
          entries={[fixtureCommander]}
          deckId={deckId}
          versionId={versionId}
          revision={4}
          playableQuantity={100}
          reportTarget={null}
          writeToken="token"
          storedValidation={{ ...valid, identityStale: true }}
        />,
      ),
    );
    expect(container.querySelector(".deck-validation-state--valid")?.textContent).toBe("Legal");
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/validation"))).toHaveLength(1);
    expect(fetchMock.mock.calls.find(([input]) => String(input).includes("/validation"))?.[1]).toMatchObject({
      method: "POST",
    });
    await act(async () => pending.resolve(Response.json(valid)));
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/validation"))).toHaveLength(1);
    expect(container.querySelector(".deck-validation-state--valid")?.textContent).toBe("Legal");
  });

  it("shows the one estimated bracket and no stale or offline number", async () => {
    const nextVersion = deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000009");
    let answer: unknown = {
      status: "ok",
      bracket: { low: 3, high: 3, verdict: { status: "known", unchecked: [] }, levels: [], unknowns: [] },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes("/bracket")) return Promise.resolve(Response.json(evaluated()));
        if (String(init?.body).includes(nextVersion)) return new Promise<Response>(() => {});
        return answer === "offline" ? Promise.reject(new Error("offline")) : Promise.resolve(Response.json(answer));
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const summary = (id = versionId) => (
      <DeckValidationSummary
        entries={[]}
        deckId={deckId}
        versionId={id}
        writeToken="token"
        revision={4}
        playableQuantity={100}
        reportTarget={null}
      />
    );
    flushSync(() => root!.render(summary()));
    expect(container.querySelector(".deck-validation-bracket")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Bracket 3");
    expect(container.textContent).not.toMatch(/target|unset|provisional|estimated/i);
    flushSync(() => root!.render(summary(nextVersion)));
    expect(container.textContent).not.toContain("Bracket 3");
    await act(async () => root!.unmount());
    root = createRoot(container);
    answer = "offline";
    await act(async () => {
      root!.render(summary());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-validation-bracket")).toBeNull();
    expect(container.textContent).not.toContain("Bracket 3");
  });

  it("opens the bracket breakdown on click only, lists only firm counts, links to the analysis and closes on Escape, outside click and a second click", async () => {
    const rule = (id: string, status: string, detail: string) => ({ id, label: id, status, detail });
    const bracket = {
      low: 3,
      high: 3,
      verdict: { status: "known", unchecked: [] },
      unknowns: [],
      gameChangers: [{ name: "Cyclonic Rift", quantity: 2 }],
      massLandDenialCount: 1,
      extraTurnCount: 0,
      // The popover stays counts-only; card names belong to the Stats box (#1407).
      countCards: { tutors: ["Hidden Tutor"], massLandDenial: ["Hidden Armageddon"] },
      levels: [
        {
          number: 3,
          status: "possible",
          rules: [
            rule("game_changers", "within_cap", "2 within cap"),
            // The separate count is missing, so the popover leaves the Combos row out.
            rule("two_card_combos", "flagged", "two-card combos found: A + B"),
          ],
        },
      ],
      winTurn: {
        components: [
          { signal: "tutors", turns: -0.4, detail: "2 tutor(s)" },
          { signal: "fast mana", turns: -0.75, detail: "1 non-land ramp card(s) with MV 1 or less" },
        ],
      },
    };
    const onView = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) =>
        Promise.resolve(Response.json(String(input).includes("/bracket") ? { status: "ok", bracket } : evaluated())),
      ),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DeckValidationSummary
          entries={[]}
          deckId={deckId}
          versionId={versionId}
          writeToken="token"
          revision={4}
          playableQuantity={100}
          reportTarget={null}
          onViewBracketAnalysis={onView}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const trigger = container.querySelector<HTMLButtonElement>("button.deck-validation-bracket")!;
    expect(trigger.textContent).toBe("Bracket 3");
    const popover = () => container!.querySelector(".deck-bracket-popover");
    expect(popover()).toBeNull();
    await act(async () => trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    await act(async () => trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(popover()).toBeNull();

    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const number = popover()!.querySelector(".deck-bracket-popover-heading");
    expect(number?.textContent?.trim()).toBe("Bracket 3");
    expect(number?.getAttribute("data-bracket")).toBe("3");
    expect(
      [...popover()!.querySelectorAll(".deck-bracket-breakdown > span")].map((item) =>
        item.textContent?.replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["Game Changers 2", "Tutors 2", "Fast mana 1", "Mass land denial 1", "Extra turns 0"]);
    expect(popover()!.textContent).not.toMatch(/Hidden Tutor|Hidden Armageddon/);

    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(popover()).toBeNull();
    await act(async () => trigger.click());
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(popover()).toBeNull();
    await act(async () => trigger.click());
    await act(async () => trigger.click());
    expect(popover()).toBeNull();

    await act(async () => trigger.click());
    await act(async () => popover()!.querySelector<HTMLButtonElement>("button")!.click());
    expect(onView).toHaveBeenCalledTimes(1);
    expect(popover()).toBeNull();
  });

  it("shows Not legal yet with a focusable short reason and no Validate below 100", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(evaluated())),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 63 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-validation-state--in-progress")?.textContent).toBe("Not legal yet");
    expect(container.querySelector(".deck-validation-validate")).toBeNull();
    const trigger = container.querySelector<HTMLElement>(".deck-validation-status-help-trigger")!;
    await act(async () => trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("37 more cards");

    await act(async () => {
      root!.render(
        validationSummary({
          entries: Array.from({ length: 100 }, (_, index) => fixtureCard(`card-${index}`)),
          playableQuantity: 100,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-validation-state--in-progress")?.textContent).toBe("Not legal yet");
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("Set a Commander");
    expect(container.querySelector(".deck-validation-validate")).toBeNull();
  });

  it("keeps the report trigger, dialog controls and Escape usable while the incomplete status tip is open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(String(input).includes("/legality") ? legalityReport() : evaluated()),
      ),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const reportTarget = document.createElement("div");
    document.body.append(reportTarget);
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 63, reportTarget }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const press = async (target: Element, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => void target.dispatchEvent(event));
      return event;
    };
    const tip = container.querySelector<HTMLElement>(".deck-validation-status-help-trigger")!;
    expect((await press(tip, "Enter")).defaultPrevented).toBe(true);
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("37 more cards");
    expect((await press(tip, "Escape")).defaultPrevented).toBe(true);
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    const report = reportTarget.querySelector<HTMLButtonElement>(".deck-validation-report-action")!;
    expect(report).not.toBeNull();
    expect((await press(report, "Enter")).defaultPrevented).toBe(false);
    expect((await press(report, " ")).defaultPrevented).toBe(false);

    await act(async () => report.focus());
    await act(async () => report.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    const dialog = document.querySelector<HTMLElement>(".deck-validation-modal")!;
    expect(dialog).not.toBeNull();
    const close = dialog.querySelector<HTMLButtonElement>(".deck-modal-close")!;
    const details = [...dialog.querySelectorAll("summary")].find((item) => item.textContent === "Details")!;
    expect(close).not.toBeNull();
    expect(details).not.toBeUndefined();
    expect((await press(close, "Enter")).defaultPrevented).toBe(false);
    expect((await press(close, " ")).defaultPrevented).toBe(false);
    expect((await press(details, "Enter")).defaultPrevented).toBe(false);
    expect((await press(details, " ")).defaultPrevented).toBe(false);
    await act(async () => close.focus());
    expect((await press(close, "Escape")).defaultPrevented).toBe(true);
    expect(document.querySelector(".deck-validation-modal")).toBeNull();
    expect(document.activeElement).toBe(report);
    reportTarget.remove();
  });

  it("shows the saved version's card count in the saved report instead of the draft's", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(String(input).includes("/legality") ? legalityReport() : evaluated()),
      ),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const reportTarget = document.createElement("div");
    document.body.append(reportTarget);
    const openReport = async (savedPlayableQuantity?: number) => {
      await act(async () => {
        root!.render(
          validationSummary({
            entries: [fixtureCommander, fixtureCard("card-100")],
            playableQuantity: 102,
            savedPlayableQuantity,
            draftUnsaved: true,
            reportTarget,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const button = reportTarget.querySelector<HTMLButtonElement>(".deck-validation-report-action")!;
      await act(async () => button.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
      return document.querySelector<HTMLElement>(".deck-validation-modal")!;
    };

    const saved = await openReport(100);
    expect(saved.textContent).toContain("100/100 cards");
    expect(saved.textContent).not.toContain("102/100");
    expect(container.querySelector(".deck-validation-line")?.textContent).toContain("102/100 cards");

    await act(async () => {
      root!.render(
        validationSummary({
          entries: [fixtureCommander, fixtureCard("card-100")],
          playableQuantity: 102,
          savedPlayableQuantity: undefined,
          draftUnsaved: true,
          reportTarget,
        }),
      );
    });
    const omitted = document.querySelector<HTMLElement>(".deck-validation-modal")!;
    expect(omitted.textContent).not.toMatch(/\d+\/100 cards/);
    expect(omitted.textContent).not.toContain("102");
    reportTarget.remove();
  });

  it("uses the saved count in an unsupported-format report and omits it when unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          String(input).includes("/legality")
            ? {
                state: "unsupported-format",
                format: "no-format",
                deckId,
                deckVersionId: versionId,
                deckRevision: 4,
              }
            : evaluated(),
        ),
      ),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const reportTarget = document.createElement("div");
    document.body.append(reportTarget);
    const report = async (savedPlayableQuantity?: number) => {
      await act(async () => {
        root!.render(
          <DeckValidationSummary
            entries={[fixtureCommander, fixtureCard("card-100")]}
            deckId={deckId}
            versionId={versionId}
            revision={4}
            format="no-format"
            playableQuantity={102}
            {...(savedPlayableQuantity === undefined ? {} : { savedPlayableQuantity })}
            reportTarget={reportTarget}
          />,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const button = reportTarget.querySelector<HTMLButtonElement>(".deck-validation-report-action")!;
      await act(async () => button.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
      return document.querySelector<HTMLElement>(".deck-validation-modal")!;
    };

    const saved = await report(100);
    expect(saved.querySelector(".deck-legality-headline p")?.textContent).toBe("100 cards");
    expect(saved.textContent).not.toContain("102 cards");

    const omitted = await report(undefined);
    expect(omitted.querySelector(".deck-legality-headline p")).toBeNull();
    expect(omitted.textContent).not.toContain("102");
    reportTarget.remove();
  });

  describe("Modern deck", () => {
    const profileId = "modern-fixture-v1";
    const finding = (state: "legal" | "illegal" | "unknown", reason: string, detail?: string, oracleId?: string) => ({
      state,
      reason,
      profileId,
      scope: oracleId ? "card" : "deck",
      ...(detail ? { detail } : {}),
      ...(oracleId ? { oracleId } : {}),
    });
    const modernReport = (state: "legal" | "illegal" | "unknown", findings: unknown[]) => {
      const base = legalityReport();
      return {
        ...base,
        profileId,
        result: {
          ...base.result,
          state,
          profileId,
          deckSize: { state: "known", value: { min: 60, max: null } },
          cardDataDate: "2026-12-20",
          findings: [finding("legal", "format-mismatch"), ...findings],
        },
      };
    };
    const show = async (
      legality: unknown,
      { playableQuantity = 60, status = 200 }: { playableQuantity?: number; status?: number } = {},
    ) => {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json(legality, { status }));
      vi.stubGlobal("fetch", fetchMock);
      container = document.createElement("div");
      document.body.append(container);
      const reportTarget = document.createElement("div");
      container.append(reportTarget);
      const host = document.createElement("div");
      container.append(host);
      root = createRoot(host);
      await act(async () => {
        root!.render(
          <DeckValidationSummary
            entries={[
              fixtureCard("card-1"),
              { ...fixtureCard("side-1", "sideboard"), quantity: 14 },
              fixtureCard("companion-1", "companion"),
            ]}
            deckId={deckId}
            versionId={versionId}
            revision={4}
            format="modern-paper"
            playableQuantity={playableQuantity}
            savedPlayableQuantity={playableQuantity}
            reportTarget={reportTarget}
            writeToken="token"
          />,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return { fetchMock, reportTarget, line: host.querySelector(".deck-validation-line")!.textContent! };
    };
    const openReport = async (reportTarget: HTMLElement) => {
      await act(async () => reportTarget.querySelector<HTMLButtonElement>(".deck-validation-report-action")!.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
      return document.querySelector<HTMLElement>(".deck-validation-modal")!;
    };

    it("shows both counts and Legal, with no Commander wording or bracket read", async () => {
      const { fetchMock, reportTarget, line } = await show(modernReport("legal", [finding("legal", "deck-size")]));
      expect(line).toContain("Modern·60 cards · 15 sideboard");
      expect(line).toContain("Legal");
      expect(line).not.toMatch(/Commander|\/100|Bracket|Validate/);
      expect(fetchMock.mock.calls.every(([url]) => String(url).includes("/legality?"))).toBe(true);
      const report = await openReport(reportTarget);
      expect(report.querySelector(".deck-legality-headline p")?.textContent).toBe(
        "60 cards · 15 sideboard · Modern rules of 2026-09-25 · per Scryfall card data of 2026-12-20",
      );
      expect(report.textContent).toContain("Modern format");
      expect(report.textContent).not.toMatch(/Commander|color identity|pairing/i);
    });

    it("lists one plain line per problem in the header and the report", async () => {
      const oracleId = "50000000-0000-4000-8000-000000000011";
      const { reportTarget, line } = await show(
        modernReport("illegal", [
          finding("illegal", "copy-limit", "5 copies of Fixture Bolt; at most 4 are allowed.", oracleId),
          finding("illegal", "banned-card", "Fixture Twin is banned in Modern.", oracleId),
        ]),
      );
      expect(line).toContain("Not legal · 2 issues");
      expect(container!.querySelector(".deck-issues")?.textContent).toContain(
        "5 copies of Fixture Bolt; at most 4 are allowed.",
      );
      const lines = [...(await openReport(reportTarget)).querySelectorAll(".deck-legality-issues .deck-legality-card")];
      expect(lines.map((item) => item.textContent)).toEqual([
        "5 copies of Fixture Bolt; at most 4 are allowed.",
        "Fixture Twin is banned in Modern.",
      ]);
    });

    it("says Not legal yet while the main deck is short", async () => {
      const { line } = await show(
        modernReport("illegal", [
          finding("illegal", "deck-size", "The mainboard contains 59 cards; expected at least 60."),
        ]),
        { playableQuantity: 59 },
      );
      expect(line).toContain("59 cards");
      expect(line).toContain("Not legal yet");
    });

    it.each([
      [
        "no profile",
        { state: "unavailable", reason: "no-active-profile", deckId, deckVersionId: versionId, deckRevision: 4 },
        200,
        "The Modern rules are not installed in this store yet.",
      ],
      [
        "unknown card",
        modernReport("unknown", [
          finding(
            "unknown",
            "card-legality-unknown",
            "The installed card data does not say whether Fixture Bolt is legal in Modern.",
          ),
        ]),
        200,
        "does not say whether Fixture Bolt is legal in Modern.",
      ],
      ["failed read", { error: "down" }, 500, "Validation could not be checked."],
    ])("is Unknown with the reason, never a pass: %s", async (_name, body, status, reason) => {
      const { line } = await show(body, { status });
      expect(line).toContain("Unknown");
      expect(line).not.toContain("Legal");
      await act(async () => container!.querySelector<HTMLButtonElement>(".deck-validation-state-trigger")!.click());
      expect(document.body.textContent).toContain(reason);
    });
  });

  it("validates the saved version after a change, hides the result on an edit and restores it on undo", async () => {
    const base = evaluated();
    const valid = { ...base, result: { ...base.result, state: "valid" as const, issues: [] } };
    const flushPending = vi.fn(async () => versionId);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(valid)),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const incomplete = [fixtureCommander];
    await act(async () => {
      root!.render(validationSummary({ entries: incomplete, playableQuantity: 99, flushPending }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-validation-validate")).toBeNull();

    const complete = [...incomplete, fixtureCard("card-100")];
    await act(async () => {
      root!.render(validationSummary({ entries: complete, playableQuantity: 100, flushPending }));
    });
    const validate = container.querySelector<HTMLButtonElement>(".deck-validation-validate");
    expect(validate?.textContent).toBe("Validate");
    await act(async () => validate!.click());
    expect(flushPending).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".deck-validation-state--valid")?.textContent).toBe("Legal");
    expect(container.querySelector(".deck-validation-popover")).toBeNull();
    expect(container.querySelector(".deck-validation-validate")).toBeNull();

    await act(async () => {
      root!.render(
        validationSummary({ entries: [...complete, fixtureCard("card-101")], playableQuantity: 101, flushPending }),
      );
    });
    expect(container.querySelector(".deck-validation-state--valid")).toBeNull();
    expect(container.querySelector(".deck-validation-validate")).not.toBeNull();

    await act(async () => {
      root!.render(validationSummary({ entries: complete, playableQuantity: 100, flushPending }));
    });
    expect(container.querySelector(".deck-validation-state--valid")?.textContent).toBe("Legal");
    expect(container.querySelector(".deck-validation-validate")).toBeNull();
  });

  describe("Validate with an unsaved draft (#1673)", () => {
    const entries = [fixtureCommander, ...Array.from({ length: 100 }, (_, index) => fixtureCard(`card-${index}`))];
    const dialog = () => document.querySelector("dialog");
    const dialogButton = (name: string) =>
      [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((item) => item.textContent === name);
    const validateButton = () => container!.querySelector<HTMLButtonElement>(".deck-validation-validate")!;
    async function mount(flushPending: (saveDraft: boolean) => Promise<string | undefined>, draftUnsaved = true) {
      const fetchMock = vi.fn(async (_url: string) => Response.json(evaluatedAs("valid", [])));
      vi.stubGlobal("fetch", fetchMock);
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(validationSummary({ entries, playableQuantity: 101, flushPending, draftUnsaved }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      fetchMock.mockClear();
      return fetchMock;
    }

    it("asks first, and Cancel or Escape leaves the draft and the focus on Validate without writing or checking", async () => {
      const flushPending = vi.fn(async () => versionId);
      const fetchMock = await mount(flushPending);
      validateButton().focus();
      await act(async () => validateButton().click());
      expect(dialog()?.getAttribute("aria-labelledby")).not.toBeNull();
      expect(dialog()?.textContent).toContain("Save and validate?");
      expect(document.activeElement).toBe(dialogButton("Cancel"));
      expect(flushPending).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => dialogButton("Cancel")!.click());
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(validateButton());

      await act(async () => validateButton().click());
      await act(async () => {
        dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));
      });
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(validateButton());
      expect(flushPending).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("Save and validate asks the page to save the draft once, then checks that saved version once", async () => {
      const saved = deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000003");
      const flushPending = vi.fn(async () => saved);
      const fetchMock = await mount(flushPending);
      fetchMock.mockImplementation(async () => Response.json({ ...evaluatedAs("valid", []), deckVersionId: saved }));
      await act(async () => validateButton().click());
      await act(async () => dialogButton("Save and validate")!.click());
      expect(flushPending).toHaveBeenCalledTimes(1);
      expect(flushPending).toHaveBeenCalledWith(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toContain(`versionId=${saved}`);
      expect(dialog()).toBeNull();
    });

    it("never writes or asks when nothing is unsaved: Validate only waits for a write already in flight", async () => {
      const flushPending = vi.fn(async () => versionId);
      const fetchMock = await mount(flushPending, false);
      await act(async () => validateButton().click());
      expect(dialog()).toBeNull();
      expect(flushPending).toHaveBeenCalledWith(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("checks nothing and keeps Validate when the save failed or the draft moved on while saving", async () => {
      const unavailable = vi.fn(async () => undefined);
      const fetchMock = await mount(unavailable);
      await act(async () => validateButton().click());
      await act(async () => dialogButton("Save and validate")!.click());
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(container!.querySelector(".deck-validation-state--unknown")).toBeNull();
      expect(validateButton()).not.toBeNull();
    });
  });

  it("shows one issue with no toggle and no popover", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(evaluated())),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 99 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander, fixtureCard("card-100")], playableQuantity: 100 }));
    });
    await act(async () => container!.querySelector<HTMLButtonElement>(".deck-validation-validate")!.click());
    expect(container.querySelector(".deck-validation-state--invalid")?.textContent).toBe("Not legal · 1 issue");
    expect(container.querySelector(".deck-validation-popover")).toBeNull();
    const block = container.querySelector(".deck-issues")!;
    expect(block.querySelector(".deck-issues-label")?.textContent).toBe("Issues 1");
    expect([...block.querySelectorAll(".deck-issues-list li")].map((item) => item.textContent)).toEqual([
      "A card has more copies than this deck allows.",
    ]);
    expect(block.querySelector(".deck-issues-toggle")).toBeNull();
    expect(container.querySelector(".deck-validation-state-trigger")).toBeNull();
  });

  it("collapses three issues to one and toggles with Show 2 more, the header status and Show less", async () => {
    const duplicateOracleId = oracleIdSchema.parse("50000000-0000-4000-8000-000000000023");
    const offColorOracleId = oracleIdSchema.parse("50000000-0000-4000-8000-000000000024");
    // The unresolved-fact issue stays out of the user-facing count and list (D127).
    const result = evaluatedAs("invalid", ["commander-shape", "duplicate-name", "off-color", "card-color-unknown"]);
    result.result.issueOracleIds = { "duplicate-name": [duplicateOracleId], "off-color": [offColorOracleId] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(result)),
    );
    const entries = [
      namedCard("commander-1", "Commander One", "50000000-0000-4000-8000-000000000021", "commander"),
      namedCard("commander-2", "Commander Two", "50000000-0000-4000-8000-000000000022", "commander"),
      namedCard("card-3", "Card Three", duplicateOracleId),
      namedCard("card-4", "Card Four", offColorOracleId),
    ];
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(validationSummary({ entries, playableQuantity: 100, storedValidation: result }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const status = container.querySelector(".deck-validation-state--invalid")!;
    expect(status.textContent).toBe("Not legal · 3 issues");
    const list = container.querySelector<HTMLUListElement>(".deck-issues-list")!;
    const sentences = () => [...list.querySelectorAll("li")].map((item) => item.textContent);
    expect(sentences()).toEqual(["Commander One and Commander Two cannot lead the deck together."]);
    const toggle = container.querySelector<HTMLButtonElement>(".deck-issues-toggle")!;
    expect(toggle.textContent).toBe("Show 2 more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(list.id);
    expect(container.querySelector(".deck-validation-popover")).toBeNull();

    await act(async () => toggle.click());
    expect(sentences()).toEqual([
      "Commander One and Commander Two cannot lead the deck together.",
      "Card Three has more copies than this deck allows.",
      "Card Four is outside the Commander's color identity.",
    ]);
    expect(toggle.textContent).toBe("Show less");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const statusToggle = status.querySelector<HTMLButtonElement>(".deck-validation-state-trigger")!;
    expect(statusToggle.getAttribute("aria-expanded")).toBe("true");

    await act(async () => toggle.click());
    expect(sentences()).toHaveLength(1);
    await act(async () => statusToggle.click());
    expect(sentences()).toHaveLength(3);
  });

  it("opens and closes the reasons popover by pointer and keyboard, and Fix now opens card data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(evaluatedAs("unknown", ["copy-facts-unknown", "card-color-unknown"]))),
    );
    const pushState = vi.spyOn(window.history, "pushState");
    const navigated = vi.fn();
    window.addEventListener("hashchange", navigated);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        validationSummary({
          entries: [fixtureCommander, fixtureCard("card-100")],
          playableQuantity: 100,
          storedValidation: evaluatedAs("unknown", ["copy-facts-unknown", "card-color-unknown"]),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const trigger = container.querySelector<HTMLButtonElement>(".deck-validation-state-trigger")!;
    const popover = () => container!.querySelector(".deck-validation-popover");
    expect(trigger.textContent).toBe("Unknown");
    expect(popover()).toBeNull();

    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(popover()?.getAttribute("role")).toBe("group");
    expect(popover()?.getAttribute("aria-label")).toBe("Why validation is unknown");
    expect(
      [...popover()!.querySelectorAll(".deck-validation-reasons > li > strong")].map((item) => item.textContent),
    ).toEqual([
      "Card type or copy-permission facts are incomplete.",
      "A playable card's sourced color identity is unavailable.",
    ]);

    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(popover()).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(popover()).toBeNull();

    await act(async () => trigger.click());
    await act(async () => trigger.click());
    expect(popover()).toBeNull();

    await act(async () => trigger.click());
    const fixButtons = popover()!.querySelectorAll<HTMLButtonElement>(".deck-validation-fix");
    expect(fixButtons).toHaveLength(2);
    const from = window.location.hash;
    await act(async () => fixButtons[0]!.click());
    expect(pushState).toHaveBeenCalledWith({ settingsFrom: from }, "", "#settings/card-data");
    expect(navigated).toHaveBeenCalled();
    expect(popover()).toBeNull();
    window.removeEventListener("hashchange", navigated);
    pushState.mockRestore();
  });

  it("jumps to the first unmatched card for an unresolved identity and leaves Fix now out when nothing is actionable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(evaluatedAs("unknown", ["identity-unknown"]))),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const unmatched = unmatchedCard("card-unmatched");
    const row = document.createElement("div");
    row.tabIndex = 0;
    row.dataset.entryId = unmatched.entryId;
    document.body.append(row);
    await act(async () => {
      root!.render(
        validationSummary({
          entries: [fixtureCommander, unmatched],
          playableQuantity: 100,
          storedValidation: evaluatedAs("unknown", ["identity-unknown"]),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const trigger = container.querySelector<HTMLButtonElement>(".deck-validation-state-trigger")!;
    await act(async () => trigger.click());
    const fix = container.querySelector<HTMLButtonElement>(".deck-validation-popover .deck-validation-fix")!;
    expect(fix.textContent).toBe("Fix now");
    await act(async () => fix.click());
    expect(container.querySelector(".deck-validation-popover")).toBeNull();
    expect(document.activeElement).toBe(row);
    row.remove();
  });

  it("keeps Unknown without a green result when validation fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 99 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander, fixtureCard("card-100")], playableQuantity: 100 }));
    });
    await act(async () => container!.querySelector<HTMLButtonElement>(".deck-validation-validate")!.click());
    expect(container.querySelector(".deck-validation-state--valid")).toBeNull();
    expect(container.querySelector(".deck-validation-state--unknown")?.textContent).toBe("Unknown");
    await act(async () => container!.querySelector<HTMLButtonElement>(".deck-validation-state-trigger")!.click());
    expect(container.querySelector(".deck-validation-popover")?.textContent).toContain("could not be checked");
    expect(container.querySelector(".deck-validation-popover .deck-validation-fix")).toBeNull();
  });

  it("opens the no-format Card data issues popover without a Fix now for an unmatchable identity", async () => {
    const base = evaluated();
    const noFormat = {
      ...base,
      result: {
        schemaVersion: 1,
        state: "unknown",
        format: "no-format",
        playableQuantity: 100,
        issues: ["identity-unknown"],
      },
    } as CommanderDeckValidationResponse;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(noFormat)),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DeckValidationSummary
          entries={[fixtureCard("card-1")]}
          deckId={deckId}
          versionId={versionId}
          revision={4}
          format="no-format"
          storedValidation={noFormat}
          playableQuantity={1}
          reportTarget={null}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const trigger = container.querySelector<HTMLButtonElement>(".deck-validation-state-trigger")!;
    expect(container.querySelector(".deck-validation-popover")).toBeNull();
    await act(async () => trigger.click());
    expect(container.querySelector(".deck-validation-popover")?.getAttribute("aria-label")).toBe("Card data issues");
    expect(container.querySelector(".deck-validation-popover")?.textContent).toContain(
      "One or more card identities are unresolved.",
    );
    expect(container.querySelector(".deck-validation-popover .deck-validation-fix")).toBeNull();
  });

  it("keeps the issues list and its toggle out of an incomplete deck's Not legal yet status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(evaluated())),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 37 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-validation-state--in-progress")?.textContent).toBe("Not legal yet");
    expect(container.querySelector(".deck-issues")).toBeNull();
    expect(container.querySelector(".deck-validation-state-trigger")).toBeNull();
  });

  it("uses the draft card count for the Incomplete gate immediately", async () => {
    const base = evaluated();
    const valid = { ...base, result: { ...base.result, state: "valid" as const, issues: [] } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(valid)),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 100, storedValidation: valid }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector(".deck-validation-state--valid")?.textContent).toBe("Legal");
    await act(async () => {
      root!.render(validationSummary({ entries: [fixtureCommander], playableQuantity: 37 }));
    });
    expect(container.querySelector(".deck-validation-state--valid")).toBeNull();
    expect(container.querySelector(".deck-validation-state--in-progress")?.textContent).toBe("Not legal yet");
    expect(container.querySelector(".deck-validation-line")?.textContent).toContain("37/100 cards");
    const trigger = container.querySelector<HTMLElement>(".deck-validation-status-help-trigger")!;
    await act(async () => trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("63 more cards");
  });

  it("rejects cross-deck and stale-version responses", () => {
    expect(assertValidationResponseTarget(evaluated(), deckId, versionId)).toEqual(evaluated());
    expect(() =>
      assertValidationResponseTarget(
        { ...evaluated(), deckId: deckIdSchema.parse("20000000-0000-4000-8000-000000000001") },
        deckId,
        versionId,
      ),
    ).toThrow("another deck");
    expect(() =>
      assertValidationResponseTarget(
        { ...evaluated(), deckVersionId: deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002") },
        deckId,
        versionId,
      ),
    ).toThrow("another saved version");
  });
});
