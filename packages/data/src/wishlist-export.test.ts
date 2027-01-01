import type { WishlistDocument, WishlistItem } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { exportWishlistCsv, exportWishlistText } from "./wishlist-export.js";

const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const at = "2026-12-23T12:00:00.000Z";
const item = (n: number, entry: Partial<WishlistItem>): WishlistItem => ({
  itemId: id(8, n),
  oracleId: id(4, n) as never,
  name: `Card ${n}`,
  quantity: 1,
  printingId: null,
  finish: null,
  note: "",
  createdAt: at,
  updatedAt: at,
  ...entry,
});
const list = (items: WishlistItem[], name = "Wishlist"): WishlistDocument => ({
  wishlistId: id(9),
  name,
  accentColor: null,
  coverImage: null,
  revision: 1,
  createdAt: at,
  updatedAt: at,
  items,
});
const labels = new Map([[id(5), { setCode: "cmm", collectorNumber: "400" }]]);
const sample = list([
  item(1, { name: "Sol Ring", quantity: 2, printingId: id(5), finish: "foil", note: "buy, cheapest" }),
  item(2, { name: '=HYPERLINK("x")' }),
]);

describe("wishlist exports", () => {
  it("writes one readable line per entry and leaves an unlabeled printing blank", () => {
    const text = exportWishlistText(sample);
    expect(text.content).toBe('1 =HYPERLINK("x")\n2 Sol Ring\n');
    expect(text.quantity).toBe(3);
    expect(exportWishlistText(sample, labels).content).toContain("2 Sol Ring (CMM) 400\n");
  });

  it("protects formula-looking text and quotes commas", () => {
    const csv = exportWishlistCsv(sample, labels);
    const [header, formula, sol] = csv.content.trimEnd().split("\r\n");
    expect(header).toBe("quantity,name,set_code,collector_number,finish,note,text_encoding");
    expect(formula).toBe(`1,"'=HYPERLINK(""x"")",,,,,apostrophe-v1`);
    expect(sol).toBe('2,Sol Ring,cmm,400,foil,"buy, cheapest",apostrophe-v1');
  });

  it("keeps one line per entry when a name or note holds a line break", () => {
    const broken = list([
      item(1, { name: "Sol\nRing", note: "first\r\nsecond\u2028third" }),
      item(2, { name: "Zuran Orb", note: "x\n=1+1" }),
    ]);
    expect(exportWishlistText(broken).content).toBe("1 Sol Ring\n1 Zuran Orb\n");
    expect(exportWishlistCsv(broken).content.split(/\r\n|\n|\r/u)).toEqual([
      "quantity,name,set_code,collector_number,finish,note,text_encoding",
      "1,Sol Ring,,,,first second third,apostrophe-v1",
      "1,Zuran Orb,,,,x =1+1,apostrophe-v1",
      "",
    ]);
  });

  it("names the file after the list, and exports an empty list as empty", () => {
    expect(exportWishlistCsv(list([])).filename).toBe("Wishlist.csv");
    expect(exportWishlistText(list([], "Buy: soon?")).filename).toMatch(/^buy.*soon.*\.txt$/iu);
    expect(exportWishlistText(list([]))).toMatchObject({ rows: 0, quantity: 0, content: "" });
  });
});
