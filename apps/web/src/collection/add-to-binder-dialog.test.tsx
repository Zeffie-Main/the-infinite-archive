// @vitest-environment happy-dom
import { collectionConditionSchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCondition } from "../shared/formatting.js";
import { AddToBinderDialog, type AddToBinderCard, type AddToBinderResult } from "./add-to-binder-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};

const BINDER_ID = "22222222-2222-4222-8222-222222222222";
const NEW_BINDER_ID = "22222222-2222-4222-8222-222222222223";
const SNAPSHOT_ID = "55555555-5555-4555-8555-555555555555";
const NEW_SNAPSHOT_ID = "55555555-5555-4555-8555-555555555554";
const NEXT_SNAPSHOT_ID = "55555555-5555-4555-8555-555555555556";
const LOT_ID = "33333333-3333-4333-8333-333333333331";
const PRINTING_ID = "20000000-0000-4000-8000-000000000001";
const card: AddToBinderCard = {
  cardName: "Sol Ring",
  printingId: PRINTING_ID,
  finish: "foil",
  setCode: "tst",
  collectorNumber: "286",
  language: "en",
};
const binderRow = (collectionId = BINDER_ID, displayName = "Trade binder", head = SNAPSHOT_ID) => ({
  collectionId,
  displayName,
  kind: "manual",
  accentColor: null,
  coverImage: null,
  activeSnapshotId: head,
  totalLots: 1,
  totalQuantity: 1,
  currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
});
const overview = (displayName = "Trade binder", head = SNAPSHOT_ID) => ({
  state: "available",
  collections: [binderRow(BINDER_ID, displayName, head)],
});

type Write = { path: string; method: string; body: Record<string, unknown> };
let container: HTMLDivElement;
let root: Root;
let reads: string[];
let writes: Write[];
let postAnswer: () => Response | Promise<Response>;
let overviewAnswer: () => Response | Promise<Response>;
let createBinderAnswer: () => Response | Promise<Response>;
let createdBinders: Array<Record<string, unknown>>;
let results: AddToBinderResult[];

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 20)));
const dialog = () => container.querySelector("dialog");
const button = (name: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name,
  ) as HTMLButtonElement | undefined;
const innerDialog = () => container.querySelector<HTMLDialogElement>("dialog.binder-dialog");
const innerButton = (name: string) =>
  [...(innerDialog()?.querySelectorAll("button") ?? [])].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name,
  ) as HTMLButtonElement | undefined;
const fieldLabel = (text: string) =>
  [...dialog()!.querySelectorAll("label")].find((label) => label.textContent?.trim().startsWith(text))!;
