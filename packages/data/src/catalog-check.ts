// Metadata-only catalog update check. One bulk-metadata request is compared with
// the active snapshot's pins; nothing here downloads, stages, inserts or activates.

import { type CatalogUpdateCheck, catalogUpdateCheckSchema } from "@mtg-tool/shared";
import type Database from "better-sqlite3";
import { z } from "zod";
import { SCRYFALL_ALL_CARDS_FEED, SCRYFALL_CATALOG_PROVIDER } from "./catalog-source.js";
import { ScryfallClient, ScryfallHttpError } from "./scryfall-client.js";

const CHECK_KEY = "catalog-update-check";

/** Only a transport failure means the source was unreachable; every received but unusable answer is unreadable. */
function isConnectionFailure(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (/^(?:fetch failed|Scryfall request failed after \d+ attempts\.)$/u.test(current.message)) return true;
  }
  return false;
}

/** The active catalog's identity and provider date, read from its own snapshot row. */
interface CatalogPins {
  snapshotId: string;
  providerUpdatedAt: string | null;
}

const storedCheckSchema = z.strictObject({
  check: catalogUpdateCheckSchema,
  activeSnapshotId: z.string().min(1).nullable(),
});

export function readCatalogPins(sqlite: Database.Database): CatalogPins | null {
  const row = sqlite
    .prepare(`
    SELECT id, provider_updated_at
    FROM source_snapshots
    WHERE status='active' AND provider=? AND feed=?
  `)
    .get(SCRYFALL_CATALOG_PROVIDER, SCRYFALL_ALL_CARDS_FEED) as
    | { id: string; provider_updated_at: string | null }
    | undefined;
  return row ? { snapshotId: row.id, providerUpdatedAt: row.provider_updated_at } : null;
}

/** A check belongs to the snapshot it compared against; a new active snapshot retires it. */
export function readCatalogUpdateCheck(
  sqlite: Database.Database,
  activeSnapshotId: string | null,
): CatalogUpdateCheck | null {
  const row = sqlite.prepare("SELECT value FROM app_metadata WHERE key=?").get(CHECK_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  let stored: z.infer<typeof storedCheckSchema>;
  try {
    stored = storedCheckSchema.parse(JSON.parse(row.value));
  } catch {
    return null;
  }
  return stored.activeSnapshotId === activeSnapshotId ? stored.check : null;
}

/**
 * One request to the configured bulk metadata, compared with the active pins.
 * Offline, a non-2xx response, malformed metadata or absent pins are `unknown`,
 * never `current`. When `metadataSqlite` is supplied the result and check time
 * are persisted in its `app_metadata`, keyed to the snapshot it checked; the
 * production store omits it because its identity metadata is immutable.
 */
export async function checkScryfallCatalog(options: {
  active: CatalogPins | null;
  /** Where the check record is kept; omit to check without writing anything. */
  metadataSqlite?: Database.Database;
  client?: Pick<ScryfallClient, "discoverAllCards">;
  now?: () => Date;
}): Promise<CatalogUpdateCheck> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  let check: CatalogUpdateCheck;
  if (!options.active?.providerUpdatedAt) {
    check = {
      result: "unknown",
      checkedAt,
      message: "The active card data has no source date, so an update cannot be checked.",
    };
  } else {
    try {
      const item = await (options.client ?? new ScryfallClient()).discoverAllCards();
      check =
        item.updated_at === options.active.providerUpdatedAt
          ? { result: "current", checkedAt, message: "The card list is current." }
          : {
              result: "update-available",
              checkedAt,
              message: "A newer card list is available. Refresh full card and price data to install it.",
            };
    } catch (error) {
      check = {
        result: "unknown",
        checkedAt,
        message:
          error instanceof ScryfallHttpError
            ? `The card data source returned HTTP ${error.status}, so the update check is unknown.`
            : isConnectionFailure(error)
              ? "The card data source could not be reached, so the update check is unknown."
              : "The card data source sent an unreadable answer, so the update check is unknown.",
      };
    }
  }
  if (options.metadataSqlite) {
    const stored: z.infer<typeof storedCheckSchema> = {
      check,
      activeSnapshotId: options.active?.snapshotId ?? null,
    };
    options.metadataSqlite
      .prepare("INSERT INTO app_metadata (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(CHECK_KEY, JSON.stringify(stored));
  }
  return check;
}
