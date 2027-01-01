import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readModernLegalities } from "./card-legalities.js";

const updatedAt = "2026-12-20T10:00:00.000Z";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function store(cards?: unknown, meta?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-card-legalities-"));
  roots.push(directory);
  if (cards !== undefined) await writeFile(join(directory, "cards.json"), JSON.stringify(cards));
  if (meta !== undefined) await writeFile(join(directory, "meta.json"), JSON.stringify(meta));
  return directory;
}

describe("Modern legality of the installed card data", () => {
  it("keeps Scryfall's own value per card, leaves a missing one out and reads the file once", async () => {
    const directory = await store(
      [
        { oracle_id: "a", legalities: { modern: "legal", commander: "banned" } },
        { oracle_id: "b", legalities: { modern: "banned" } },
        { oracle_id: "c", legalities: { modern: "not_legal" } },
        { oracle_id: "d", legalities: { commander: "legal" } },
        { oracle_id: "e" },
      ],
      { updated_at: updatedAt },
    );
    const first = await readModernLegalities(directory);
    expect(first).toEqual({
      dataDate: updatedAt,
      values: new Map([
        ["a", "legal"],
        ["b", "banned"],
        ["c", "not_legal"],
      ]),
    });
    expect(await readModernLegalities(directory)).toBe(first);
  });

  it("reads new values after the card file changes", async () => {
    const directory = await store([{ oracle_id: "a", legalities: { modern: "legal" } }], { updated_at: updatedAt });
    expect((await readModernLegalities(directory))?.values).toEqual(new Map([["a", "legal"]]));
    await writeFile(
      join(directory, "cards.json"),
      JSON.stringify([{ oracle_id: "a", legalities: { modern: "banned" } }]),
    );
    expect((await readModernLegalities(directory))?.values).toEqual(new Map([["a", "banned"]]));
  });

  it("gives undefined for a missing or damaged card file and reads it again once it is back", async () => {
    const directory = await store(undefined, { updated_at: updatedAt });
    expect(await readModernLegalities(directory)).toBeUndefined();
    await writeFile(join(directory, "cards.json"), "{ not json");
    expect(await readModernLegalities(directory)).toBeUndefined();
    await writeFile(join(directory, "cards.json"), JSON.stringify({ cards: [] }));
    expect(await readModernLegalities(directory)).toBeUndefined();
    await writeFile(
      join(directory, "cards.json"),
      JSON.stringify([{ oracle_id: "a", legalities: { modern: "legal" } }]),
    );
    expect((await readModernLegalities(directory))?.values).toEqual(new Map([["a", "legal"]]));
  });

  it("keeps the values without a date when meta.json is missing or damaged", async () => {
    const directory = await store([{ oracle_id: "a", legalities: { modern: "legal" } }]);
    expect(await readModernLegalities(directory)).toEqual({ values: new Map([["a", "legal"]]) });
    await writeFile(join(directory, "meta.json"), "{ not json");
    expect(await readModernLegalities(directory)).toEqual({ values: new Map([["a", "legal"]]) });
    await writeFile(join(directory, "meta.json"), JSON.stringify({ updated_at: "yesterday" }));
    expect(await readModernLegalities(directory)).toEqual({ values: new Map([["a", "legal"]]) });
  });
});
