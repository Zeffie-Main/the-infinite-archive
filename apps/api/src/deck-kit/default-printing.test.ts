import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import { afterEach, describe, expect, it } from "vitest";
import {
  type PrintingCandidate,
  pickDefaultPrinting,
  readDefaultPrintings,
  withAddPrinting,
} from "./default-printing.js";

let n = 0;
const printing = (releasedAt: string | null, flags: Partial<PrintingCandidate> = {}): PrintingCandidate => ({
  printingId: `printing-${++n}`,
  setCode: "tst",
  collectorNumber: String(n),
  releasedAt,
  promo: false,
  promoTypes: [],
  fullArt: false,
  borderColor: "black",
  frameEffects: [],
  setType: "expansion",
  sharp: true,
  ...flags,
});
const unknownFlags = {
  promo: null,
  promoTypes: null,
  fullArt: null,
  borderColor: null,
  frameEffects: null,
  setType: null,
};

describe("pickDefaultPrinting (#1009)", () => {
  it("takes the newest plain printing and skips each excluded kind, however new", () => {
    const plainOld = printing("2015-01-01");
    const plainNew = printing("2020-01-01", { frameEffects: ["legendary"] });
    const excluded = [
      printing("2026-01-01", { promo: true }),
      printing("2026-01-02", { fullArt: true }),
      printing("2026-01-03", { borderColor: "borderless" }),
      printing("2026-01-04", { borderColor: "silver" }),
      printing("2026-01-05", { frameEffects: ["showcase"] }),
      printing("2026-01-06", { setCode: "sld", setType: "box" }),
      printing("2026-01-07", { promoTypes: ["sldbonus"] }),
      printing("2026-01-09", { setType: "funny" }),
      printing("2026-01-10", { setType: "memorabilia" }),
      printing("2026-01-11", { setType: "masterpiece" }),
    ];
    expect(pickDefaultPrinting([...excluded, plainOld, plainNew])).toEqual({
      printingId: plainNew.printingId,
      outcome: "plain",
    });
  });

  it("skips a Universes Beyond printing even in an ordinary set (#1124)", () => {
    const plain = printing("2019-01-01");
    const universesBeyond = printing("2026-01-01", {
      setCode: "tla",
      setType: "expansion",
      promoTypes: ["universesbeyond"],
    });
    expect(pickDefaultPrinting([universesBeyond, plain])).toEqual({
      printingId: plain.printingId,
      outcome: "plain",
    });
  });

  it("prefers an older known-plain printing over a newer one with unknown flags", () => {
    const plain = printing("2010-01-01");
    expect(pickDefaultPrinting([printing("2024-01-01", unknownFlags), plain])?.printingId).toBe(plain.printingId);
  });

  it("names a pick that is only unknown-flag or only excluded, falling back to the newest of its pool", () => {
    const newestUnknown = printing("2024-01-01", unknownFlags);
    expect(
      pickDefaultPrinting([
        printing("2022-01-01", unknownFlags),
        newestUnknown,
        printing("2025-01-01", { promo: true }),
      ]),
    ).toEqual({
      printingId: newestUnknown.printingId,
      outcome: "unknown-flags",
    });
    const newestPromo = printing("2025-01-01", { promo: true });
    expect(pickDefaultPrinting([printing("2023-01-01", { promo: true }), newestPromo])).toEqual({
      printingId: newestPromo.printingId,
      outcome: "no-plain-printing",
    });
    expect(pickDefaultPrinting([])).toBeNull();
  });

  it("sorts an unknown release date last and breaks ties deterministically", () => {
    const dated = printing("1999-01-01");
    expect(pickDefaultPrinting([printing(null), dated])?.printingId).toBe(dated.printingId);
    const a = printing("2020-01-01", { setCode: "aaa" });
    const b = printing("2020-01-01", { setCode: "bbb" });
    expect(pickDefaultPrinting([b, a])?.printingId).toBe(a.printingId);
  });

  it("takes a sharp picture first within a group, never across groups (#2007)", () => {
    const sharpPlain = printing("2015-01-01");
    const softPlain = printing("2024-01-01", { sharp: false });
    const sharpPromo = printing("2026-01-01", { promo: true });
    expect(pickDefaultPrinting([softPlain, sharpPlain, sharpPromo])).toEqual({
      printingId: sharpPlain.printingId,
      outcome: "plain",
    });
    expect(pickDefaultPrinting([sharpPromo, softPlain])).toEqual({
      printingId: softPlain.printingId,
      outcome: "plain",
    });
  });
});

