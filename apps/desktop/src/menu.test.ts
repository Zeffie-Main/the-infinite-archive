import { describe, expect, it } from "vitest";
import { menuTemplate } from "./menu.js";

describe("menuTemplate", () => {
  it("provides only the hidden Edit menu with the editing shortcuts", () => {
    expect(menuTemplate()).toEqual([
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
    ]);
  });

  it("has no File, Help, Check for updates or About items", () => {
    const labels = JSON.stringify(menuTemplate());
    expect(labels).not.toContain('"File"');
    expect(labels).not.toContain('"Help"');
    expect(labels).not.toContain('"Check for updates"');
    expect(labels).not.toContain('"About');
  });
});
