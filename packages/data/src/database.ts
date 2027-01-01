import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { normalizeCatalogName } from "@mtg-tool/shared";
import { registerBoosterKind } from "./booster-kind.js";
import { assertCurrentUserStore } from "./registered-decks-schema.js";
import * as schema from "./schema.js";

export interface OpenDatabaseOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
}

export interface DatabaseConnection {
  sqlite: BetterSqlite3.Database;
  db: BetterSQLite3Database<typeof schema>;
  close(): void;
}

export function openDatabase(filename: string, options: OpenDatabaseOptions = {}): DatabaseConnection {
  const sqlite = new BetterSqlite3(filename, {
    readonly: options.readonly ?? false,
    fileMustExist: options.fileMustExist ?? false,
    timeout: 5_000,
  });

  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.function("fold_name", { deterministic: true }, normalizeCatalogName);
  registerBoosterKind(sqlite);

  if (options.readonly) {
    sqlite.pragma("query_only = ON");
  } else if (filename !== ":memory:") {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
  }

  return {
    sqlite,
    db: drizzle(sqlite, { schema }),
    close: () => sqlite.close(),
  };
}

/** Early old-store refusal: opens read-only, writes nothing, and closes before any writer exists. */
export function assertCurrentUserStoreFile(filename: string): void {
  // A complete main file with no sidecars can be opened immutably, so SQLite
  // cannot create -wal/-shm just to inspect the schema.
  const sidecars = existsSync(`${filename}-wal`) || existsSync(`${filename}-shm`);
  const target = sidecars
    ? filename
    : (() => {
        const uri = pathToFileURL(filename);
        uri.search = "mode=ro&immutable=1";
        return uri.href;
      })();
  const connection = openDatabase(target, { readonly: true, fileMustExist: true });
  try {
    assertCurrentUserStore(connection.sqlite);
  } finally {
    connection.close();
  }
}