const selectFor = (text: string) => fieldLabel(text).querySelector<HTMLSelectElement>("select")!;
const click = async (element: HTMLButtonElement | undefined) => {
  if (!element) throw new Error("missing button");
  await act(async () => element.click());
  await flush();
};
const input = () => dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!;
const select = () => dialog()!.querySelector<HTMLSelectElement>("select")!;
const type = async (element: HTMLInputElement | HTMLSelectElement, value: string) => {
  await act(async () => {
    const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};

async function render(cardValue: AddToBinderCard = card) {
  await act(async () =>
    root.render(
      <AddToBinderDialog
        card={cardValue}
        writeToken="token"
        onClose={() => {}}
        onDone={(result) => results.push(result)}
      />,
    ),
  );
  await flush();
}

beforeEach(() => {
  reads = [];
  writes = [];
  results = [];
  createdBinders = [];
  postAnswer = () => Response.json({ collectionId: BINDER_ID, snapshotId: NEXT_SNAPSHOT_ID, lotId: LOT_ID });
  overviewAnswer = () => Response.json(overview());
  createBinderAnswer = () =>
    Response.json({
      collectionId: NEW_BINDER_ID,
      displayName: "Fresh binder",
      accentColor: "#F44336",
      coverImage: null,
    });
  vi.stubGlobal("fetch", async (path: string, options?: RequestInit) => {
    const url = new URL(path, "http://127.0.0.1");
    if (options?.method === "POST" && url.pathname === "/api/collection/named/collections") {
      createdBinders.push(JSON.parse(String(options.body)) as Record<string, unknown>);
      return await createBinderAnswer();
    }
    if (options?.method === "POST") {
      writes.push({ path: url.pathname, method: options.method, body: JSON.parse(String(options.body)) });
      return await postAnswer();
    }
    reads.push(url.pathname);
    if (url.pathname === "/api/collection/named/collections") return await overviewAnswer();
    throw new Error(`unexpected read ${url.pathname}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("AddToBinderDialog", () => {
  it("shows the printing subtitle and condition list, and posts the chosen facts", async () => {
    await render();
    expect(dialog()!.querySelector("h2")?.textContent).toBe("Add Sol Ring");
    expect(dialog()!.querySelector(".sheet-subtitle")?.textContent).toBe("TST #286 · Foil · English");
    expect([...select().options].map((option) => option.textContent)).toEqual(
      collectionConditionSchema.options.map((option) => formatCondition(option)),
    );
    expect(select().value).toBe("near_mint");
    expect(input().value).toBe("1");
    expect(button("Add to binder")!.disabled).toBe(true);

    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    await type(input(), "2");
    await type(select(), "good");
    expect(button("Add to binder")!.disabled).toBe(false);
    await click(button("Add to binder"));

    expect(reads).toContain("/api/collection/named/collections");
    expect(writes).toEqual([
      {
        path: `/api/collection/named/collections/${BINDER_ID}/cards`,
        method: "POST",
        body: {
          expectedActiveSnapshotId: SNAPSHOT_ID,
          printingId: PRINTING_ID,
          finish: "foil",
          quantity: 2,
          condition: "good",
          language: "en",
        },
      },
    ]);
    expect(results).toEqual([
      { quantity: 2, binderName: "Trade binder", collectionId: BINDER_ID, snapshotId: NEXT_SNAPSHOT_ID },
    ]);
  });

  it("sends no language when the shown printing's language is unknown", async () => {
    await render({ ...card, language: undefined });
    expect(dialog()!.querySelector(".sheet-subtitle")?.textContent).toBe("TST #286 · Foil");
    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    await click(button("Add to binder"));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body).not.toHaveProperty("language");
  });

  it("posts once when the main button is clicked twice while saving", async () => {
    const gate = Promise.withResolvers<Response>();
    postAnswer = () => gate.promise;
    await render();
    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    const submit = button("Add to binder")!;
    await act(async () => {
      submit.click();
      submit.click();
    });
    await flush();
    expect(writes).toHaveLength(1);
    gate.resolve(Response.json({ collectionId: BINDER_ID, snapshotId: NEXT_SNAPSHOT_ID, lotId: LOT_ID }));
    await flush();
    expect(results).toHaveLength(1);
  });

  it("shows a 409 refusal, reloads the binders and keeps what was typed", async () => {
    postAnswer = () =>
      Response.json({ error: "This binder changed in another window. Reload it and try again." }, { status: 409 });
    await render();
    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    await type(input(), "3");
    await type(select(), "poor");
    await click(button("Add to binder"));

    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(
      "This binder changed in another window. Reload it and try again.",
    );
    expect(reads.filter((path) => path === "/api/collection/named/collections")).toHaveLength(2);
    expect(input().value).toBe("3");
    expect(select().value).toBe("poor");
    expect(results).toEqual([]);
    expect(button("Add to binder")!.disabled).toBe(false);
  });

  it("refuses a quantity that is not a whole number from 1 to 1,000,000", async () => {
    await render();
    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    for (const value of ["", "0", "-1", "1.5", "abc", "1000001"]) {
      await type(input(), value);
      expect(button("Add to binder")!.disabled, value).toBe(true);
      expect(input().getAttribute("aria-invalid"), value).toBe("true");
      expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe("Enter a whole number from 1 to 1,000,000.");
    }
    await click(button("Add to binder"));
    expect(writes).toHaveLength(0);
  });

  it("says there is no binder yet, offers the + control and keeps the main button disabled", async () => {
    overviewAnswer = () => Response.json({ state: "available", collections: [] });
    await render();
    expect(dialog()!.textContent).toContain("No binder yet. Use + to make one.");
    expect(dialog()!.textContent).not.toContain("You have no binder yet. Make one in Collections first.");
    expect(button("New binder")).toBeDefined();
    expect(button("Add to binder")!.disabled).toBe(true);
  });

  it("keeps the typed quantity and condition when the new binder dialog is cancelled", async () => {
    await render();
    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    await type(input(), "2");
    await type(selectFor("Condition"), "good");
    await click(button("New binder"));
    expect(innerDialog()).not.toBeNull();
    await type(innerDialog()!.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Draft binder");
    await click(innerButton("Cancel"));
    expect(innerDialog()).toBeNull();
    expect(input().value).toBe("2");
    expect(selectFor("Condition").value).toBe("good");
    expect(createdBinders).toEqual([]);
  });

  it("makes a binder on the spot, reloads, selects it and posts with its id and snapshot", async () => {
    await render();
    await type(input(), "3");
    await click(button("New binder"));
    overviewAnswer = () =>
      Response.json({
        state: "available",
        collections: [binderRow(), binderRow(NEW_BINDER_ID, "Fresh binder", NEW_SNAPSHOT_ID)],
      });
    await type(innerDialog()!.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Fresh binder");
    await click(innerButton("Create"));
    await flush();
    expect(innerDialog()).toBeNull();
    expect(createdBinders).toEqual([{ displayName: "Fresh binder", accentColor: "#F44336", coverImage: null }]);
    expect(reads.filter((path) => path === "/api/collection/named/collections")).toHaveLength(2);
    const created = dialog()!.querySelector<HTMLButtonElement>(`[data-collection-id="${NEW_BINDER_ID}"]`)!;
    expect(created.getAttribute("aria-checked")).toBe("true");
    expect(button("Add to binder")!.disabled).toBe(false);
    await click(button("Add to binder"));
    expect(writes).toEqual([
      {
        path: `/api/collection/named/collections/${NEW_BINDER_ID}/cards`,
        method: "POST",
        body: {
          expectedActiveSnapshotId: NEW_SNAPSHOT_ID,
          printingId: PRINTING_ID,
          finish: "foil",
          quantity: 3,
          condition: "near_mint",
          language: "en",
        },
      },
    ]);
  });

  it("shows BinderDialog's own error on a failed create and adds nothing", async () => {
    overviewAnswer = () => Response.json({ state: "available", collections: [] });
    createBinderAnswer = () => Response.json({ error: "Another collection already uses that name." }, { status: 409 });
    await render();
    await type(input(), "2");
    await click(button("New binder"));
    await type(innerDialog()!.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Taken");
    await click(innerButton("Create"));
    await flush();
    expect(innerDialog()).not.toBeNull();
    expect(innerDialog()!.textContent).toContain("Another collection already uses that name.");
    expect(writes).toEqual([]);
    expect(input().value).toBe("2");
    await click(innerButton("Cancel"));
    expect(button("Add to binder")!.disabled).toBe(true);
  });

  it("offers a Finish select only with several finishes and posts the chosen one", async () => {
    await render({ ...card, finish: "foil", finishes: ["nonfoil", "foil"] });
    expect(dialog()!.querySelector(".sheet-subtitle")?.textContent).toBe("TST #286 · Foil · English");
    expect([...selectFor("Finish").options].map((option) => option.textContent)).toEqual(["Regular", "Foil"]);
    expect(selectFor("Finish").value).toBe("foil");
    expect(selectFor("Condition")).toBeDefined();
    await click(dialog()!.querySelector<HTMLButtonElement>('[role="radio"]')!);
    await type(selectFor("Finish"), "nonfoil");
    expect(dialog()!.querySelector(".sheet-subtitle")?.textContent).toBe("TST #286 · Regular · English");
    await click(button("Add to binder"));
    expect(writes[0]!.body.finish).toBe("nonfoil");

    await render({ ...card, finish: "foil", finishes: ["foil"] });
    expect(dialog()!.querySelectorAll("select")).toHaveLength(1);
    expect(dialog()!.textContent).not.toContain("Finish");
  });
});
