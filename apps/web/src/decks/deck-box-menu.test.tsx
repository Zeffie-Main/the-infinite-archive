// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckBoxMenu } from "./deck-box-menu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const menu = (expanded: boolean, onOpen = () => {}) => (
  <DeckBoxMenu title="Ayli, Eternal Pilgrim" menuId="deck-menu" expanded={expanded} onOpen={onOpen} />
);

describe("deck box menu trigger", () => {
  it("labels the trigger and leaves the shared menu closed until it opens", () => {
    const html = renderToString(menu(false));
    expect(html).toContain('aria-label="Ayli, Eternal Pilgrim options"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("aria-controls");
    expect(html).not.toContain('role="menu"');
    expect(html).not.toContain("deck-box-menu__registered");
  });

  it("puts the registered badge directly under the three-dots trigger", () => {
    const html = renderToString(
      <DeckBoxMenu
        title="Ayli, Eternal Pilgrim"
        registered
        registeredId="deck-registered-1"
        menuId="deck-menu"
        expanded={false}
        onOpen={() => {}}
      />,
    );
    const trigger = html.indexOf("deck-box-menu__trigger");
    const badge = html.indexOf("deck-box-menu__registered");
    expect(trigger).toBeGreaterThanOrEqual(0);
    expect(badge).toBeGreaterThan(trigger);
    expect(html).toContain('role="img" aria-label="Registered in the collection"');
    expect(html).not.toContain("deck-tile-registered");
  });

  describe("opening the shared menu", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    });

    afterEach(async () => {
      await act(async () => root.unmount());
      container.remove();
    });

    async function renderTrigger(expanded: boolean, onOpen = vi.fn()) {
      await act(async () => root.render(menu(expanded, onOpen)));
      const trigger = container.querySelector<HTMLButtonElement>(".deck-box-menu__trigger");
      if (!trigger) throw new Error("deck box menu trigger missing");
      return { trigger, onOpen };
    }

    const key = (target: Element, name: string) =>
      act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));

    it("hands the trigger to the library on click and reflects the open state", async () => {
      const { trigger, onOpen } = await renderTrigger(false);
      await act(async () => trigger.click());
      expect(onOpen).toHaveBeenCalledWith(trigger, false);

      await act(async () =>
        root.render(<DeckBoxMenu title="Ayli, Eternal Pilgrim" menuId="deck-menu" expanded onOpen={onOpen} />),
      );
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(trigger.getAttribute("aria-controls")).toBe("deck-menu");
    });

    it("opens on ArrowDown first and ArrowUp last", async () => {
      const { trigger, onOpen } = await renderTrigger(false);
      await key(trigger, "ArrowDown");
      expect(onOpen).toHaveBeenLastCalledWith(trigger, false);
      await key(trigger, "ArrowUp");
      expect(onOpen).toHaveBeenLastCalledWith(trigger, true);
    });
  });
});
