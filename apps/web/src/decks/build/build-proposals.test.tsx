// @vitest-environment happy-dom
import { type DeckEntry, type DeckKitProposal, type DeckKitProposalsResult, deckEntrySchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyProposalsToEntries, BuildProposals } from "./build-proposals.js";
import { TokenCardOpenContext, type TokenCardOpen } from "./build-tokens-section.js";

const oracleId = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const entry = (name: string, quantity: number, board: DeckEntry["board"] = "mainboard") =>
  deckEntrySchema.parse({
    entryId: crypto.randomUUID(),
    name,
    quantity,
    board,
    identity: { state: "known", oracleId: oracleId(99) },
    printing: { state: "unlocked" },
  });
const proposal = (cut: string, add: string, number: number | null): DeckKitProposal => ({
  id: `${cut}->${add}`,
  status: "provisional",
  cut: { name: cut, quantity: 1 },
  add: { name: add, oracleId: number === null ? null : oracleId(number), priceUsd: null },
  target: { label: "ramp", before: 3, after: 4, improved: true },
  reasonSummary: number === null ? null : "Adds the ramp this deck is missing.",
  rationale: ["ramp 3 → 4 (floor 4)"],
  provisionalReasons: ["Unreviewed role tags."],
});
const entries = [entry("Plains", 2), entry("Wind Drake", 1), entry("Wind Drake", 1, "maybeboard")];
const proposals = [
  proposal("Plains", "Sol Ring", 1),
  proposal("Wind Drake", "Sol Ring", 1),
  proposal("Wind Drake", "Arcane Signet", 2),
  proposal("Plains", "Mind Stone", null),
];
const result: DeckKitProposalsResult = {
  status: "ok",
  proposals,
  pins: {
    kit: { libSha256: "sha256:kit" },
    cardData: { sha256: "sha256:cards" },
    profile: { id: "commander", version: "1", hash: "sha256:profile" },
  },
};

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let appendConstructionRevision: ReturnType<typeof vi.fn<(entries: DeckEntry[], success: string) => Promise<string>>>;
let onOpenCard: ReturnType<typeof vi.fn<TokenCardOpen>>;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim().startsWith(label))!;
const named = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const stage = (cut: string, add: string) => named(`Stage Cut ${cut} → Add ${add}`);
const click = async (element: HTMLElement) => act(async () => element.click());

