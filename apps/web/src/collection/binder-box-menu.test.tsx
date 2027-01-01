// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { applyFoilPreference, readFoilPreference } from "../foil-preference.js";
import { BinderBoxMenu } from "./binder-box-menu.js";

vi.mock("./binder-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./binder-lifecycle.js")>();
  return { ...actual, useBinderLifecycle: () => "unknown" };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  window.localStorage.clear();
  applyFoilPreference("full");
});

function mount(showFoilToggle?: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <BinderBoxMenu
        collectionId="collection-1"
        displayName="Binder A"
        copyCount={1}
        writeToken="token"
        retirementPending={false}
        onEdit={() => {}}
        onExport={() => {}}
        onRequestRetire={() => {}}
        showFoilToggle={showFoilToggle}
      />,
    ),
  );
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const itemLabels = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>(".binder-box-menu__item")].map((item) => item.textContent);

it("shows the foil toggle only with the binder-screen prop", async () => {
  const overview = mount();
  await act(async () => overview.container.querySelector("button")!.click());
  expect(itemLabels(overview.container)).toEqual(["Edit", "Export", "Delete"]);
  await overview.unmount();

  const binder = mount(true);
  await act(async () => binder.container.querySelector("button")!.click());
  expect(itemLabels(binder.container)).toEqual(["Edit", "Export", "Hide foil effect", "Delete"]);
  await binder.unmount();
});

it("shows Reset paid prices right after Merge cards and disables it like Merge cards", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const opened = vi.fn();
  await act(async () =>
    root.render(
      <BinderBoxMenu
        collectionId="collection-1"
        displayName="Binder A"
        copyCount={1}
        writeToken=""
        retirementPending={false}
        onEdit={() => {}}
        onExport={() => {}}
        onRequestMerge={() => {}}
        onRequestCardMerge={() => {}}
        onRequestPriceReset={opened}
        onRequestRetire={() => {}}
      />,
    ),
  );
  await act(async () => container.querySelector("button")!.click());
  expect(itemLabels(container)).toEqual(["Edit", "Export", "Merge with", "Merge cards", "Reset paid prices", "Delete"]);
  const reset = [...container.querySelectorAll<HTMLButtonElement>(".binder-box-menu__item")].find(
    (item) => item.textContent === "Reset paid prices",
  )!;
  await act(async () => reset.click());
  expect(reset.getAttribute("aria-disabled")).toBe("true");
  expect(opened).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  container.remove();
});

it("switches the label and the root attribute when toggled", async () => {
  const { container, unmount } = mount(true);
  await act(async () => container.querySelector("button")!.click());
  const foilItem = () =>
    [...container.querySelectorAll<HTMLButtonElement>(".binder-box-menu__item")].find((item) =>
      item.textContent?.includes("foil effect"),
    )!;
  expect(foilItem().textContent).toBe("Hide foil effect");
  await act(async () => foilItem().click());
  expect(foilItem().textContent).toBe("Show foil effect");
  expect(readFoilPreference()).toBe("off");
  expect(document.documentElement.dataset.foil).toBe("off");
  await act(async () => foilItem().click());
  expect(foilItem().textContent).toBe("Hide foil effect");
  expect(readFoilPreference()).toBe("full");
  expect(document.documentElement.dataset.foil).toBeUndefined();
  await unmount();
});
