import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseInitializeFlags } from "./catalog-production-store-flags.js";

describe("catalog store initialize flags", () => {
  it("parses every flag after the destination, including resume and empty", () => {
    expect(parseInitializeFlags(["--resume", "--commander-facts", "--empty"])).toEqual({
      resume: true,
      commanderFacts: true,
      empty: true,
    });
    expect(parseInitializeFlags(["--commander-facts"])).toEqual({
      resume: false,
      commanderFacts: true,
      empty: false,
    });
  });

  it("refuses an empty store without commander facts, duplicate flags or unknown flags", () => {
    expect(() => parseInitializeFlags(["--empty"])).toThrow(/requires --commander-facts/u);
    expect(() => parseInitializeFlags(["--resume", "--resume"])).toThrow(/Duplicate/u);
    expect(() => parseInitializeFlags(["--unknown"])).toThrow(/Unknown initialize flag/u);
  });

  it("accepts all three flags through the CLI before validating the conversion", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-store-cli-"));
    try {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("./catalog-production-store-cli.ts", import.meta.url)),
          "initialize",
          join(root, "missing-conversion"),
          join(root, "store"),
          "--resume",
          "--commander-facts",
          "--empty",
        ],
        { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/Expected: initialize/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
