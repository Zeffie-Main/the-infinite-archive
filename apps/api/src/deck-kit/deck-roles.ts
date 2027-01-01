import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { DeckEntryCatalogFactsResponse } from "@mtg-tool/shared";
import { loadOracleTags, type OracleTagData } from "../../../../packages/deck-kit/lib/data.mjs";
import { classifyCardRoles } from "../../../../packages/deck-kit/lib/role-classify.mjs";

type DeckRole = NonNullable<DeckEntryCatalogFactsResponse["facts"][number]["role"]>;

const roles: readonly [DeckRole, tag: string, fallback?: string][] = [
  ["wipe", "sweeper", "wipes"],
  ["counter", "counterspell", "counters"],
  ["removal", "removal", "removal"],
  ["ramp", "ramp", "ramp"],
  ["tutor", "tutor"],
  ["draw", "draw", "draw"],
  ["protection", "protection"],
  ["recursion", "recursion"],
  ["graveyard-hate", "hate-graveyard"],
];

export function deckRole(
  oracleId: string,
  typeLine: string,
  oracleText: string,
  tags: OracleTagData | null,
): DeckRole | undefined {
  if (/\bLand\b/i.test(typeLine)) return undefined;
  let classified: string[] | undefined;
  for (const [role, tag, fallback] of roles) {
    const ids = tags?.tags.get(tag);
    if (ids?.size) {
      if (ids.has(oracleId)) return role;
    } else if (fallback) {
      classified ??= classifyCardRoles({ type_line: typeLine, oracle_text: oracleText }).roles;
      if (classified.includes(fallback)) return role;
    }
  }
  return undefined;
}

const tagReads = new Map<string, { key: string; data: Promise<OracleTagData | null> }>();

export async function readDeckRoleTags(dataDir: string | undefined) {
  if (!dataDir) return { key: "", tags: null };
  const file = await stat(join(dataDir, "oracle-tags.json")).catch(() => null);
  if (!file?.isFile()) {
    tagReads.delete(dataDir);
    return { key: "", tags: null };
  }
  const key = `${file.mtimeMs}:${file.size}`;
  let read = tagReads.get(dataDir);
  if (read?.key !== key) {
    read = { key, data: loadOracleTags(dataDir).catch(() => null) };
    tagReads.set(dataDir, read);
  }
  return { key, tags: await read.data };
}
