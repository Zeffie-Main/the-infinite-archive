// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCollectionMaintenanceTargets } from "./collection-maintenance-targets.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

function Harness({ renamed }: { renamed: { collectionId: string; displayName: string } | null }) {
  return useCollectionMaintenanceTargets(0, null, renamed).picker;
}

describe("maintenance export targets", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows a renamed binder's new name without re-reading the list", async () => {
    const collection = (collectionId: string, displayName: string) => ({
      collectionId,
      displayName,
      accentColor: null,
      coverImage: null,
      kind: "manual",
      activeSnapshotId: null,
      totalLots: 0,
      totalQuantity: 0,
      currentValue: { state: "known", amount: "0.00", currency: "USD", pricedLots: 0, pricedQuantity: 0 },
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ state: "available", collections: [collection(ID, "Old"), collection(OTHER, "Other")] }),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Harness renamed={null} />));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    const labels = () => [...container.querySelectorAll("option")].map((option) => option.textContent);
    expect(labels()).toEqual(["Choose a binder…", "Old", "Other"]);

    await act(async () => root.render(<Harness renamed={{ collectionId: ID, displayName: "New" }} />));
    expect(labels()).toEqual(["Choose a binder…", "New", "Other"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    container.remove();
  });
});
