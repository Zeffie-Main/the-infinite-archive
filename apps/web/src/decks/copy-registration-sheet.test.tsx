// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CollectionSettings, defaultCollectionSettings } from "./collection-mode.js";
import { CopyRegistration, RegisteredDeckBuildReview } from "./copy-registration.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly code?: string,
    ) {
      super(message);
      this.name = "ApiError";
    }
  }
  return {
    readApiJson: vi.fn(),
    writeApiJson: vi.fn(),
    parseWire: vi.fn((_schema: unknown, value: unknown) => value),
    ApiError,
  };
});
vi.mock("../api/client.js", () => api);

const binderA = "60000000-0000-4000-8000-00000000000a";
const binderB = "60000000-0000-4000-8000-00000000000b";
const deck = {
  deckId: "10000000-0000-4000-8000-000000000001",
  versionId: "20000000-0000-4000-8000-000000000001",
  title: "Fixture Deck",
} as Parameters<typeof RegisteredDeckBuildReview>[0]["deck"];

/** Stands in for the deck screen: one settings state shared by the Collection box and the review. */
function SharedReview({
  initial = defaultCollectionSettings,
  onChange,
  ...props
}: Omit<Parameters<typeof RegisteredDeckBuildReview>[0], "settings" | "onSettings"> & {
  initial?: CollectionSettings;
  onChange?: (settings: CollectionSettings) => void;
}) {
  const [settings, setSettings] = useState(initial);
  return (
    <RegisteredDeckBuildReview
      {...props}
      settings={settings}
      onSettings={(next) => {
        setSettings(next);
        onChange?.(next);
      }}
    />
  );
}

