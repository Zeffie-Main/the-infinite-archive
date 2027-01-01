import { readFile } from "node:fs/promises";
import { commanderRulesProfileArtifactSchema, type CommanderRulesProfileArtifact } from "@mtg-tool/data";

/** The reviewed offline candidate is optional; a missing package never invents a rules profile. */
export async function loadBundledCommanderRulesProfileArtifact(
  fileName: "commander-2026-09-25-v2.json" | "modern-2026-09-25-v1.json" = "commander-2026-09-25-v2.json",
): Promise<CommanderRulesProfileArtifact | undefined> {
  try {
    const path = new URL(`../../../data/rules-profiles/${fileName}`, import.meta.url);
    return commanderRulesProfileArtifactSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}
