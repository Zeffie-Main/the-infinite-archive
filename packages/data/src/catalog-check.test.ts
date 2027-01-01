import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkScryfallCatalog, readCatalogPins, readCatalogUpdateCheck } from "./catalog-check.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { type ScryfallBulkItem, ScryfallClient, ScryfallHttpError } from "./scryfall-client.js";

const providerUpdatedAt = "2026-10-01T00:00:00.000Z";
const checkedAt = "2026-10-02T12:00:00.000Z";
const bulkItem: ScryfallBulkItem = {
  id: "40000000-0000-4000-8000-000000000001",
  type: "all_cards",
  name: "Fixture All Cards",
  updated_at: providerUpdatedAt,
  compressed_size: 1024,
  jsonl_download_uri: "https://data.scryfall.io/never-requested.jsonl.gz",
};

let connection: DatabaseConnection;

beforeEach(() => {
  connection = openDatabase(":memory:");
  migrateDatabase(connection);
  connection.sqlite
    .prepare(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
  `)
    .run(
      "snapshot-1",
      "scryfall",
      "all_cards",
      providerUpdatedAt,
      "known",
      null,
      "2026-10-01T00:01:00.000Z",
      "a".repeat(64),
      "scryfall-card-object-v1",
      "active",
    );
});

afterEach(() => connection.close());

function fakeClient(result: ScryfallBulkItem | Error) {
  const calls = { discover: 0, get: 0 };
  const client: Pick<ScryfallClient, "discoverAllCards"> = {
    async discoverAllCards() {
      calls.discover += 1;
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { client, calls };
}

function rowCounts() {
  const count = (table: string) =>
    (connection.sqlite.prepare(`SELECT count(*) count FROM ${table}`).get() as { count: number }).count;
  return { snapshots: count("source_snapshots"), cards: count("oracle_cards") };
}

function check(result: ScryfallBulkItem | Error) {
  const { client, calls } = fakeClient(result);
  return {
    calls,
    run: () =>
      checkScryfallCatalog({
        active: readCatalogPins(connection.sqlite),
        metadataSqlite: connection.sqlite,
        client,
        now: () => new Date(checkedAt),
      }),
  };
}

describe("catalog update check", () => {
  it("reports current for unchanged metadata with no download, staging, insert or activation", async () => {
    const before = rowCounts();
    const metadata = check(bulkItem);
    const outcome = await metadata.run();
    expect(outcome).toEqual({ result: "current", checkedAt, message: "The card list is current." });
    // One metadata request; the fake's download path was never reachable.
    expect(metadata.calls).toEqual({ discover: 1, get: 0 });
    expect(rowCounts()).toEqual(before);
    expect(readCatalogUpdateCheck(connection.sqlite, "snapshot-1")).toEqual(outcome);
  });

  it("reports update-available for a newer provider date and leaves the active catalog untouched", async () => {
    const before = rowCounts();
    const outcome = await check({ ...bulkItem, updated_at: "2026-10-02T00:00:00.000Z" }).run();
    expect(outcome.result).toBe("update-available");
    expect(outcome.message).toContain("Refresh full card and price data");
    expect(rowCounts()).toEqual(before);
    const active = connection.sqlite.prepare("SELECT id, provider_updated_at, status FROM source_snapshots").all();
    expect(active).toEqual([{ id: "snapshot-1", provider_updated_at: providerUpdatedAt, status: "active" }]);
    expect(readCatalogUpdateCheck(connection.sqlite, "snapshot-1")).toEqual(outcome);
  });

  it.each([
    ["offline", new Error("fetch failed"), "could not be reached"],
    [
      "offline after retries",
      new Error("Scryfall request failed after 3 attempts.", { cause: new TypeError("fetch failed") }),
      "could not be reached",
    ],
    ["non-2xx", new ScryfallHttpError("Scryfall request failed with HTTP 503.", 503), "HTTP 503"],
    [
      "malformed",
      new Error("Scryfall bulk metadata is not valid JSON."),
      "The card data source sent an unreadable answer, so the update check is unknown.",
    ],
    [
      "empty feed",
      new Error("Expected one Scryfall all_cards feed; found 0."),
      "The card data source sent an unreadable answer, so the update check is unknown.",
    ],
  ])("reports unknown, never current, for %s", async (_name, error, expected) => {
    const outcome = await check(error).run();
    expect(outcome.result).toBe("unknown");
    expect(outcome.message).toContain(expected);
    expect(outcome.message).not.toContain("card list is current");
    expect(readCatalogUpdateCheck(connection.sqlite, "snapshot-1")).toEqual(outcome);
  });

  it.each([
    ["invalid JSON", "{ not json"],
    ["wrong shape", JSON.stringify({ data: [{ id: "not-a-uuid" }] })],
    ["missing bulk entry", JSON.stringify({ data: [{ ...bulkItem, type: "oracle_cards" }] })],
  ])("calls a received but %s answer unreadable, not unreachable", async (_name, body) => {
    const client = new ScryfallClient({
      fetch: async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
      sleep: async () => {},
      minimumIntervalMs: 0,
      maximumAttempts: 1,
    });
    const outcome = await checkScryfallCatalog({
      active: readCatalogPins(connection.sqlite),
      client,
      now: () => new Date(checkedAt),
    });
    expect(outcome).toEqual({
      result: "unknown",
      checkedAt,
      message: "The card data source sent an unreadable answer, so the update check is unknown.",
    });
  });

  it("reports unknown when the active catalog has no pinned source date", async () => {
    connection.sqlite
      .prepare(
        "UPDATE source_snapshots SET provider_updated_state='unknown', provider_updated_at=NULL, provider_updated_reason='not-provided'",
      )
      .run();
    const metadata = check(bulkItem);
    const outcome = await metadata.run();
    expect(outcome.result).toBe("unknown");
    expect(outcome.message).toContain("no source date");
    expect(metadata.calls.discover).toBe(0);
  });

  it("retires a persisted check when the active snapshot changes", async () => {
    await check(bulkItem).run();
    connection.sqlite.prepare("UPDATE source_snapshots SET id='snapshot-2' WHERE id='snapshot-1'").run();
    expect(readCatalogPins(connection.sqlite)).toEqual({ snapshotId: "snapshot-2", providerUpdatedAt });
    expect(readCatalogUpdateCheck(connection.sqlite, "snapshot-2")).toBeNull();
  });

  it("ignores a malformed persisted check instead of trusting it", async () => {
    connection.sqlite
      .prepare("INSERT INTO app_metadata (key,value) VALUES (?,?)")
      .run("catalog-update-check", JSON.stringify({ check: { result: "current" }, activeSnapshotId: "snapshot-1" }));
    expect(readCatalogUpdateCheck(connection.sqlite, "snapshot-1")).toBeNull();
  });
});
