import { describe, expect, it } from "vitest";
import { loadBundledCommanderRulesProfileArtifact } from "./bundled-commander-profile.js";

describe("bundled Commander profile", () => {
  it("loads the packaged dated candidate without installing it", async () => {
    const artifact = await loadBundledCommanderRulesProfileArtifact();
    expect(artifact?.profileId).toBe("commander-2026-09-25-v2");
    expect(artifact?.effectiveDate).toBe("2026-09-25");
    expect(artifact?.sources).toHaveLength(4);
    expect(artifact?.bannedEnglishNames).toHaveLength(83);
  });

  it("loads the packaged Modern construction rules", async () => {
    const artifact = await loadBundledCommanderRulesProfileArtifact("modern-2026-09-25-v1.json");
    expect(artifact).toMatchObject({
      format: "modern-paper",
      deckSize: { state: "known", value: { min: 60, max: null } },
      sideboard: { state: "known", value: { kind: "allowed", maximum: 15 } },
      copyLimit: { state: "known", value: 4 },
      bannedEnglishNames: [],
    });
    expect(artifact?.commander).toBeUndefined();
  });
});
