// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { CommanderPartnerHintToggle, partnerHintText } from "./validation.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Commander partner hint", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  it("is collapsed by default and names the partner in its accessible name", () => {
    const html = renderToString(
      <CommanderPartnerHintToggle hint={{ kind: "partner-with", partnerName: "Krav, the Unredeemed" }} />,
    );
    expect(html).toContain('aria-label="Commander partner hint: Partner with Krav, the Unredeemed"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('hidden=""');
    expect(html).toContain("Partner with Krav, the Unredeemed. You may add that commander as a second commander.");
    expect(html).toContain('aria-controls="');
  });

  it("expands and collapses the short text on click", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<CommanderPartnerHintToggle hint={{ kind: "friends-forever" }} />));
    const button = container.querySelector<HTMLButtonElement>(".deck-partner-hint-toggle")!;
    const text = container.querySelector<HTMLElement>(".deck-partner-hint-text")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(text.hidden).toBe(true);
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(text.hidden).toBe(false);
    expect(text.textContent).toBe("Friends forever. You may add a second commander.");
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(text.hidden).toBe(true);
  });

  it("describes each sourced partner family", () => {
    expect(partnerHintText({ kind: "partner" })).toBe("Partner. You may add a second commander.");
    expect(partnerHintText({ kind: "partner-keyed", key: "survivors", label: "Survivors" })).toBe(
      "Partner—Survivors. You may add a second commander with the same partner keyword.",
    );
    expect(partnerHintText({ kind: "partner-keyed", key: "survivors" })).toBe(
      "Partner—survivors. You may add a second commander with the same partner keyword.",
    );
    expect(partnerHintText({ kind: "partner-with", partnerName: "Krav, the Unredeemed" })).toBe(
      "Partner with Krav, the Unredeemed. You may add that commander as a second commander.",
    );
    expect(partnerHintText({ kind: "friends-forever" })).toBe("Friends forever. You may add a second commander.");
    expect(partnerHintText({ kind: "choose-a-background" })).toBe(
      "Choose a Background. You may add a Background as a second commander.",
    );
    expect(partnerHintText({ kind: "doctors-companion" })).toBe(
      "Doctor's companion. You may add The Doctor as a second commander.",
    );
  });
});
