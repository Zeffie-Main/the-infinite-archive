// Decides which card database versions a store keeps after an update, and removes the files of retired ones.
import assert from "node:assert/strict";
import { chmod, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { type Family, scanCatalogReferences } from "../src/catalog-dependency-inventory.js";
import {
  type ProductionComposition,
  type ProductionCompositionInput,
  productionCompositionInventoryMetadataFor,
  productionCompositionReferences,
  readProductionActivationSnapshot,
  readProductionComposition,
  readRetiredComponentIds,
  receiptProvesSource,
} from "../src/catalog-production-activation.js";
import {
  type ProductionMappingComponent,
  type ProductionReferencePin,
  productionMappingQuery,
} from "../src/catalog-production-mapping.js";
import { immutableCatalogUri, openImmutableCatalog } from "../src/catalog-verified-files.js";
import { capturePriceHistoryFromStaging, openPriceHistory, PRICE_HISTORY_FILENAME } from "../src/price-history.js";
import { plainPath, unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { deleteRetiredDownloads } from "./catalog-production-latest-source.js";

const legacyId = "legacy-baseline";
type Key = readonly (string | number)[];

/** Every saved key that any version may satisfy, plus the token printings, which no foreign key covers. */
function savedKeys(db: Database.Database): { family: Family; key: Key }[] {
  const keys = new Map<string, { family: Family; key: Key }>();
  const add = (family: Family, key: Key) => keys.set(JSON.stringify([family, key]), { family, key });
  scanCatalogReferences(db, productionCompositionInventoryMetadataFor(db), (family, key) => {
    // Art and source keys resolve only through their pins; the plan below covers them.
    if (family !== "image" && family !== "source" && !key.includes(null)) add(family, key as Key);
  });
  if (db.prepare("SELECT 1 FROM pragma_table_info('deck_versions') WHERE name='tokens_json'").get())
    for (const tokens of db
      .prepare("SELECT tokens_json FROM deck_versions WHERE tokens_json IS NOT NULL")
      .pluck()
      .iterate() as Iterable<string>)
      for (const token of JSON.parse(tokens) as {
        relatedScryfallId: string;
        replaces?: string;
        image?: { printingId: string; faceIndex: number };
      }[]) {
        add("printing", [token.relatedScryfallId]);
        if (token.replaces) add("printing", [token.replaces]);
        if (token.image) {
          add("printing", [token.image.printingId]);
          add("image", [token.image.printingId, token.image.faceIndex]);
        }
      }
  return [...keys.values()];
}

/**
 * Saves the daily prices of every refreshed version, oldest day first, because the history refuses a
 * day older than its latest one. Returns the versions whose day is in the history.
 */
function savePriceDays(userPath: string, components: readonly ProductionMappingComponent[]): Set<string> {
  const saved = new Set<string>();
  try {
    const history = openPriceHistory(join(dirname(userPath), PRICE_HISTORY_FILENAME));
    try {
      const days = components.flatMap((component) => {
        if (component.kind !== "candidate") return [];
        const { providerUpdatedAt, snapshotId } = component.manifest.source;
        return providerUpdatedAt.state === "known"
          ? [{ component, snapshotId, updatedAt: new Date(providerUpdatedAt.value).toISOString() }]
          : [];
      });
      const captured = history.sqlite.prepare("SELECT 1 FROM ph_capture WHERE day=?");
      for (const { component, snapshotId, updatedAt } of days.sort((left, right) =>
        left.updatedAt < right.updatedAt ? -1 : 1,
      )) {
        const day = updatedAt.slice(0, 10);
        const dayNumber = Date.parse(`${day}T00:00:00Z`) / 86_400_000;
        if (!captured.get(dayNumber)) {
          component.lease.assertHeld();
          capturePriceHistoryFromStaging(history, immutableCatalogUri(component.lease.identity.path), {
            day,
            capturedAt: new Date().toISOString(),
            sourceSnapshotId: snapshotId,
          });
        }
        if (captured.get(dayNumber)) saved.add(component.generationId);
      }
    } finally {
      history.close();
    }
  } catch {
    // A version whose prices were not saved stays; the next update tries again.
  }
  return saved;
}

export type ProductionRetentionPlan = Required<
  Pick<ProductionCompositionInput, "components" | "historicalFallbackOrder" | "referencePins">
> &
  Pick<ProductionCompositionInput, "retirement">;

/** `components` are all registered live versions; `next` is the version about to become current. */
export function planProductionRetention(input: {
  db: Database.Database;
  userPath: string;
  composition: ProductionComposition;
  components: readonly ProductionMappingComponent[];
  next?: ProductionMappingComponent;
}): ProductionRetentionPlan {
  const { db, composition, next } = input;
  const older = input.components.filter((component) => component.generationId !== next?.generationId);
  const byId = new Map(
    [...(next ? [next] : []), ...older].map((component) => [component.generationId, component] as const),
  );
  const previousId = composition.currentGenerationId;
  const fallback = [...new Set([previousId, ...composition.historicalFallbackOrder])].filter(
    (id) => id !== next?.generationId,
  );
  const kept = new Set([previousId, ...(next ? [next.generationId] : []), legacyId]);
  // The new version's day is saved too: if its switch fails, recovery may retire it without another chance.
  const pricesSaved = savePriceDays(input.userPath, [...byId.values()]);
  for (const { generationId } of older)
    if (generationId !== legacyId && !pricesSaved.has(generationId)) kept.add(generationId);

  const connections = new Map<string, ReturnType<typeof openImmutableCatalog>>();
  const statements = new Map<string, Database.Statement>();
  const read = (generationId: string, sql: string, key: Key) => {
    const component = byId.get(generationId);
    assert(component, "Saved data names a card database version that is not available");
    let connection = connections.get(generationId);
    if (!connection) connections.set(generationId, (connection = openImmutableCatalog(component.lease)));
    const statementKey = JSON.stringify([generationId, sql]);
    let statement = statements.get(statementKey);
    if (!statement) statements.set(statementKey, (statement = connection.sqlite.prepare(sql)));
    return statement.get(...key) as Record<string, unknown> | undefined;
  };
  const artSql = `SELECT small_uri_state='known' AS small,normal_uri_state='known' AS normal
    FROM printing_images WHERE printing_id=? AND face_index=?`;
  /** The kept version that can serve an art pin whose own version leaves. */
  const pinTarget = (pin: ProductionReferencePin): string | undefined => {
    const original = read(pin.generationId, artSql, pin.key);
    assert(original, "A saved art pin is missing from its own card database version");
    return [...new Set([previousId, ...(next ? [next.generationId] : []), ...fallback, ...kept])]
      .filter((id) => kept.has(id))
      .find((id) => {
        const row = read(id, artSql, pin.key);
        // A version that lost the picture address can't stand in for one that has it.
        return row && Number(row.small) >= Number(original.small) && Number(row.normal) >= Number(original.normal);
      });
  };
  try {
    for (const { family, key } of savedKeys(db)) {
      const sql = productionMappingQuery("main", family);
      if ([...kept].some((id) => read(id, sql, key))) continue;
      // Found nowhere (a token no version knows) holds nothing.
      const holder = fallback.find((id) => read(id, sql, key));
      if (holder) kept.add(holder);
    }
    const { referencePins: pins, retiredSources } = productionCompositionReferences(db, composition);
    // Deck legality reads each format's active rules profile source from the served card data, not from a receipt.
    const profileSources = db
      .prepare(
        `SELECT catalog_source_snapshot_id FROM commander_rules_profile_heads
          JOIN commander_rules_profiles USING(profile_id)`,
      )
      .pluck()
      .all();
    for (const pin of pins) {
      const source = pin.family === "source" ? String(pin.key[0]) : undefined;
      if (kept.has(pin.generationId) || (source && retiredSources.has(source))) continue;
      if (source ? profileSources.includes(source) || !receiptProvesSource(db, pin) : !pinTarget(pin))
        kept.add(pin.generationId);
    }
    // A source pin never moves: its version's receipt goes on proving it.
    const referencePins = pins.map((pin) =>
      pin.family === "source" || kept.has(pin.generationId) ? pin : { ...pin, generationId: pinTarget(pin)! },
    );
    const leaving = older.filter(({ generationId }) => !kept.has(generationId));
    const known = new Set(composition.members.map((member) => member.generationId));
    return {
      components: [...(next ? [next] : []), ...older.filter(({ generationId }) => kept.has(generationId))],
      historicalFallbackOrder: [...new Set([...fallback, ...older.map(({ generationId }) => generationId)])].filter(
        (id) => kept.has(id),
      ),
      referencePins,
      ...(leaving.length
        ? {
            retirement: {
              retiredAt: new Date().toISOString(),
              components: leaving.map(({ generationId }) => ({
                generationId,
                reason: known.has(generationId) ? ("superseded" as const) : ("failed-update" as const),
              })),
            },
          }
        : {}),
    };
  } finally {
    for (const connection of connections.values()) connection.close();
  }
}

async function removeSealed(path: string, remove: (path: string) => Promise<void>, unseal: (path: string) => void) {
  try {
    await remove(path);
  } catch (error) {
    // A held file reports EBUSY and stays. Only a sealed one is unsealed and tried again.
    if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    if (process.platform === "win32") unseal(path);
    await chmod(path, 0o700);
    await remove(path);
  }
}

/** The source hash in a version's registered receipt, which survives its component folder. */
function registeredSourceHash(db: Database.Database, generationId: string): string | undefined {
  const row = db
    .prepare("SELECT receipt_json FROM catalog_store_components WHERE generation_id=?")
    .get(generationId) as { receipt_json: string } | undefined;
  if (!row) return undefined;
  try {
    const hash = (JSON.parse(row.receipt_json) as { manifest?: { source?: { contentSha256?: unknown } } }).manifest
      ?.source?.contentSha256;
    return typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash) ? hash : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Deletes the files of retired versions that neither the active nor the previous set names. Never throws:
 * whatever can't be deleted now (a reader still holds it) is tried again after the next update.
 */
export async function deleteRetiredComponentFiles(db: Database.Database, userPath: string): Promise<string[]> {
  const deleted: string[] = [];
  try {
    const { head } = readProductionActivationSnapshot(db);
    if (head.state !== "healthy") return deleted;
    const named = new Set<string>();
    for (const setId of [head.activeSetId, head.previousSetId])
      if (setId && db.prepare("SELECT 1 FROM catalog_set_compositions WHERE set_id=?").get(setId))
        for (const { generationId } of readProductionComposition(db, setId).members) named.add(generationId);
    const root = join(dirname(userPath), "components");
    const retiredIds = readRetiredComponentIds(db);
    for (const generationId of retiredIds) {
      const directory = join(root, generationId);
      if (named.has(generationId) || dirname(directory) !== root || basename(directory) !== generationId) continue;
      try {
        await plainPath(directory, "directory");
        const files = await readdir(directory);
        for (const file of files) await plainPath(join(directory, file), "file");
        // The database goes first: while any reader holds it, Windows refuses and nothing else is touched.
        for (const file of files.sort((left, right) => +(right === "catalog.sqlite") - +(left === "catalog.sqlite")))
          await removeSealed(join(directory, file), unlink, unsealOwnedWindowsFile);
        await removeSealed(directory, rmdir, unsealOwnedWindowsDirectory);
        deleted.push(generationId);
      } catch {
        // Already gone, held by a reader, or not a plain folder of ours.
      }
    }
    const retiredHashes = new Set<string>();
    for (const generationId of retiredIds) {
      if (generationId === legacyId) continue;
      const hash = registeredSourceHash(db, generationId);
      if (hash) retiredHashes.add(hash);
    }
    const keptHashes = new Set<string>();
    for (const generationId of named) {
      if (generationId === legacyId) continue;
      const hash = registeredSourceHash(db, generationId);
      // Without every kept hash, no download can be positively identified as retired.
      if (!hash) return deleted;
      keptHashes.add(hash);
    }
    await deleteRetiredDownloads(userPath, retiredHashes, keptHashes);
  } catch {
    // Clean-up never fails an update.
  }
  return deleted;
}