// Protects recovery: a preview error keeps the options editable, and Retry re-reads binders without resetting choices.
describe("registered deck build review recovery", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const settle = async () => {
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  const option = (name: string) =>
    [...document.querySelectorAll("label")]
      .find((label) => label.textContent?.includes(name))
      ?.querySelector<HTMLInputElement>("input");
  const editButton = () => container.querySelector<HTMLButtonElement>('[aria-label="Edit options"]')!;
  const editOptions = async () => act(async () => editButton().click());

  it.each([null, { copyCount: 0 }])(
    "only opens registration from the Collection request (%j)",
    async (registration) => {
      api.readApiJson.mockImplementation(async (path: string) =>
        path.endsWith("/registered") ? { state: "available", registration } : { state: "available", collections: [] },
      );
      api.writeApiJson.mockReturnValue(new Promise(() => {}));
      const onReviewOpen = vi.fn();
      const onApplied = vi.fn();
      const saved = {
        deckId: deck.deckId,
        version: { versionId: deck.versionId, title: deck.title },
      } as Parameters<typeof CopyRegistration>[0]["document"];
      const render = async (registrationRequest: number) => {
        await act(async () =>
          root.render(
            <CopyRegistration
              document={saved}
              writeToken="t"
              registrationRequest={registrationRequest}
              settings={defaultCollectionSettings}
              onSettings={vi.fn()}
              onReviewOpen={onReviewOpen}
              onApplied={onApplied}
            />,
          ),
        );
        await settle();
      };
      await render(0);
      expect(container.querySelector("button")).toBeNull();
      await render(1);
      if (registration) {
        const update = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Update"),
        );
        await act(async () => update!.click());
        await settle();
      }
      expect(container.querySelector(".build-review-screen")).not.toBeNull();
      expect(container.querySelector("dialog")).toBeNull();
      expect(onReviewOpen).toHaveBeenLastCalledWith(true);
      const back = container.querySelector<HTMLButtonElement>('[aria-label="Back to the decklist"]')!;
      expect(document.activeElement).toBe(back);
      await act(async () => back.click());
      expect(onReviewOpen).toHaveBeenLastCalledWith(false);
      expect(container.querySelector(".build-review-screen")).toBeNull();
      expect(onApplied).not.toHaveBeenCalled();
    },
  );

  it("labels the build review and its busy button as Register deck", async () => {
    api.readApiJson.mockResolvedValue({ state: "available", collections: [{ collectionId: binderA }] });
    const plan = {
      state: "planned",
      mode: "build",
      deckId: deck.deckId,
      versionId: deck.versionId,
      registration: null,
      sources: [],
      missing: [],
      requiredQuantity: 0,
      plannedQuantity: 0,
      ownedQuantity: 0,
      fingerprint: "a".repeat(64),
    };
    api.writeApiJson.mockResolvedValueOnce(plan).mockReturnValueOnce(new Promise(() => {}));
    await act(async () =>
      root.render(
        <SharedReview mode="build" deck={deck} writeToken="t" onDone={vi.fn()} onReload={vi.fn()} onClose={vi.fn()} />,
      ),
    );
    await settle();
    const screen = container.querySelector(".build-review-screen");
    expect(screen?.getAttribute("aria-label")).toBe("Register deck");
    const apply = container.querySelector<HTMLButtonElement>(".build-review-build")!;
    expect(apply.textContent).toBe("Register deck");
    await act(async () => apply.click());
    await settle();
    expect(apply.textContent).toBe("Registering…");
  });

  it.each([
    { plannedQuantity: 1, ownedQuantity: 0, says: true },
    { plannedQuantity: 0, ownedQuantity: 1, says: true },
    { plannedQuantity: 0, ownedQuantity: 0, says: false },
  ])("warns that the list takes the copies' printings and foils only when it has copies (%o)", async (copies) => {
    api.readApiJson.mockResolvedValue({ state: "available", collections: [{ collectionId: binderA }] });
    api.writeApiJson.mockResolvedValue({
      state: "planned",
      mode: "build",
      deckId: deck.deckId,
      versionId: deck.versionId,
      registration: null,
      sources: [],
      missing: [],
      requiredQuantity: 1,
      plannedQuantity: copies.plannedQuantity,
      ownedQuantity: copies.ownedQuantity,
      fingerprint: "a".repeat(64),
    });
    await act(async () =>
      root.render(
        <SharedReview mode="build" deck={deck} writeToken="t" onDone={vi.fn()} onReload={vi.fn()} onClose={vi.fn()} />,
      ),
    );
    await settle();
    expect(container.querySelector(".build-review-screen")).not.toBeNull();
    expect(
      container.textContent?.includes("The deck list will show the exact printings and foils of these copies."),
    ).toBe(copies.says);
  });

  it("keeps options beside a binder error and retries with the remaining binders", async () => {
    api.readApiJson
      .mockResolvedValueOnce({
        state: "available",
        collections: [{ collectionId: binderA }, { collectionId: binderB }],
      })
      .mockResolvedValueOnce({ state: "available", collections: [{ collectionId: binderA }] });
    api.writeApiJson.mockRejectedValueOnce(
      new api.ApiError("That binder is unavailable.", 409, "collection-unavailable"),
    );
    api.writeApiJson.mockReturnValue(new Promise(() => {}));
    await act(async () =>
      root.render(
        <SharedReview mode="build" deck={deck} writeToken="t" onDone={vi.fn()} onReload={vi.fn()} onClose={vi.fn()} />,
      ),
    );
    await settle();
    expect(document.querySelector("[role=alert]")?.textContent).toContain("That binder is unavailable.");
    await editOptions();
    const toggle = option("Look in other decks");
    expect(toggle?.disabled).toBe(false);
    await act(async () => toggle!.click());
    await settle();
    expect(api.writeApiJson).toHaveBeenCalledTimes(2);
    api.writeApiJson.mockRejectedValueOnce(
      new api.ApiError("That binder is unavailable.", 409, "collection-unavailable"),
    );
    api.writeApiJson.mockReturnValue(new Promise(() => {}));
    // Fail the next preview from a different choice, leaving two non-default options for Retry to keep.
    await act(async () => option("Basic lands")!.click());
    await settle();
    const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    await act(async () => retry!.click());
    await settle();
    expect(api.readApiJson).toHaveBeenCalledTimes(2);
    const last = api.writeApiJson.mock.calls.at(-1)![1] as {
      body: { options: { collectionIds: string[]; lookInOtherDecks: boolean; includeBasicLands: boolean } };
    };
    expect(last.body.options).toMatchObject({
      collectionIds: [binderA],
      lookInOtherDecks: true,
      includeBasicLands: false,
    });
  });

  it("opens with the Collection box rules and sends the review's toggle back to the shared state", async () => {
    api.readApiJson.mockResolvedValue({ state: "available", collections: [{ collectionId: binderA }] });
    const plan = {
      state: "planned",
      mode: "build",
      deckId: deck.deckId,
      versionId: deck.versionId,
      registration: null,
      sources: [],
      missing: [],
      requiredQuantity: 0,
      plannedQuantity: 0,
      ownedQuantity: 0,
      fingerprint: "a".repeat(64),
    };
    api.writeApiJson.mockResolvedValue(plan);
    const changes: CollectionSettings[] = [];
    await act(async () =>
      root.render(
        <SharedReview
          initial={{ ...defaultCollectionSettings, allowProxies: true }}
          onChange={(next) => changes.push(next)}
          mode="build"
          deck={deck}
          writeToken="t"
          onDone={vi.fn()}
          onReload={vi.fn()}
          onClose={vi.fn()}
        />,
      ),
    );
    await settle();
    await editOptions();
    expect(option("Allow proxies")?.checked).toBe(true);
    expect(option("Use specified versions")?.checked).toBe(false);
    const preview = api.writeApiJson.mock.calls[0]![1] as { body: { options: Record<string, unknown> } };
    expect(preview.body.options).toMatchObject({
      allowProxies: true,
      useSpecifiedVersions: false,
      lookInOtherDecks: false,
      includeBasicLands: true,
    });

    await act(async () => option("Use specified versions")!.click());
    await settle();
    expect(changes.at(-1)).toMatchObject({ allowProxies: true, useSpecifiedVersions: true });
    const last = api.writeApiJson.mock.calls.at(-1)![1] as { body: { options: Record<string, unknown> } };
    expect(last.body.options).toMatchObject({ allowProxies: true, useSpecifiedVersions: true });
  });

  // Protects the one-edit-control contract (#736): read-only until opened, and focus never falls to the page.
  it("summarises the options and edits them in place, returning focus to the edit button", async () => {
    api.readApiJson.mockResolvedValue({ state: "available", collections: [] });
    api.writeApiJson.mockReturnValue(new Promise(() => {}));
    const onClose = vi.fn();
    await act(async () =>
      root.render(
        <SharedReview mode="build" deck={deck} writeToken="t" onDone={vi.fn()} onReload={vi.fn()} onClose={onClose} />,
      ),
    );
    await settle();
    const summary = () =>
      [...container.querySelectorAll(".registration-summary li")].map((item) => item.textContent?.trim());
    const escape = () =>
      act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    expect(container.querySelectorAll(".registration-options input")).toHaveLength(0);
    expect(summary()).toEqual([
      "Commander: on",
      "Mainboard: on",
      "Companion: on",
      "Sideboard: off",
      "Basic lands: on",
      "Use specified versions: off",
      "Look in other decks: off",
      "Allow proxies: off",
      "Languages: All languages",
    ]);
    expect(container.querySelectorAll(".registration-summary li .ui-icon")).toHaveLength(8);
    expect(editButton().getAttribute("aria-expanded")).toBe("false");

    await editOptions();
    expect(editButton().getAttribute("aria-expanded")).toBe("true");
    expect(summary()).toEqual([]);
    expect(document.activeElement).toBe(option("Commander"));
    await act(async () => option("Sideboard")!.click());
    await settle();
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editButton());
    expect(summary()).toContain("Sideboard: on");

    await escape();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
