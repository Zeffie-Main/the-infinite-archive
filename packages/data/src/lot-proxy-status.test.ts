import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { lotMergedProxyStateSql, lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";

const unknown = { state: "unknown", reason: "not-in-source" };

describe("lot proxy status from the stored source row", () => {
  it("reads explicit true and false case-insensitively", () => {
    expect(lotProxyStatus('{"proxy":"false"}')).toEqual({ state: "known", value: false });
    expect(lotProxyStatus('{"proxy":"true"}')).toEqual({ state: "known", value: true });
    expect(lotProxyStatus('{"proxy":" TRUE "}')).toEqual({ state: "known", value: true });
    expect(lotProxyStatus('{"proxy":"False","signed":"true"}')).toEqual({ state: "known", value: false });
  });

  it("assumes a holding is not a proxy unless its source row says true (D102)", () => {
    const notProxy = { state: "known", value: false };
    for (const raw of [
      null,
      undefined,
      "{}",
      '{"proxy":""}',
      '{"proxy":"  "}',
      '{"proxy":null}',
      '{"signed":"false"}',
      '{"signed":"true"}',
    ])
      expect(lotProxyStatus(raw), String(raw)).toEqual(notProxy);
  });

  it("keeps a present but unreadable value explicitly unknown", () => {
    for (const raw of [
      "",
      "not json",
      "[]",
      "null",
      "42",
      '{"proxy":"maybe"}',
      '{"proxy":"yes"}',
      '{"proxy":1}',
      '{"proxy":true}',
      '{"proxy":{}}',
    ])
      expect(lotProxyStatus(raw), String(raw)).toEqual(unknown);
  });

  it("prefers exact stored values and only falls back on null or absence", () => {
    const rawTrue = '{"proxy":"true"}';
    const rawFalse = '{"proxy":"false"}';
    expect(lotProxyStatus(rawFalse, "true")).toEqual({ state: "known", value: true });
    expect(lotProxyStatus(rawTrue, "false")).toEqual({ state: "known", value: false });
    expect(lotProxyStatus(rawTrue, null)).toEqual(lotProxyStatus(rawTrue));
    for (const stored of ["unknown", "TRUE", " false ", "", 0, false]) {
      expect(lotProxyStatus(rawFalse, stored), String(stored)).toEqual(unknown);
    }
  });

  it("probes the active lot relation, including a TEMP view shadowing the table", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE inventory_lots (id TEXT)");
      expect(() => lotMergedProxyStateSql("lot; DROP TABLE inventory_lots", db)).toThrow("Invalid inventory lot alias");
      expect(lotMergedProxyStateSql("lot", db)).toBe("NULL");
      db.exec("ALTER TABLE inventory_lots ADD COLUMN merged_proxy_state TEXT");
      db.exec("INSERT INTO inventory_lots VALUES ('one', 'false')");
      const read = () =>
        db
          .prepare(`SELECT ${lotMergedProxyStateSql("lot", db)} FROM inventory_lots lot`)
          .pluck()
          .get();
      expect(read()).toBe("false");
      db.exec("CREATE TEMP VIEW inventory_lots AS SELECT id FROM main.inventory_lots");
      expect(read()).toBeNull();
      db.exec("DROP VIEW temp.inventory_lots");
      expect(read()).toBe("false");
    } finally {
      db.close();
    }
  });

  it("rejects an unsafe alias instead of building SQL from it", () => {
    expect(() => lotSourceRowJsonSql("lot; DROP TABLE import_rows")).toThrow();
    expect(() => lotSourceRowJsonSql("1lot")).toThrow();
    expect(lotSourceRowJsonSql("lot")).toContain("lot.import_batch_id");
  });

  it("joins a lot to its own import row and yields NULL for a lot with no import row", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE import_rows(batch_id TEXT NOT NULL, row_ordinal INTEGER NOT NULL, raw_values_json TEXT NOT NULL, PRIMARY KEY(batch_id,row_ordinal));
        CREATE TABLE inventory_lots(id TEXT PRIMARY KEY, import_batch_id TEXT, import_row_ordinal INTEGER);
        INSERT INTO import_rows VALUES('b1',1,'{"proxy":"false"}'),('b1',2,'{"proxy":"true"}'),('b2',1,'{"signed":"true"}');
        INSERT INTO inventory_lots VALUES('real-false','b1',1),('real-true','b1',2),('no-flag','b2',1),('manual',NULL,NULL),('dangling','b9',1);
      `);
      const sql = `SELECT id, ${lotSourceRowJsonSql("inventory_lots")} AS source_row_json FROM inventory_lots ORDER BY id`;
      const statuses = Object.fromEntries(
        (db.prepare(sql).all() as { id: string; source_row_json: string | null }[]).map((row) => [
          row.id,
          lotProxyStatus(row.source_row_json),
        ]),
      );
      expect(statuses).toEqual({
        // No import row (manual holding) and a row without a Proxy value are assumed not proxies.
        dangling: { state: "known", value: false },
        manual: { state: "known", value: false },
        "no-flag": { state: "known", value: false },
        "real-false": { state: "known", value: false },
        "real-true": { state: "known", value: true },
      });
      // An aliased query (as the comparison uses) gives the same answers.
      const aliased = db
        .prepare(
          `SELECT lot.id, ${lotSourceRowJsonSql("lot")} AS source_row_json FROM inventory_lots lot ORDER BY lot.id`,
        )
        .all() as { id: string; source_row_json: string | null }[];
      expect(aliased.map((row) => lotProxyStatus(row.source_row_json))).toEqual(Object.values(statuses));
    } finally {
      db.close();
    }
  });
});
