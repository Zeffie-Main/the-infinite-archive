import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseConnection } from "./database.js";
import {
  resolveCatalogReference,
  type CatalogResolution,
} from "./catalog-search.js";

export interface CatalogNameAuditEntry {
  name: string;
  resolution: CatalogResolution;
}

export interface CatalogNameAuditReport {
  totalNames: number;
  resolved: number;
  ambiguous: number;
  unresolved: number;
  conflicts: number;
  entries: CatalogNameAuditEntry[];
}

interface EvaluationDeckIndex {
  decks: Array<{ file: string }>;
}

interface EvaluationDeck {
  commanders: Array<{ name: string }>;
  mainboard: Array<{ name: string }>;
}

export function auditCatalogNames(
  connection: DatabaseConnection,
  names: Iterable<string>,
): CatalogNameAuditReport {
  const uniqueNames = [...new Set(names)].sort((left, right) => left.localeCompare(right));
  const entries = uniqueNames.map(name => ({
    name,
    resolution: resolveCatalogReference(connection, { name }),
  }));
  return {
    totalNames: entries.length,
    resolved: entries.filter(entry => entry.resolution.state === "resolved").length,
    ambiguous: entries.filter(entry => entry.resolution.state === "ambiguous").length,
    unresolved: entries.filter(entry => entry.resolution.state === "unresolved").length,
    conflicts: entries.filter(entry => entry.resolution.state === "conflict").length,
    entries,
  };
}

export async function auditEvaluationDecks(
  connection: DatabaseConnection,
  indexPath: string,
): Promise<CatalogNameAuditReport> {
  const index = JSON.parse(await readFile(indexPath, "utf8")) as EvaluationDeckIndex;
  if (!Array.isArray(index.decks)) throw new Error("Evaluation deck index is invalid.");
  const names: string[] = [];
  for (const item of index.decks) {
    if (!item || typeof item.file !== "string") {
      throw new Error("Evaluation deck index contains an invalid file entry.");
    }
    const deck = JSON.parse(
      await readFile(join(dirname(indexPath), item.file), "utf8"),
    ) as EvaluationDeck;
    if (!Array.isArray(deck.commanders) || !Array.isArray(deck.mainboard)) {
      throw new Error(`Evaluation deck ${item.file} has invalid card lists.`);
    }
    for (const entry of [...deck.commanders, ...deck.mainboard]) {
      if (!entry || typeof entry.name !== "string" || !entry.name.trim()) {
        throw new Error(`Evaluation deck ${item.file} contains an invalid card name.`);
      }
      names.push(entry.name);
    }
  }
  return auditCatalogNames(connection, names);
}
