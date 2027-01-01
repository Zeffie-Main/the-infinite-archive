import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { hasBinderPresentationFacet, namedCollectionPresentationTables } from "./named-collection-schema.js";
import { catalogUserTables as userTables, hasCommanderProfileActivationStorage } from "./catalog-reference-control.js";
import { hasWishlistLists, wishlistTablesFor } from "./wishlist-schema.js";

export type KeyValue = string | number | null;
export type Family = "oracle" | "printing" | "printing-oracle" | "finish" | "image" | "source";
export interface CatalogReference {
  table: string;
  rowKey: KeyValue[];
  columns: string[];
}
type Reference = CatalogReference;
export interface Requirement {
  family: Family;
  key: Exclude<KeyValue, null>[];
  references: Reference[];
}
interface UnconstrainedReference extends Reference {
  family: Family;
  key: KeyValue[];
  state: "nullable-reference";
}
interface Column {
  name: string;
  pk: number;
}
interface ForeignKey {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
}
type Row = Record<string, KeyValue>;

const registries = [
  { table: "catalog_oracle_identities", columns: ["oracle_id"], family: "oracle" },
  { table: "catalog_printing_identities", columns: ["printing_id"], family: "printing" },
  { table: "catalog_printing_identities", columns: ["printing_id", "oracle_id"], family: "printing-oracle" },
  { table: "catalog_finish_identities", columns: ["printing_id", "finish"], family: "finish" },
  { table: "catalog_image_identities", columns: ["printing_id", "face_index"], family: "image" },
  { table: "catalog_sources", columns: ["source_snapshot_id"], family: "source" },
] as const;
const expectedCatalogForeignKeyGroups: Record<string, number> = {
  import_rows: 3,
  inventory_lots: 4,
  deck_entries: 3,
  deck_presentations: 1,
  named_collection_presentations: 1,
  commander_rules_profiles: 1,
  catalog_printing_identities: 1,
  catalog_finish_identities: 1,
  catalog_image_identities: 1,
  wishlists: 1,
  wishlist_items: 3,
  wishlist_deck_wants: 2,
};
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const compare = (a: unknown, b: unknown) => {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
};

/** Startup/activation inventory inside an already validated user snapshot, never per request. */
export function captureCatalogReferences(user: Database.Database, metadataTables: readonly string[]) {
  const requirements = new Map<string, Requirement>();
  const unconstrainedReferences: UnconstrainedReference[] = [];
  const tableCoverage = scanCatalogReferences(user, metadataTables, (family, key, reference) => {
    if (key.some((value) => value === null)) {
      unconstrainedReferences.push({ ...reference, family, key, state: "nullable-reference" });
      return;
    }
    const id = JSON.stringify([family, key]);
    const requirement = requirements.get(id) ?? { family, key: key as Exclude<KeyValue, null>[], references: [] };
    requirement.references.push(reference);
    requirements.set(id, requirement);
  });
  const orderedRequirements = [...requirements.values()];
  requirements.clear();
  for (const requirement of orderedRequirements) {
    if (requirement.references.length > 1)
      requirement.references = [
        ...new Map(requirement.references.map((reference) => [JSON.stringify(reference), reference])).values(),
      ].sort(compare);
  }
  orderedRequirements.sort((left, right) =>
    left.family < right.family ? -1 : left.family > right.family ? 1 : compare(left.key, right.key),
  );
  return {
    requirements: orderedRequirements,
    unconstrainedReferences: unconstrainedReferences.sort(compare),
    tableCoverage,
  };
}

/** Complete table/FK and row traversal shared by materialized and disk-spooled inventories. */
export function catalogUserRowTablesFor(user: Database.Database): readonly string[] {
  return [
    ...userTables,
    ...wishlistTablesFor(user),
    ...(hasBinderPresentationFacet(user) ? namedCollectionPresentationTables : []),
  ];
}

