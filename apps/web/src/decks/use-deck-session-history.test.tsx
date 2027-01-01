// @vitest-environment happy-dom
import {
  type CatalogReviewBinding,
  type DeckDocument,
  deckDocumentSchema,
  deckEntrySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDeckSession } from "./use-deck-session.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const deckId = "10000000-0000-4000-8000-000000000001";
const version1 = "20000000-0000-4000-8000-000000000001";
const entryId = "30000000-0000-4000-8000-000000000001";
const oracleId = "40000000-0000-4000-8000-000000000001";
const printingId = "50000000-0000-4000-8000-000000000001";
const unknown = { state: "unknown", reason: "not-provided" } as const;
const review: CatalogReviewBinding = {
  version: 1,
  storeId: "70000000-0000-4000-8000-000000000001",
  generationId: "70000000-0000-4000-8000-000000000002",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: "70000000-0000-4000-8000-000000000003",
};

function makeDeck(
  versionId: string,
  title: string,
  format: DeckDocument["version"]["format"] = "commander-paper-multiplayer",
  quantity = 1,
): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-12-10T00:00:00Z",
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-12-10T00:00:00Z",
      title,
      format,
      notes: "",
      entries: [
        deckEntrySchema.parse({
          entryId,
          name: "Fixture Card",
          board: "mainboard",
          quantity,
          identity: { state: "known", oracleId },
          printing: { state: "printing", printingId, finish: { state: "exact", value: "nonfoil" } },
        }),
      ],
      preferences: {
        schemaVersion: 1,
        budget: unknown,
        collectionMode: unknown,
        availability: unknown,
        strategy: unknown,
        normalizedStrategyTags: unknown,
        powerIntent: unknown,
        complexity: unknown,
        proxies: unknown,
        infiniteCombos: unknown,
        tutors: unknown,
        reservedList: unknown,
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: unknown,
          allowedFinishes: unknown,
          conditions: unknown,
        },
        socialPolicy: neutralSocialPolicy(),
      },
    },
  });
}

const otherId = "10000000-0000-4000-8000-000000000002";
const document = makeDeck(version1, "Deck A");
const summary = (revision: number) => ({
  versionId: revision === 1 ? version1 : "20000000-0000-4000-8000-000000000002",
  revision,
  previousVersionId: null,
  createdAt: document.createdAt,
  title: "Deck",
  active: true,
});
let root: Root;
let container: HTMLDivElement;
let session: ReturnType<typeof useDeckSession>;
let route = deckId;
let historyResponses: Array<Promise<Response>>;
let documentStatus: number;
function Harness() {
  session = useDeckSession({ deckId: route, writeToken: "t" } as Parameters<typeof useDeckSession>[0]);
  return null;
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
};
const render = async () => {
  await act(async () => root.render(<Harness />));
  await settle();
};
beforeEach(() => {
  route = deckId;
  documentStatus = 200;
  historyResponses = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith("/versions"))
        return await (historyResponses.shift() ?? Promise.resolve(Response.json({ versions: [summary(1)] })));
      if (path === `/api/decks/${deckId}` || path === `/api/decks/${otherId}`)
        return documentStatus === 200
          ? Response.json({
              document: { ...document, deckId: path.endsWith(otherId) ? otherId : deckId },
              catalogReview: review,
            })
          : Response.json({ error: "unavailable" }, { status: documentStatus });
      return Response.json({}, { status: 500 });
    }),
  );
  container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
describe("independent deck history", () => {
  it("opens the document while history is delayed and preserves the draft when history arrives", async () => {
    const slow = Promise.withResolvers<Response>();
    historyResponses.push(slow.promise);
    await render();
    expect(session.deckStatus).toBe("ready");
    expect(session.historyState).toBe("loading");
    expect(session.editsAllowed).toBe(true);
    const draft = { ...document, version: { ...document.version, title: "Draft" } };
    await act(async () => session.setDraftDocument(draft));
    await act(async () => slow.resolve(Response.json({ versions: [summary(1)] })));
    await settle();
    expect(session.activeDocument?.version.title).toBe("Draft");
    expect(session.historyState).toBe("ready");
  });
  it("keeps the deck available after history fails and retries history without resetting the draft", async () => {
    historyResponses.push(Promise.resolve(Response.json({}, { status: 503 })));
    await render();
    expect(session.deckStatus).toBe("ready");
    expect(session.historyState).toBe("failed");
    const draft = { ...document, version: { ...document.version, title: "Draft" } };
    await act(async () => session.setDraftDocument(draft));
    await act(async () => session.loadHistory(deckId));
    expect(session.historyState).toBe("ready");
    expect(session.activeDocument?.version.title).toBe("Draft");
  });
  it("rejects older history after a newer refresh and a deck switch", async () => {
    const slow = Promise.withResolvers<Response>();
    historyResponses.push(slow.promise);
    await render();
    const firstRead = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/versions"));
    expect(firstRead?.[1]?.signal?.aborted).toBe(false);
    historyResponses.push(Promise.resolve(Response.json({ versions: [summary(2)] })));
    await act(async () => session.loadHistory(deckId));
    await act(async () => slow.resolve(Response.json({ versions: [summary(1)] })));
    await settle();
    expect(session.versions[0]?.revision).toBe(2);
    const stale = Promise.withResolvers<Response>();
    historyResponses.push(stale.promise);
    await act(async () => {
      void session.loadHistory(deckId);
    });
    route = otherId;
    await render();
    expect(firstRead?.[1]?.signal?.aborted).toBe(true);
    await act(async () => stale.resolve(Response.json({ versions: [summary(2)] })));
    await settle();
    expect(session.versions[0]?.revision).toBe(1);
  });
  it("keeps a failed document unavailable and permits retry", async () => {
    documentStatus = 503;
    await render();
    expect(session.deckStatus).toBe("offline");
    documentStatus = 200;
    await act(async () => session.loadDeck(deckId));
    expect(session.deckStatus).toBe("ready");
  });
});
