import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { hasOpenDeckFormats, hasRulesProfileFormats } from "./catalog-reference-control.js";
import {
  type CommanderRulesProfileArtifact,
  commanderRulesProfileArtifactSchema,
} from "./commander-rules-profile-store.js";

function narrowFormatChecks(db: Database.Database, tables: string[], rule: string): void {
  db.unsafeMode(true);
  db.pragma("writable_schema=ON");
  for (const table of tables) {
    const format = `"${table}"."format"`;
    const changed = db
      .prepare("UPDATE sqlite_schema SET sql=replace(sql,?,?) WHERE type='table' AND name=?")
      .run(
        `CHECK(length(${format}) between 1 and 100 and ${format} not glob '*[^a-z0-9-]*')`,
        `CHECK(${format} ${rule})`,
        table,
      );
    assert.equal(changed.changes, 1);
  }
  db.pragma("writable_schema=RESET");
  db.unsafeMode(false);
}

/** Gives a split user store its two Commander-only profile checks back, as every store had before schema 27. */
export function narrowRulesProfileFormats(db: Database.Database): void {
  assert(hasRulesProfileFormats(db), "The store already has the Commander-only profile checks");
  narrowFormatChecks(
    db,
    ["commander_rules_profiles", "commander_rules_profile_heads"],
    "IN ('commander','commander-paper-multiplayer')",
  );
  assert(!hasRulesProfileFormats(db), "The Commander-only profile checks were not restored");
}

/** Gives a split user store its two-value deck format check back, as every store had before schema 29. */
export function narrowDeckFormats(db: Database.Database): void {
  assert(hasOpenDeckFormats(db), "The store already has the two-value deck format check");
  narrowFormatChecks(db, ["deck_versions"], "IN ('commander-paper-multiplayer','no-format')");
  assert(!hasOpenDeckFormats(db), "The two-value deck format check was not restored");
}

/** An authored second format. Its values only exercise storage; they are not reviewed Standard rules. */
export function standardPaperArtifact(
  bannedEnglishNames: string[],
  changes: Partial<CommanderRulesProfileArtifact> = {},
): CommanderRulesProfileArtifact {
  return commanderRulesProfileArtifactSchema.parse({
    schemaVersion: 2,
    profileId: "standard-paper-fixture-v1",
    format: "standard-paper",
    effectiveDate: "2026-09-25",
    updatePolicy: "new-profile-on-source-change",
    sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map(
      (kind, index) => ({
        kind,
        url: `https://rules.example.test/standard/${kind}`,
        retrievedAt: "2026-09-25T12:00:00.000Z",
        declaredEffectiveDate: "2026-09-25",
        contentSha256: String(index + 5).repeat(64),
      }),
    ),
    bannedEnglishNames,
    conditionalRestrictions: [],
    deckSize: { state: "known", value: { min: 60, max: null } },
    copyLimit: { state: "known", value: 4 },
    sideboard: { state: "unknown", reason: "not-in-source" },
    commander: { state: "unknown", reason: "not-applicable" },
    ...changes,
  });
}
