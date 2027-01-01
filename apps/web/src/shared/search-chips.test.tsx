import { planSearch } from "@mtg-tool/shared";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SearchChips } from "./search-chips.js";

const render = (text: string) =>
  renderToString(<SearchChips chips={planSearch(text).chips} idPrefix="t" onRemove={() => {}} />);

describe("search chips", () => {
  it("renders nothing for a plain name search", () => {
    expect(render("lightning bolt")).toBe("");
  });

  it("shows applied terms without a warning", () => {
    const html = render("t:elf mv<=3");
    expect(html).toContain("type contains elf");
    expect(html).toContain("mana value ≤ 3");
    expect(html).not.toContain("Not supported yet");
    expect(html).not.toContain('role="status"');
  });

  it("shows an OR group as one applied chip", () => {
    const html = render("t:elf OR t:goblin");
    expect(html).toContain("type contains elf OR type contains goblin");
    expect(html).not.toContain("Not supported yet");
  });

  it("flags unsupported terms and warns that results are broader", () => {
    const html = render("t:elf usd>5");
    expect(html).toContain("search-chip--unsupported");
    expect(html).toContain("Not supported yet");
    expect(html).toContain("1 term is");
    expect(html).toContain("broader than you asked for");
    expect(html).toContain("Remove usd&gt;5 from the search");
  });
});
