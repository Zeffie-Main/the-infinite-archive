import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSelection, readSelectionIfPresent, sidecarArguments } from "./selection.js";

const sha = "a".repeat(64);
const checkpoint = { path: resolve("store", "initialization.json"), sha256: sha };
const base = {
  format: "mtg-tool-application-selection-v1",
  checkpoint,
  backupDirectory: resolve("backups"),
  mediaDirectory: resolve("media"),
};

describe("parseSelection", () => {
  it("accepts the reviewed selection shape", () => {
    expect(parseSelection(base)).toEqual({
      checkpoint,
      backupDirectory: base.backupDirectory,
      mediaDirectory: base.mediaDirectory,
    });
  });

  it("refuses a foreign format, relative paths and a bad hash", () => {
    expect(() => parseSelection({ ...base, format: "other" })).toThrow(/Unsupported application selection/);
    expect(() => parseSelection({ ...base, checkpoint: { ...checkpoint, path: "relative.json" } })).toThrow(
      /path must be absolute/,
    );
    expect(() => parseSelection({ ...base, checkpoint: { ...checkpoint, sha256: "nope" } })).toThrow(
      /sha256 is invalid/,
    );
  });
});

describe("readSelectionIfPresent", () => {
  it("treats an absent selection as first run and keeps a broken one an error", async () => {
    const root = await mkdtemp(join(tmpdir(), "ia-desktop-selection-"));
    try {
      expect(await readSelectionIfPresent(join(root, "missing.json"))).toBeUndefined();
      const broken = join(root, "selection.json");
      await writeFile(broken, "{");
      await expect(readSelectionIfPresent(broken)).rejects.toThrow(/not valid JSON/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("sidecarArguments", () => {
  it("uses the server's positional order and passes - - before rules", () => {
    const rulesConfiguration = { path: resolve("rules.json"), sha256: sha };
    expect(sidecarArguments({ ...parseSelection(base), rulesConfiguration }, 4123)).toEqual([
      checkpoint.path,
      sha,
      base.backupDirectory,
      base.mediaDirectory,
      "4123",
      "-",
      "-",
      rulesConfiguration.path,
      sha,
    ]);
  });

  it("carries the refresh configuration before the rules configuration", () => {
    const refreshConfiguration = { path: resolve("refresh.json"), sha256: sha };
    expect(sidecarArguments({ ...parseSelection(base), refreshConfiguration }, 4124)).toEqual([
      checkpoint.path,
      sha,
      base.backupDirectory,
      base.mediaDirectory,
      "4124",
      refreshConfiguration.path,
      sha,
    ]);
  });
});
