import { cardFaceSchema, type DeckEntry, type DeckBuildabilityInput } from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";

/** Sourced basic-land knowledge; absent/incomplete facts stay unknown. */
export function readBuildabilityBasicFacts(
  connection: DatabaseConnection,
  entries: DeckEntry[],
  includeBasicLands: boolean,
): DeckBuildabilityInput["basicLandFacts"] {
  if (includeBasicLands) return [];
  const result: DeckBuildabilityInput["basicLandFacts"] = [];
  const oracles = new Set(
    entries.flatMap((entry) => (entry.identity.state === "known" ? [entry.identity.oracleId] : [])),
  );
  const statement = connection.sqlite.prepare(`SELECT face.facts_json FROM card_faces face
    JOIN oracle_cards oracle ON oracle.oracle_id=face.oracle_id
    JOIN source_snapshots source ON source.id=oracle.source_snapshot_id AND source.status='active'
    WHERE face.oracle_id=? ORDER BY face.face_index`);
  for (const oracleId of oracles) {
    const rows = statement.all(oracleId) as { facts_json: string }[];
    const types = rows.map((row) => {
      try {
        const face = cardFaceSchema.safeParse(JSON.parse(row.facts_json));
        return face.success && face.data.typeLine.state === "known" ? face.data.typeLine.value : null;
      } catch {
        return null;
      }
    });
    const basic = types.some((type) => {
      const words = type?.split("—")[0]?.trim().split(/\s+/u) ?? [];
      return words.includes("Basic") && words.includes("Land");
    });
    if (basic || (types.length > 0 && types.every((type) => type !== null))) result.push({ oracleId, basic });
  }
  return result;
}