describe("withAddPrinting", () => {
  let directory: string;
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("attaches the newest plain printing with its preferred finish and leaves an unknown card unchanged", async () => {
    directory = await mkdtemp(join(tmpdir(), "mtg-add-printing-"));
    const catalog = openDatabase(join(directory, "catalog.sqlite"));
    try {
      migrateDatabase(catalog);
      const snapshot = "20000000-0000-4000-8000-000000000001";
      const oracle = "10000000-0000-4000-8000-000000000001";
      catalog.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshot}', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
      catalog.sqlite
        .prepare(`INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES (?, 'Island', 'normal', '["U"]', 1, ?)`)
        .run(oracle, snapshot);
      const add = (id: string, released: string, finishes: string[]) => {
        catalog.sqlite
          .prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
            language, released_at, released_at_state, games_json, schema_version, source_snapshot_id,
            promo, promo_types_json, full_art, border_color, frame_effects_json, set_type)
            VALUES (?, ?, 'known', 'Island', 'tst', 'Set', '1', 'en', ?, 'known', '["paper"]', 1, ?,
            0, '[]', 0, 'black', '[]', 'expansion')`)
          .run(id, oracle, released, snapshot);
        catalog.sqlite
          .prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
            normal_uri, normal_uri_state, source_snapshot_id) VALUES (?, -1, 'highres_scan', 'https://x/s.jpg', 'known',
            'https://x/n.jpg', 'known', ?)`)
          .run(id, snapshot);
        for (const finish of finishes)
          catalog.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)").run(id, finish);
      };
      add("30000000-0000-4000-8000-000000000001", "2019-05-01", ["nonfoil", "foil"]);
      add("30000000-0000-4000-8000-000000000002", "2024-05-01", ["foil"]);
      expect(
        withAddPrinting(catalog, [{ oracleId: oracle }, { oracleId: "10000000-0000-4000-8000-000000000009" }]),
      ).toEqual([
        {
          oracleId: oracle,
          addPrinting: {
            printingId: "30000000-0000-4000-8000-000000000002",
            finish: "foil",
            faceIndex: -1,
            imageSize: "normal",
            smallImage: true,
          },
        },
        { oracleId: "10000000-0000-4000-8000-000000000009" },
      ]);
    } finally {
      catalog.close();
    }
  });

  it("keeps every card when the printing lookup throws", async () => {
    directory = await mkdtemp(join(tmpdir(), "mtg-add-printing-failure-"));
    const catalog = openDatabase(join(directory, "catalog.sqlite"));
    try {
      expect(withAddPrinting(catalog, [{ oracleId: "10000000-0000-4000-8000-000000000001" }])).toEqual([
        { oracleId: "10000000-0000-4000-8000-000000000001" },
      ]);
    } finally {
      catalog.close();
    }
  });
});

