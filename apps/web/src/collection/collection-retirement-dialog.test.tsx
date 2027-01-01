import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RetirementConfirmation } from "./collection-retirement-controller.js";
import { CollectionRetirementDialog } from "./collection-retirement-dialog.js";

const collectionId = "22222222-2222-4222-8222-222222222222";

const confirmation: RetirementConfirmation = {
  target: {
    collectionId,
    displayName: "Binder A",
    activeSnapshotId: "snap-1",
    copyCount: 12,
    deletion: null,
    trigger: null,
  },
  busy: false,
  error: "",
  needsRefresh: false,
};

function render(overrides: Partial<RetirementConfirmation> = {}) {
  return renderToString(
    <CollectionRetirementDialog
      confirmation={{ ...confirmation, ...overrides }}
      onCancel={() => {}}
      onConfirm={() => {}}
      onRefresh={() => {}}
    />,
  );
}

describe("binder delete confirmation", () => {
  it("names the binder and uses ManaBox's delete copy", () => {
    const html = render();
    const text = html.replace(/<!-- -->/gu, "").replace(/<[^>]*>/gu, "");
    expect(text).toContain("Delete “Binder A”?");
    expect(text).toContain("All cards inside will be deleted.");
    expect(html).toContain("Cancel");
    expect(html).not.toContain("Undo");
    expect(html).not.toContain("retirement notice");
    expect(html).not.toContain("restored here");
    expect(html).not.toContain("moved copies");
    expect(html).not.toContain("registered");
  });

  it("keeps Delete enabled normally and shows busy/error states", () => {
    expect(render()).not.toContain("disabled");
    const busy = render({ busy: true });
    expect(busy).toContain("Deleting this binder…");
    expect(busy).toContain("disabled");
    const error = render({ error: "This collection changed since you reviewed it." });
    expect(error).toContain("This collection changed since you reviewed it.");
    expect(error).toContain('class="collection-retirement-dialog-error"');
  });
});