async function render(versionId = "version-a") {
  await act(async () =>
    root.render(
      <TokenCardOpenContext.Provider value={onOpenCard}>
        <BuildProposals
          deckId="deck-a"
          versionId={versionId}
          entries={entries}
          canApply
          appendConstructionRevision={appendConstructionRevision}
          reloadDeck={async () => {}}
        />
      </TokenCardOpenContext.Provider>,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.startsWith("/api/collection/printing-counts")
        ? Response.json({
            counts: [
              {
                printingId: "20000000-0000-4000-8000-000000000001",
                finish: "nonfoil",
                quantity: 2,
                holders: [
                  {
                    kind: "binder",
                    collectionId: "70000000-0000-4000-8000-000000000001",
                    displayName: "Binder",
                    quantity: 2,
                  },
                ],
              },
            ],
          })
        : Response.json(result),
    ),
  );
  appendConstructionRevision = vi.fn(async (_entries, success) => success);
  onOpenCard = vi.fn<TokenCardOpen>();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("fetches on expand, shows the untested notice, and renders every swap without Provisional wording", async () => {
  await render();
  expect(button("Suggested swaps").getAttribute("aria-expanded")).toBe("false");
  expect(container.textContent).not.toContain("Swaps are untested and may not perform well.");
  expect(fetch).not.toHaveBeenCalled();
  await click(button("Suggested swaps"));
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/proposals?versionId=version-a", expect.anything());
  expect(container.textContent).toContain("Swaps are untested and may not perform well.");
  expect(container.querySelectorAll(".build-proposal-swap")).toHaveLength(4);
  expect(stage("Plains", "Sol Ring")).toBeTruthy();
  const firmRow = stage("Plains", "Sol Ring").closest("li");
  expect(firmRow?.querySelector(".build-proposal-reason small")?.textContent).toBe(
    "Adds the ramp this deck is missing.",
  );
  expect(firmRow?.querySelectorAll(".build-proposal-supplement")).toHaveLength(1);
  expect(container.textContent).not.toMatch(/provisional/i);
  expect(container.textContent).not.toContain("ramp 3 → 4");
  expect(container.textContent).not.toContain("Unreviewed role tags.");
  expect(stage("Plains", "Mind Stone").closest("li")?.querySelector(".build-proposal-reason")).toBeNull();
  expect(container.textContent).toContain("Staged: 0 of 4");
  expect(stage("Plains", "Mind Stone").disabled).toBe(true);
  expect(container.textContent).toContain("Not in the app's card data");

  await click(button("Suggested swaps"));
  expect(container.textContent).not.toContain("Swaps are untested and may not perform well.");
  await click(button("Suggested swaps"));
  expect(container.textContent).toContain("Swaps are untested and may not perform well.");
});

it("shows lazy cut and add pictures with readable names, falling back to the card name", async () => {
  const cutPrintingId = "30000000-0000-4000-8000-000000000001";
  const addPrintingId = "30000000-0000-4000-8000-000000000002";
  const pictured = proposal("Plains", "Sol Ring", 1);
  pictured.cut.printingId = cutPrintingId;
  pictured.add.printingId = addPrintingId;
  const body: DeckKitProposalsResult = { ...result, proposals: [pictured, proposal("Wind Drake", "Arcane Signet", 2)] };
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).startsWith("/api/collection/printing-counts")
      ? new Response("fail", { status: 500 })
      : Response.json(body),
  );
  await render();
  await click(button("Suggested swaps"));

  const row = stage("Plains", "Sol Ring").closest("li")!;
  const cut = row.querySelector<HTMLImageElement>(".build-proposal-art--cut img")!;
  expect(cut.getAttribute("src")).toBe(`/api/images/${cutPrintingId}/-1/normal`);
  expect(cut.getAttribute("alt")).toBe("Cut Plains");
  expect(cut.getAttribute("loading")).toBe("lazy");
  const add = row.querySelector<HTMLImageElement>(".build-proposal-art--add img")!;
  expect(add.getAttribute("src")).toBe(`/api/images/${addPrintingId}/-1/normal`);
  expect(add.getAttribute("alt")).toBe("Add Sol Ring");
  expect(add.getAttribute("loading")).toBe("lazy");
  expect(row.querySelector("figcaption del")?.getAttribute("title")).toBe("Plains");
  expect(row.querySelector("figcaption strong")?.getAttribute("title")).toBe("Sol Ring");

  const cutButton = row.querySelector<HTMLButtonElement>(".build-proposal-art--cut .build-proposal-open")!;
  await click(cutButton);
  expect(onOpenCard).toHaveBeenLastCalledWith(
    { oracleId: oracleId(99), printingId: cutPrintingId },
    [
      expect.objectContaining({
        entryId: `Cut-${cutPrintingId}`,
        name: "Plains",
        oracleId: oracleId(99),
        printingId: cutPrintingId,
        editable: false,
        printingLocked: true,
      }),
    ],
    0,
  );
  const addButton = row.querySelector<HTMLButtonElement>(".build-proposal-art--add .build-proposal-open")!;
  await click(addButton);
  expect(onOpenCard).toHaveBeenLastCalledWith(
    { oracleId: oracleId(1), printingId: addPrintingId },
    [expect.objectContaining({ entryId: `Add-${addPrintingId}`, name: "Sol Ring", oracleId: oracleId(1) })],
    0,
  );

  const unknown = stage("Wind Drake", "Arcane Signet").closest("li")!;
  expect(unknown.querySelectorAll("img")).toHaveLength(0);
  expect(unknown.querySelector(".build-proposal-art--cut .build-proposal-art-fallback")?.textContent).toBe(
    "Wind Drake",
  );
  expect(unknown.querySelector(".build-proposal-art--add .build-proposal-art-fallback")?.textContent).toBe(
    "Arcane Signet",
  );
  const fallbackButton = unknown.querySelector<HTMLButtonElement>(".build-proposal-art--add .build-proposal-open")!;
  await click(fallbackButton);
  expect(onOpenCard).toHaveBeenLastCalledWith(
    { oracleId: oracleId(2) },
    [expect.objectContaining({ name: "Arcane Signet", oracleId: oracleId(2), printingLocked: false })],
    0,
  );

  await act(async () => cut.dispatchEvent(new Event("error")));
  expect(row.querySelector(".build-proposal-art--cut img")).toBeNull();
  expect(row.querySelector(".build-proposal-art--cut .build-proposal-art-fallback")?.textContent).toBe("Plains");
  await click(row.querySelector<HTMLButtonElement>(".build-proposal-art--cut .build-proposal-open")!);
  expect(onOpenCard).toHaveBeenCalledTimes(4);
});

