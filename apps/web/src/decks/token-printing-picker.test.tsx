// @vitest-environment happy-dom
import { tokenPrintingOptionsResponseSchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";
import type { SaveTokenPrinting, TokenPrintingTarget } from "./deck-screen-types.js";
import { TokenPrintingDialog } from "./token-printing-picker.js";
import { printingLanguageKey } from "../printing-language-preference.js";

const token: TokenPrintingTarget = {
  relatedScryfallId: "30000000-0000-4000-8000-000000000001",
  name: "Treasure",
  typeLine: "Token Artifact — Treasure",
};
const response = tokenPrintingOptionsResponseSchema.parse({
  options: [
    {
      printingId: "30000000-0000-4000-8000-000000000001",
      name: "Treasure",
      typeLine: "Token Artifact — Treasure",
      setCode: "tst",
      setName: "Test Fixture Set",
      collectorNumber: "T1",
      lang: "en",
      faceIndex: -1,
      imageUrl: "/api/images/30000000-0000-4000-8000-000000000001/-1/small",
    },
    {
      printingId: "30000000-0000-4000-8000-000000000002",
      name: "Treasure",
      typeLine: "Token Artifact — Treasure",
      setCode: "tmp",
      collectorNumber: "T2",
      lang: "en",
      faceIndex: 0,
      imageUrl: "/api/images/30000000-0000-4000-8000-000000000002/0/small",
    },
    {
      printingId: "30000000-0000-4000-8000-000000000003",
      name: "Treasure",
      typeLine: "Token Artifact — Treasure",
      setCode: "tmq",
      collectorNumber: "T3",
      lang: "ja",
      faceIndex: -1,
      imageUrl: "/api/images/30000000-0000-4000-8000-000000000003/-1/small",
    },
  ],
});

let container: HTMLElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let onSave: Mock<SaveTokenPrinting>;
let onClose: Mock<() => void>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  fetchMock = vi.fn(async () => Response.json(response));
  vi.stubGlobal("fetch", fetchMock);
  onSave = vi.fn<SaveTokenPrinting>(async () => "");
  onClose = vi.fn<() => void>();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => {
    root.render(<TokenPrintingDialog token={token} onSave={onSave} onClose={onClose} />);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

it("feeds the shared printing menu from the token listing and chooses one printing", async () => {
  await render();
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "/api/cards/token-printings?name=Treasure&typeLine=Token+Artifact+%E2%80%94+Treasure",
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(container.querySelector(".deck-printing-owned")).toBeNull();
  const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
  expect(dialog.getAttribute("aria-label")).toBe("Choose a printing for Treasure");
  expect(container.querySelectorAll(".deck-printing-sheet-card")).toHaveLength(2);
  expect(document.activeElement).toBe(dialog.querySelector("input[type=search]"));
  const second = container.querySelector<HTMLElement>('[data-printing-id="30000000-0000-4000-8000-000000000002"]')!;
  expect(second.textContent).toContain("#T2");
  await act(async () => second.querySelector<HTMLButtonElement>("button.deck-printing-choose")!.click());
  expect(onSave).toHaveBeenCalledWith(token, {
    relatedScryfallId: "30000000-0000-4000-8000-000000000002",
    name: "Treasure",
    typeLine: "Token Artifact — Treasure",
    image: { printingId: "30000000-0000-4000-8000-000000000002", faceIndex: 0 },
  });
  expect(onClose).toHaveBeenCalled();
});

it("keeps non-English token printings behind the language setting", async () => {
  await render();
  expect(container.querySelectorAll(".deck-printing-sheet-card")).toHaveLength(2);
  expect(container.querySelector('[data-printing-id="30000000-0000-4000-8000-000000000003"]')).toBeNull();

  await act(async () => root.unmount());
  window.localStorage.setItem(printingLanguageKey, "on");
  root = createRoot(container);
  await render();
  expect(container.querySelectorAll(".deck-printing-sheet-card")).toHaveLength(3);
  expect(container.querySelector('[data-printing-id="30000000-0000-4000-8000-000000000003"]')).not.toBeNull();
});

it("falls back to the token name when an option image is unavailable", async () => {
  await render();
  const image = container.querySelector<HTMLImageElement>(".deck-printing-sheet-art img")!;
  await act(async () => image.dispatchEvent(new Event("error")));
  expect(container.querySelector(".deck-printing-art-fallback")?.textContent).toBe("Treasure");
});

it("keeps the menu open and reports a failed save", async () => {
  onSave.mockResolvedValue("Deck editing is unavailable.");
  await render();
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-printing-id="30000000-0000-4000-8000-000000000001"] button.deck-printing-choose',
      )!
      .click(),
  );
  expect(container.querySelector("[role=status]")?.textContent).toBe("Deck editing is unavailable.");
  expect(onClose).not.toHaveBeenCalled();
});
