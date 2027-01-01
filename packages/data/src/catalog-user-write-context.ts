import type { DatabaseConnection } from "./database.js";

// Internal, synchronous capability. Only the prepared user-write closures grant it;
// neither a readonly projection marker nor a schema version authorizes writes.
const contexts = new WeakMap<DatabaseConnection, DatabaseConnection>();
export function isCatalogUserWrite(connection: DatabaseConnection): boolean {
  return connection.sqlite.inTransaction && contexts.has(connection);
}
export function catalogForUserWrite(connection: DatabaseConnection): DatabaseConnection {
  return contexts.get(connection) ?? connection;
}
export function runCatalogUserWrite<T>(user: DatabaseConnection, catalog: DatabaseConnection, work: () => T): T {
  if (!user.sqlite.inTransaction || !catalog.sqlite.readonly || contexts.has(user)) {
    throw new Error("A prepared catalog write requires a controlled user transaction and readonly catalog");
  }
  contexts.set(user, catalog);
  try { return work(); } finally { contexts.delete(user); }
}