export function scanCatalogReferences(
  user: Database.Database,
  metadataTables: readonly string[],
  visit: (family: Family, key: KeyValue[], reference: CatalogReference) => void,
) {
  const rowTables = catalogUserRowTablesFor(user);
  const tables = [...new Set([...rowTables, ...registries.map((registry) => registry.table)])].sort();
  const optionalMetadataTables = hasCommanderProfileActivationStorage(user) ? ["commander_profile_activations"] : [];
  const actualTables = (
    user.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {
      name: string;
    }[]
  )
    .map((row) => row.name)
    .sort();
  assert.deepEqual(
    actualTables,
    [...new Set([...tables, ...metadataTables, ...optionalMetadataTables])].sort(),
    "Unclassified or missing user-store table; review dependency coverage first",
  );
  const tableCoverage: { table: string; rows: number; rowsSha256: string; catalogForeignKeyGroups: number }[] = [];

  function add(family: Family, key: KeyValue[], reference: Reference) {
    assert(
      key.every(
        (value) =>
          value === null || typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)),
      ),
      "Unsupported reference key",
    );
    visit(family, key, reference);
  }

  // The single-list wishlist, before its upgrade, had no cover.
  const coverlessWishlists = !hasWishlistLists(user);

  for (const table of tables) {
    const columns = user.prepare(`PRAGMA table_info(${quote(table)})`).all() as Column[];
    const primaryKey = columns
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    assert(primaryKey.length > 0, `No stable row key for ${table}`);
    const foreignKeys = user.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all() as ForeignKey[];
    const groups = [...new Set(foreignKeys.map((fk) => fk.id))].map((id) =>
      foreignKeys.filter((fk) => fk.id === id).sort((a, b) => a.seq - b.seq),
    );
    let catalogForeignKeyGroups = 0;
    for (const group of groups) {
      const target = group[0]!.table;
      const registry = registries.find(
        (candidate) =>
          candidate.table === target && JSON.stringify(candidate.columns) === JSON.stringify(group.map((fk) => fk.to)),
      );
      if (!registry) {
        assert(
          rowTables.some((name) => name === target) || metadataTables.some((name) => name === target),
          `Unclassified catalog FK in ${table}: ${target}`,
        );
        continue;
      }
      catalogForeignKeyGroups += 1;
    }
    assert.equal(
      catalogForeignKeyGroups,
      table === "wishlists" && coverlessWishlists ? 0 : (expectedCatalogForeignKeyGroups[table] ?? 0),
      `Changed catalog FK coverage in ${table}; review dependency coverage first`,
    );
    const rowDigest = createHash("sha256").update("[");
    let count = 0;
    const catalogGroups = groups.flatMap((group) => {
      const registry = registries.find(
        (candidate) =>
          candidate.table === group[0]!.table &&
          JSON.stringify(candidate.columns) === JSON.stringify(group.map((fk) => fk.to)),
      );
      return registry ? [{ group, registry }] : [];
    });
    const ownRegistries = registries.filter((candidate) => candidate.table === table);
    // Keep every baseline identity without materializing an additional entire table/JSON string.
    for (const row of user
      .prepare(`SELECT * FROM ${quote(table)} ORDER BY ${primaryKey.map(quote).join(",")}`)
      .iterate() as Iterable<Row>) {
      if (count++) rowDigest.update(",");
      rowDigest.update(JSON.stringify(row));
      for (const { group, registry } of catalogGroups)
        add(
          registry.family,
          group.map((fk) => row[fk.from]!),
          {
            table,
            rowKey: primaryKey.map((column) => row[column]!),
            columns: group.map((fk) => fk.from),
          },
        );
      for (const registry of ownRegistries)
        add(
          registry.family,
          registry.columns.map((column) => row[column]!),
          {
            table,
            rowKey: primaryKey.map((column) => row[column]!),
            columns: [...registry.columns],
          },
        );
    }
    rowDigest.update("]");
    tableCoverage.push({ table, rows: count, rowsSha256: rowDigest.digest("hex"), catalogForeignKeyGroups });
  }
  return tableCoverage;
}