it("blocks a conflicting stage and saves two compatible swaps once", async () => {
  await render();
  await click(button("Suggested swaps"));
  await click(stage("Plains", "Sol Ring"));
  expect(stage("Wind Drake", "Sol Ring").disabled).toBe(true);
  expect(container.textContent).toContain("Shares a card with a staged change");
  await click(stage("Wind Drake", "Arcane Signet"));
  await click(button("Apply 2 swaps"));
  expect(appendConstructionRevision).toHaveBeenCalledExactlyOnceWith(
    [
      { ...entries[0], quantity: 1 },
      entries[2],
      expect.objectContaining({
        name: "Sol Ring",
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: oracleId(1) },
        printing: { state: "unlocked" },
      }),
      expect.objectContaining({
        name: "Arcane Signet",
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: oracleId(2) },
      }),
    ],
    "Applied 2 proposed changes.",
  );
  expect(entries[0]?.quantity).toBe(2);
});

it("blocks Apply for a stale source and refreshes against the current version", async () => {
  await render();
  await click(button("Suggested swaps"));
  await click(stage("Plains", "Sol Ring"));
  await render("version-b");
  expect(button("Apply 1 swap").disabled).toBe(true);
  expect(container.textContent).toContain("The deck changed since these proposals. Refresh to update them.");
  await click(button("Apply 1 swap"));
  expect(appendConstructionRevision).not.toHaveBeenCalled();
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/proposals"))).toHaveLength(1);
  await click(button("Refresh"));
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/proposals?versionId=version-b", expect.anything());
  expect(container.textContent).toContain("Staged: 0 of 4");
});

it("skips a row into a Skipped group, restores it, and undoes a staged row", async () => {
  await render();
  await click(button("Suggested swaps"));
  await click(named("Skip Cut Plains → Add Sol Ring"));
  expect(container.textContent).toContain("Skipped (1)");
  expect(stage("Plains", "Sol Ring")).toBeNull();
  expect(stage("Wind Drake", "Sol Ring").disabled).toBe(false);
  await click(named("Restore Cut Plains → Add Sol Ring"));
  expect(container.textContent).not.toContain("Skipped (");
  await click(stage("Plains", "Sol Ring"));
  const stagedRow = named("Undo staging Cut Plains → Add Sol Ring").closest(".build-proposal-actions");
  expect(stagedRow?.textContent).toContain("Staged");
  expect(stagedRow?.querySelector("svg")).not.toBeNull();
  expect(container.textContent).toContain("Staged: 1 of 4");
  await click(named("Undo staging Cut Plains → Add Sol Ring"));
  expect(container.textContent).toContain("Staged: 0 of 4");
  expect(button("Apply 0 swaps").disabled).toBe(true);
});

it("shows price and owned count only when known, and survives a failed owned read", async () => {
  const priced = proposal("Plains", "Sol Ring", 1);
  priced.add.priceUsd = "1.25";
  const body: DeckKitProposalsResult = { ...result, proposals: [priced, proposal("Wind Drake", "Arcane Signet", 2)] };
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).startsWith("/api/collection/printing-counts")
      ? String(url).includes(oracleId(1))
        ? Response.json({
            counts: [
              {
                printingId: "20000000-0000-4000-8000-000000000001",
                finish: "nonfoil",
                quantity: 2,
                holders: [
                  {
                    kind: "binder",
                    collectionId: "70000000-0000-4000-8000-000000000001",
                    displayName: "Binder",
                    quantity: 2,
                  },
                ],
              },
            ],
          })
        : new Response("fail", { status: 500 })
      : Response.json(body),
  );
  await render();
  await click(button("Suggested swaps"));
  expect(container.textContent).toContain("$1.25 · Owned: 2");
  const supplement = container.querySelector(".build-proposal-supplement");
  expect(supplement?.textContent).toBe("$1.25 · Owned: 2");
  expect(supplement?.querySelector("small")).toBeTruthy();
  expect(container.textContent).toContain("Arcane Signet");
  expect(container.textContent).not.toContain("Unknown");
  expect(container.textContent?.match(/Owned:/g)).toHaveLength(1);
  expect(container.textContent?.match(/\$/g)).toHaveLength(1);
});

it("rejects a cut missing from the mainboard", () => {
  expect(() => applyProposalsToEntries([entries[2]!], [proposals[2]!])).toThrow(
    "Cannot cut Wind Drake from the mainboard.",
  );
});

it("adds the API's default printing as a changeable exact printing, else leaves the entry unlocked (#1009)", () => {
  const printingId = "20000000-0000-4000-8000-000000000001";
  const withPrinting = proposal("Plains", "Sol Ring", 1);
  withPrinting.add.printingId = printingId;
  const [, added] = applyProposalsToEntries([entries[0]!, entries[1]!], [withPrinting]).slice(-2);
  expect(added?.printing).toEqual({ state: "printing", printingId, finish: { state: "any" } });
  expect(applyProposalsToEntries(entries, [proposal("Plains", "Sol Ring", 1)]).at(-1)?.printing).toEqual({
    state: "unlocked",
  });
});
