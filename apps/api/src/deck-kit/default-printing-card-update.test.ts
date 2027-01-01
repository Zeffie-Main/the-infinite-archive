// #2006: a card update left out each printing's kind, so the add printing was only ever the newest one.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256File } from "@mtg-tool/data";
import { expect, it } from "vitest";
import { refreshProductionComposition } from "../../../../packages/data/scripts/catalog-production-maintenance.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "../../../../packages/data/scripts/commander-profile-setup-fixture.js";
import { openProductionCompositionReadStore } from "../../../../packages/data/src/catalog-production-composition-read-store.js";
import { readDefaultPrintings } from "./default-printing.js";

process.env.SQLITE_USE_URI = "1";

const oracle = (n: number) => `50000000-0000-4000-8000-0000000000c${n}`;
const printingId = (n: number, last: number) => `50000000-0000-4000-8000-0000000030${n}${last}`;
const card = (n: number, last: number, released: string, fields: Record<string, unknown>) => ({
  object: "card",
  id: printingId(n, last),
  oracle_id: oracle(n),
  name: `Add Fixture ${n}`,
  layout: "normal",
  color_identity: ["W"],
  image_status: "highres_scan",
  image_uris: {
    small: `https://cards.scryfall.io/small/front/5/0/${printingId(n, last)}.jpg`,
    normal: `https://cards.scryfall.io/normal/front/5/0/${printingId(n, last)}.jpg`,
  },
  mana_cost: "{W}",
  type_line: "Instant",
  oracle_text: "Synthetic fixture text.",
  colors: ["W"],
  set: "tst",
  set_name: "Add Fixture Set",
  collector_number: `${n}${last}`,
  lang: "en",
  released_at: released,
  finishes: ["nonfoil"],
  games: ["paper"],
  prices: {},
  promo: false,
  full_art: false,
  border_color: "black",
  frame: "2015",
  variation: false,
  set_type: "expansion",
  ...fields,
});
const special = [
  { promo_types: ["universesbeyond"] }, // Universes Beyond
  { frame_effects: ["showcase"] }, // showcase
  { full_art: true }, // full art
];

// The fixture builds its store with the production converter, which refuses to run off native Windows.
it.skipIf(process.platform !== "win32")(
  "adds the newest plain printing from the card list a card update made",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "p2006-add-"));
    try {
      const { handle } = await createCommanderProfileSetupFixture(root);
      const rows = await readFile(
        new URL("../../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
        "utf8",
      );
      const cards = special.flatMap((fields, n) => [
        card(n, 1, "2020-01-01", {}),
        card(n, 2, "2024-01-01", {}),
        card(n, 3, "2026-11-01", fields),
      ]);
      const compressed = gzipSync(`${rows.trimEnd()}\n${cards.map((row) => JSON.stringify(row)).join("\n")}\n`);
      const archive = join(root, "add.gz");
      await writeFile(archive, compressed, { flag: "wx" });
      await refreshProductionComposition(handle, {
        candidate: {
          kind: "authored-offline-archive",
          directory: join(dirname(handle.userPath), "components", "add-refresh"),
          generationId: "add-refresh",
          compressedFilePath: archive,
          compressedSha256: await sha256File(archive),
          minimumRecords: 1,
          retrievedAt: "2026-12-01T00:00:00.000Z",
          bulkItem: {
            id: "40000000-0000-4000-8000-000000000001",
            type: "all_cards",
            name: "Authored add printings",
            updated_at: "2026-12-01T00:00:00.000Z",
            compressed_size: compressed.length,
            jsonl_download_uri: "https://data.scryfall.io/never-requested-add.gz",
          },
        },
      });
      const store = await openProductionCompositionReadStore(handle);
      try {
        const lease = await store.acquire();
        try {
          const oracles = special.map((_, n) => oracle(n));
          expect([...readDefaultPrintings(lease.connection, oracles)].sort()).toEqual(
            oracles.map((id, n) => [id, { printingId: printingId(n, 2), outcome: "plain" }]),
          );
        } finally {
          lease.release();
        }
      } finally {
        store.close();
      }
    } finally {
      await removeCommanderProfileSetupFixture(root);
    }
  },
  240_000,
);
