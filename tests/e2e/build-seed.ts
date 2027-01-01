import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

export async function seedDeck(page: Page, title: string, cardCount = 1, longStacks = false) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entryId = randomUUID();
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: Array.from({ length: cardCount }, (_, index) => {
            const number = index + 1;
            const suffix = String(number).padStart(12, "0");
            return {
              entryId: index === 0 ? entryId : randomUUID(),
              board: longStacks && index >= 41 ? "sideboard" : "mainboard",
              name: `Fixture Art 0${number}`,
              quantity: index === 0 ? 2 : 1,
              identity: longStacks
                ? { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" }
                : { state: "known", oracleId: `40000000-0000-4000-8000-${suffix}` },
              printing: longStacks
                ? { state: "unlocked" }
                : {
                    state: "printing",
                    printingId: `30000000-0000-4000-8000-${suffix}`,
                    finish: { state: "exact", value: "nonfoil" },
                  },
            };
          }),
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return { deckId: document.deckId as string, originalVersionId: document.version.versionId as string, entryId };
}

export type SeedDeckEntry = {
  entryId?: string;
  name: string;
  quantity: number;
  board: "commander" | "mainboard" | "sideboard";
  oracleId: string;
  printingId: string;
};

/** Seeds a deck with exact entries when a spec needs named card facts rather than Fixture Art NN. */
export async function seedDeckEntries(page: Page, title: string, entries: SeedDeckEntry[]) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const savedVersion = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
      document: {
        ...saved.document,
        version: {
          ...saved.document.version,
          entries: entries.map((entry) => ({
            entryId: entry.entryId ?? randomUUID(),
            board: entry.board,
            name: entry.name,
            quantity: entry.quantity,
            identity: { state: "known", oracleId: entry.oracleId },
            printing: {
              state: "printing",
              printingId: entry.printingId,
              finish: { state: "exact", value: "nonfoil" },
            },
          })),
        },
      },
    },
  });
  expect(savedVersion.ok(), await savedVersion.text()).toBe(true);
  return { deckId: saved.document.deckId as string };
}
