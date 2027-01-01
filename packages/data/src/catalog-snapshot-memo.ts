import type { DatabaseConnection } from "./database.js";

// Production opens source modules while API readers may use the built package.
const projectionKey = Symbol.for("mtg-tool.catalog-snapshot-memo");
type CatalogProjection = DatabaseConnection & { [projectionKey]?: { owner: object; snapshot: string } };

/** Bind a verified split-store projection to the catalog shared by its response leases. */
export function bindCatalogSnapshotMemo(connection: DatabaseConnection, owner: object, snapshot: string): void {
  (connection as CatalogProjection)[projectionKey] = { owner, snapshot };
}

export function memoizeCatalogSnapshot<T>(load: (connection: DatabaseConnection) => T) {
  const entries = new WeakMap<object, { snapshot: string; value: T }>();
  return (connection: DatabaseConnection): T => {
    const projection = (connection as CatalogProjection)[projectionKey];
    const owner = projection?.owner ?? connection;
    const snapshot = projection?.snapshot ?? JSON.stringify(activeCatalogSources(connection));
    const cached = entries.get(owner);
    if (cached?.snapshot === snapshot) return cached.value;
    const value = load(connection);
    entries.set(owner, { snapshot, value });
    return value;
  };
}

export function activeCatalogSources(connection: DatabaseConnection): string[] {
  return connection.sqlite
    .prepare("SELECT id FROM source_snapshots WHERE status = 'active' ORDER BY id")
    .pluck()
    .all() as string[];
}
