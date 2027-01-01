import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isManaBoxCollectionCsv,
  manaboxCollectionCsvModernHeaders,
  manaboxCollectionCsvRequirements,
  parseManaBoxCollectionCsv,
} from "./manabox-csv.js";

const fixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-synthetic.csv", import.meta.url),
);
const modernFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-421-flags-synthetic.csv", import.meta.url),
);

describe("ManaBox collection CSV adapter", () => {
  it("handles all 16 known columns, Japanese, text collectors, and finishes", async () => {
    const preview = parseManaBoxCollectionCsv(await readFile(fixturePath, "utf8"));
    expect(preview).toMatchObject({
      format: "manabox-collection-csv",
      version: 1,
      state: "ready",
      headers: [...manaboxCollectionCsvRequirements.headers],
      totalQuantity: 3,
      rows: [
        {
          state: "ready",
          value: {
            quantity: 2,
            collectorNumber: "001★",
            finish: "etched",
            language: "ja",
            purchasePrice: "12.3400",
            purchaseCurrency: "USD",
            misprint: false,
            altered: false,
          },
        },
        {
          state: "ready",
          value: {
            quantity: 1,
            collectorNumber: "002a",
            finish: "nonfoil",
            language: "en",
            altered: true,
          },
        },
      ],
    });
    expect(preview.rows[1]!.value).not.toHaveProperty("purchasePrice");
    expect(preview.rows[0]!.value).not.toHaveProperty("signed");
    expect(preview.rows[0]!.value).not.toHaveProperty("proxy");
    expect(isManaBoxCollectionCsv(preview.headers)).toBe(true);
  });

  it("parses the canonical 18-column flags export without warnings", async () => {
    const preview = parseManaBoxCollectionCsv(await readFile(modernFixturePath, "utf8"));
    expect(preview).toMatchObject({
      format: "manabox-collection-csv",
      version: 1,
      state: "ready",
      headers: [...manaboxCollectionCsvModernHeaders],
      totalQuantity: 4,
    });
    expect(preview.issues).toEqual([]);
    expect(preview.rows.map((row) => [row.raw.signed, row.raw.proxy, row.value?.signed, row.value?.proxy])).toEqual([
      ["false", "false", false, false],
      ["true", "false", true, false],
      ["false", "true", false, true],
      ["true", "true", true, true],
    ]);
  });

  it("keeps absent, blank, and whitespace-only optional flags unknown", async () => {
    const legacy = parseManaBoxCollectionCsv(await readFile(fixturePath, "utf8"));
    expect(legacy.state).toBe("ready");
    expect(legacy.issues).toEqual([]);
    expect(legacy.rows.every((row) => row.value?.signed === undefined && row.value?.proxy === undefined)).toBe(true);

    const blank = parseManaBoxCollectionCsv(modernCsv("   ", ""));
    expect(blank.state).toBe("ready");
    expect(blank.issues).toEqual([]);
    expect(blank.rows[0]!.value).not.toHaveProperty("signed");
    expect(blank.rows[0]!.value).not.toHaveProperty("proxy");
  });

  it("normalizes optional booleans independently while preserving raw lexical values", () => {
    const preview = parseManaBoxCollectionCsv(modernCsv(" TRUE ", "False"));
    expect(preview.state).toBe("ready");
    expect(preview.rows[0]!.raw).toMatchObject({ signed: " TRUE ", proxy: "False" });
    expect(preview.rows[0]!.value).toMatchObject({ signed: true, proxy: false });
  });

  it("rejects malformed optional flags with a column-specific error", () => {
    const signed = parseManaBoxCollectionCsv(modernCsv("sometimes", "false"));
    expect(signed.state).toBe("invalid");
    expect(signed.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-manabox-boolean", column: "signed", rowNumber: 2 }),
      ]),
    );

    const proxy = parseManaBoxCollectionCsv(modernCsv("false", "yes"));
    expect(proxy.state).toBe("invalid");
    expect(proxy.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-manabox-boolean", column: "proxy", rowNumber: 2 }),
      ]),
    );
  });

  it("rejects missing source columns, bad booleans, and bad finishes explicitly", () => {
    const csv = [
      manaboxCollectionCsvRequirements.headers.filter((header) => header !== "Set name").join(","),
      [
        "Fixture Card",
        "TST",
        "001",
        "sparkle",
        "rare",
        "1",
        "900001",
        "20000000-0000-4000-8000-000000000001",
        "",
        "sometimes",
        "false",
        "near_mint",
        "en",
        "USD",
        "2026-09-12T12:00:00.000Z",
      ].join(","),
    ].join("\n");
    const preview = parseManaBoxCollectionCsv(csv);
    expect(preview.state).toBe("invalid");
    expect(preview.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-manabox-column", column: "set_name" }),
        expect.objectContaining({ code: "invalid-finish", column: "finish" }),
        expect.objectContaining({ code: "invalid-manabox-boolean", column: "misprint" }),
      ]),
    );
  });
});

function modernCsv(signed: string, proxy: string): string {
  return [
    manaboxCollectionCsvModernHeaders.join(","),
    [
      "Fixture Dawn // Fixture Dusk",
      "TST",
      "Synthetic Set",
      "002a",
      "normal",
      "rare",
      "1",
      "900002",
      "20000000-0000-4000-8000-000000000002",
      "",
      "false",
      "false",
      signed,
      "near_mint",
      "en",
      proxy,
      "USD",
      "2026-10-20T12:00:00.000Z",
    ].join(","),
  ].join("\n");
}