describe("readDefaultPrintings (#1009)", () => {
  let directory: string;
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("picks the ordinary printing for a card with many Secret Lair and a full-art printing, and the newest paper one for a promo-only card", async () => {
    directory = await mkdtemp(join(tmpdir(), "mtg-default-printing-"));
    const catalog = openDatabase(join(directory, "catalog.sqlite"));
    try {
      migrateDatabase(catalog);
      const snapshot = "20000000-0000-4000-8000-000000000001";
      const many = "10000000-0000-4000-8000-000000000001";
      const promoOnly = "10000000-0000-4000-8000-000000000002";
      catalog.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshot}', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
      for (const [id, name] of [
        [many, "Many Lairs"],
        [promoOnly, "Only Promos"],
      ] as const)
        catalog.sqlite
          .prepare(`INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
            VALUES (?, ?, 'normal', '[]', 1, ?)`)
          .run(id, name, snapshot);
      const add = (id: string, oracle: string, set: string, released: string, flags: Record<string, unknown> = {}) => {
        const row = {
          promo: 0,
          promo_types_json: "[]",
          full_art: 0,
          border_color: "black",
          frame_effects_json: "[]",
          set_type: "expansion",
          ...flags,
        };
        catalog.sqlite
          .prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
            language, released_at, released_at_state, games_json, schema_version, source_snapshot_id,
            promo, promo_types_json, full_art, border_color, frame_effects_json, set_type)
            VALUES (?, ?, 'known', 'x', ?, 'Set', '1', 'en', ?, 'known', '["paper"]', 1, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            id,
            oracle,
            set,
            released,
            snapshot,
            row.promo,
            row.promo_types_json,
            row.full_art,
            row.border_color,
            row.frame_effects_json,
            row.set_type,
          );
        catalog.sqlite
          .prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
            normal_uri, normal_uri_state, source_snapshot_id) VALUES (?, -1, 'highres_scan', 'https://x/s.jpg', 'known',
            'https://x/n.jpg', 'known', ?)`)
          .run(id, snapshot);
      };
      add("30000000-0000-4000-8000-000000000001", many, "ord", "2019-05-01");
      for (let i = 0; i < 5; i++)
        add(`30000000-0000-4000-8000-00000000010${i}`, many, "sld", `2024-0${i + 1}-01`, {
          promo: 1,
          promo_types_json: '["sldbonus"]',
          set_type: "box",
        });
      add("30000000-0000-4000-8000-000000000002", many, "fa", "2023-01-01", { full_art: 1 });
      add("30000000-0000-4000-8000-000000000003", promoOnly, "p1", "2020-01-01", { promo: 1 });
      add("30000000-0000-4000-8000-000000000004", promoOnly, "p2", "2022-01-01", { promo: 1 });
      const picked = readDefaultPrintings(catalog, [many, promoOnly, "10000000-0000-4000-8000-000000000009"]);
      expect(picked.get(many)).toEqual({ printingId: "30000000-0000-4000-8000-000000000001", outcome: "plain" });
      expect(picked.get(promoOnly)).toEqual({
        printingId: "30000000-0000-4000-8000-000000000004",
        outcome: "no-plain-printing",
      });
      expect(picked.size).toBe(2);
    } finally {
      catalog.close();
    }
  });

  async function readWithPrices(
    entries: readonly {
      oracle: string;
      printings: readonly {
        id: string;
        released: string;
        prices?: readonly { amount: string; finish?: string }[];
      }[];
    }[],
    cheapest?: boolean,
  ) {
    const dir = await mkdtemp(join(tmpdir(), "mtg-default-printing-prices-"));
    const catalog = openDatabase(join(dir, "catalog.sqlite"));
    try {
      migrateDatabase(catalog);
      const snapshot = "20000000-0000-4000-8000-000000000001";
      catalog.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshot}', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
      for (const { oracle, printings } of entries) {
        catalog.sqlite
          .prepare(`INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
            VALUES (?, 'Card', 'normal', '[]', 1, ?)`)
          .run(oracle, snapshot);
        for (const printing of printings) {
          catalog.sqlite
            .prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
              language, released_at, released_at_state, games_json, schema_version, source_snapshot_id,
              promo, promo_types_json, full_art, border_color, frame_effects_json, set_type)
              VALUES (?, ?, 'known', 'Card', 'tst', 'Set', '1', 'en', ?, 'known', '["paper"]', 1, ?,
              0, '[]', 0, 'black', '[]', 'expansion')`)
            .run(printing.id, oracle, printing.released, snapshot);
          catalog.sqlite
            .prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
              normal_uri, normal_uri_state, source_snapshot_id) VALUES (?, -1, 'highres_scan', 'https://x/s.jpg', 'known',
              'https://x/n.jpg', 'known', ?)`)
            .run(printing.id, snapshot);
          for (const price of printing.prices ?? []) {
            const finish = price.finish ?? "nonfoil";
            catalog.sqlite
              .prepare("INSERT OR IGNORE INTO printing_finishes (printing_id, finish) VALUES (?, ?)")
              .run(printing.id, finish);
            catalog.sqlite
              .prepare(`INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state,
                amount_reason, provider, basis, provider_item_id, purchase_uri, availability_state, available,
                availability_reason, observed_at, source_snapshot_id)
                VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'unknown', NULL,
                'not-provided', '2026-09-12T12:02:00.000Z', ?)`)
              .run(printing.id, finish, price.amount, snapshot);
          }
        }
      }
      return readDefaultPrintings(
        catalog,
        entries.map(({ oracle }) => oracle),
        cheapest,
      );
    } finally {
      catalog.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("takes the cheapest older printing with a money limit and keeps the ordinary default without one", async () => {
    const oracle = "10000000-0000-4000-8000-000000000001";
    const newer = "30000000-0000-4000-8000-000000000001";
    const older = "30000000-0000-4000-8000-000000000002";
    const entries = [
      {
        oracle,
        printings: [
          { id: newer, released: "2024-01-01", prices: [{ amount: "5.00" }] },
          { id: older, released: "2019-01-01", prices: [{ amount: "1.00" }] },
        ],
      },
    ];
    expect((await readWithPrices(entries)).get(oracle)).toEqual({ printingId: newer, outcome: "plain" });
    const picked = (await readWithPrices(entries, true)).get(oracle);
    expect(picked).toEqual({ printingId: older, outcome: "cheapest" });
  });

  it("keeps the ordinary default when it is already cheapest and takes a known cheaper printing over an unpriced default", async () => {
    const defaultCheapest = "10000000-0000-4000-8000-000000000002";
    const unknownDefault = "10000000-0000-4000-8000-000000000003";
    const picked = await readWithPrices(
      [
        {
          oracle: defaultCheapest,
          printings: [
            { id: "30000000-0000-4000-8000-000000000003", released: "2024-01-01", prices: [{ amount: "1.00" }] },
            { id: "30000000-0000-4000-8000-000000000004", released: "2019-01-01", prices: [{ amount: "5.00" }] },
          ],
        },
        {
          oracle: unknownDefault,
          printings: [
            { id: "30000000-0000-4000-8000-000000000005", released: "2024-01-01" },
            { id: "30000000-0000-4000-8000-000000000006", released: "2019-01-01", prices: [{ amount: "3.00" }] },
          ],
        },
      ],
      true,
    );
    expect(picked.get(defaultCheapest)).toEqual({
      printingId: "30000000-0000-4000-8000-000000000003",
      outcome: "plain",
    });
    expect(picked.get(unknownDefault)).toEqual({
      printingId: "30000000-0000-4000-8000-000000000006",
      outcome: "cheapest",
    });
  });

  it("keeps the ordinary default when no candidate has any known price", async () => {
    const oracle = "10000000-0000-4000-8000-000000000001";
    const newer = "30000000-0000-4000-8000-000000000001";
    const picked = await readWithPrices(
      [
        {
          oracle,
          printings: [
            { id: newer, released: "2024-01-01" },
            { id: "30000000-0000-4000-8000-000000000002", released: "2019-01-01" },
          ],
        },
      ],
      true,
    );
    expect(picked.get(oracle)).toEqual({ printingId: newer, outcome: "plain" });
  });

  it("picks the default printing's order among equally cheap printings", async () => {
    const oracle = "10000000-0000-4000-8000-000000000001";
    const equalDefault = "10000000-0000-4000-8000-000000000002";
    const picked = await readWithPrices(
      [
        {
          oracle,
          printings: [
            { id: "30000000-0000-4000-8000-000000000001", released: "2024-01-01", prices: [{ amount: "5.00" }] },
            { id: "30000000-0000-4000-8000-000000000002", released: "2020-01-01", prices: [{ amount: "2.00" }] },
            { id: "30000000-0000-4000-8000-000000000003", released: "2015-01-01", prices: [{ amount: "2.00" }] },
          ],
        },
        {
          oracle: equalDefault,
          printings: [
            { id: "30000000-0000-4000-8000-000000000004", released: "2024-01-01", prices: [{ amount: "2.00" }] },
            { id: "30000000-0000-4000-8000-000000000005", released: "2015-01-01", prices: [{ amount: "2.00" }] },
          ],
        },
      ],
      true,
    );
    expect(picked.get(oracle)).toEqual({
      printingId: "30000000-0000-4000-8000-000000000002",
      outcome: "cheapest",
    });
    expect(picked.get(equalDefault)).toEqual({
      printingId: "30000000-0000-4000-8000-000000000004",
      outcome: "plain",
    });
  });

  it("counts a foil-only price when choosing the cheapest printing", async () => {
    const oracle = "10000000-0000-4000-8000-000000000001";
    const older = "30000000-0000-4000-8000-000000000002";
    const picked = await readWithPrices(
      [
        {
          oracle,
          printings: [
            { id: "30000000-0000-4000-8000-000000000001", released: "2024-01-01", prices: [{ amount: "5.00" }] },
            { id: older, released: "2019-01-01", prices: [{ amount: "1.00", finish: "foil" }] },
          ],
        },
      ],
      true,
    );
    expect(picked.get(oracle)).toEqual({ printingId: older, outcome: "cheapest" });
  });
});
