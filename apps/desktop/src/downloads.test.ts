import { describe, expect, it } from "vitest";
import { saveDialogOptions } from "./downloads.js";

describe("saveDialogOptions", () => {
  it("prefills the native Save dialog with the suggested name", () => {
    expect(saveDialogOptions("collection.csv")).toEqual({ title: "Save export", defaultPath: "collection.csv" });
  });

  it.each(["C:\\exports\\deck.txt", "../../exports/deck.txt"])("strips directories from %s", (suggestedName) => {
    expect(saveDialogOptions(suggestedName).defaultPath).toBe("deck.txt");
  });

  it.each(["", ".", ".."])("uses a file name when %j has no usable basename", (suggestedName) => {
    expect(saveDialogOptions(suggestedName).defaultPath).toBe("download");
  });

  it.each([
    ["..\\evil.txt", "evil.txt"],
    ["../evil.txt", "evil.txt"],
    ["CON.txt", "_CON.txt"],
    ["con", "_con"],
    ["com1.csv", "_com1.csv"],
    ["LPT9.log", "_LPT9.log"],
    ["name. ", "name"],
    ["con .", "_con"],
    ["CON .txt", "_CON .txt"],
    ["fi\u0000le\u001fname.txt", "filename.txt"],
  ])("sanitizes unsafe Windows name %j", (suggestedName, expected) => {
    expect(saveDialogOptions(suggestedName).defaultPath).toBe(expected);
  });
});
