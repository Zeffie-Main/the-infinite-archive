import type { CatalogReadLease, CatalogReadStore } from "./catalog-read-store.js";
import { createStatementCachedConnection } from "./catalog-read-view.js";
import type { DatabaseConnection } from "./database.js";
import { getPrintingBrowser } from "./printing-browser.js";

/**
 * One long-lived catalog reader per composition identity, shared by all requests. It keeps the temp views and
 * a statement cache, so a request pays neither the view build nor the statement planning (about 33 ms per
 * printing over the installed 8-component views). It must only serve catalog reads: it ends its user-database
 * snapshot, so user tables and `original_art_images` are not current on it.
 */
export interface SharedCatalogReader {
  /** Runs one synchronous read on the shared reader of the lease's composition, else on the lease's own connection. */
  use<T>(lease: CatalogReadLease, read: (connection: DatabaseConnection) => T): Promise<T>;
  /** Adopts the store's current composition and plans the hot printing statements. Errors propagate to the caller. */
  warm(): Promise<void>;
  /** Releases the reader and its component retention; later calls fall back to the lease connection. */
  close(): void;
}

const identityOf = (lease: CatalogReadLease) =>
  JSON.stringify([
    lease.storeId,
    lease.generationId,
    lease.dependencySetId,
    lease.activationSequence,
    lease.referenceEpoch,
    lease.sourceSnapshotId,
    lease.retainedGenerationIds,
  ]);

export function createSharedCatalogReader(store: Pick<CatalogReadStore, "acquire">): SharedCatalogReader {
  let current: { key: string; lease: CatalogReadLease; connection: DatabaseConnection } | undefined;
  let building: Promise<void> | undefined;
  let closed = false;

  const build = async () => {
    const lease = await store.acquire();
    try {
      const key = identityOf(lease);
      if (closed || current?.key === key) return;
      const connection = lease.connection;
      // The reader only touches attached catalog files; end the user-database snapshot so it never pins the WAL.
      if (connection.sqlite.inTransaction) connection.sqlite.exec("COMMIT");
      const previous = current;
      current = { key, lease, connection: createStatementCachedConnection(connection) };
      previous?.lease.release();
    } finally {
      if (current?.lease !== lease) lease.release();
    }
  };
  async function ensure(key: string): Promise<DatabaseConnection | undefined> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (current?.key === key) return current.connection;
      if (closed) return undefined;
      await (building ??= build().finally(() => (building = undefined)));
    }
    return current?.key === key ? current.connection : undefined;
  }

  return {
    async use(lease, read) {
      const shared = await ensure(identityOf(lease)).catch(() => undefined);
      // A rebuild queued ahead of this continuation may have closed it; check again in the same tick as the read.
      return read(shared && current?.connection === shared && shared.sqlite.open ? shared : lease.connection);
    },
    async warm() {
      await build();
      const connection = current?.connection;
      if (!connection) return;
      const first = connection.sqlite.prepare("SELECT printing_id FROM printings LIMIT 1").pluck().get() as
        | string
        | undefined;
      if (first) getPrintingBrowser(connection, { printingId: first }, { exactPrintingOnly: true });
    },
    close() {
      closed = true;
      const previous = current;
      current = undefined;
      previous?.lease.release();
    },
  };
}
