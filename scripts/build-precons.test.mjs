import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildPrecons } from "./build-precons.mjs";

const meta = { version: "test+1", date: "2026-01-02" };
const identifiers = (index) => ({ scryfallId: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}` });
const card = (name, index, extra = {}) => ({
  name,
  setCode: "TST",
  number: String(index),
  count: 1,
  identifiers: identifiers(index),
  ...extra,
});

test("the projection carries MTGJSON's foil statements and distinct exact token printings", async () => {
  const root = await mkdtemp(join(tmpdir(), "archive-precons-build-"));
  try {
    const input = join(root, "pin");
    const output = pathToFileURL(`${join(root, "out")}${sep}`);
    const files = {
      "DeckList.json": {
        meta,
        data: [
          {
            type: "Commander Deck",
            fileName: "Foil_TST",
            name: "Foil Sample",
            code: "TST",
            releaseDate: "2026-01-02",
          },
        ],
      },
      "Foil_TST.json": {
        meta,
        data: {
          type: "Commander Deck",
          name: "Foil Sample",
          code: "TST",
          releaseDate: "2026-01-02",
          commander: [card("Foil Commander", 1, { isFoil: true })],
          mainBoard: [
            card("Etched Card", 2, { isEtched: true }),
            card("Nonfoil Card", 3, { isFoil: false, isEtched: false }),
            card("Plain Card", 4),
            card("Not A Boolean", 5, { isFoil: "true" }),
          ],
          tokens: [
            card("Beast", 6, { setCode: "TTST", type: "Token Creature — Beast" }),
            card("Beast", 6, { setCode: "TTST", type: "Token Creature — Beast" }),
            card("Beast", 7, { setCode: "TTST", type: "Token Creature — Beast" }),
          ],
        },
      },
    };
    const { mkdir } = await import("node:fs/promises");
    await mkdir(input, { recursive: true });
    for (const [name, contents] of Object.entries(files)) await writeFile(join(input, name), JSON.stringify(contents));
    await buildPrecons(input, output);

    const projection = JSON.parse(await readFile(new URL("precons.json", output), "utf8"));
    const [precon] = projection.precons;
    assert.deepEqual(
      precon.tokens,
      [6, 7].map((index) => ({
        name: "Beast",
        scryfallId: identifiers(index).scryfallId,
        typeLine: "Token Creature — Beast",
      })),
    );
    const flags = Object.fromEntries(
      [...precon.commanders, ...precon.mainBoard].map(({ name, foil }) => [name, foil === true]),
    );
    assert.deepEqual(flags, {
      "Foil Commander": true,
      "Etched Card": true,
      "Nonfoil Card": false,
      "Plain Card": false,
      "Not A Boolean": false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
