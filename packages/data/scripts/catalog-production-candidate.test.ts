import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProductionCandidate, type ProductionCandidateOptions } from "./catalog-production-candidate.js";

const supported = process.platform === "win32" && process.arch === "x64";
const parent = fileURLToPath(new URL("../../../.local/production-candidate-tests/", import.meta.url));
let root = "", options: ProductionCandidateOptions;

describe.skipIf(!supported)("production catalog candidates", () => {
  beforeAll(async () => {
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(join(parent, "fixture-"));
    const bytes = gzipSync(await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)));
    const archive = join(root, "archive.gz");
    await writeFile(archive, bytes, { flag: "wx" });
    options = {
      kind: "authored-offline-archive",
      directory: "",
      generationId: "production-test",
      compressedFilePath: archive,
      compressedSha256: createHash("sha256").update(bytes).digest("hex"),
      batchSize: 2,
      retrievedAt: "2026-10-01T00:00:00.000Z",
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000001",
        type: "all_cards",
        name: "Authored offline production format",
        updated_at: "2026-10-01T00:00:00.000Z",
        compressed_size: bytes.length,
        jsonl_download_uri: "https://data.scryfall.io/never-requested-production.gz",
      },
    };
  });

  afterAll(async () => {
    if (!root) return;
    const entries = await readdir(root, { withFileTypes: true });
    const unseal = async (path: string) => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await unseal(child);
        else await chmod(child, 0o600);
      }
    };
    for (const entry of entries) if (entry.isDirectory()) await unseal(join(root, entry.name));
    if (!/^fixture-[^\\/]+$/u.test(relative(parent, root))) throw Error("Cleanup must remain in its authored fixture root");
    await rm(root, { recursive: true, force: true });
  });

  const published = async (directory: string) => {
    const entries = (await readdir(directory)).sort();
    expect(entries.filter((name) => name !== "catalog.sqlite.verified.json")).toEqual([
      "catalog.sqlite",
      "lock.sqlite",
      "production-candidate.json",
    ]);
  };

  it("verifies catalog-only bytes, all interrupted boundaries, exact resume pins and guarded reuse", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./catalog-production-candidate-rehearsal.ts", import.meta.url))],
      { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 90_000 },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as { cases: string[]; format: string; privateInputUsed: boolean };
    expect(report.cases).toHaveLength(38);
    expect(report.format).toBe("mtg-tool-catalog-candidate-v1");
    expect(report.privateInputUsed).toBe(false);
  }, 95_000);

  it("leaves only published files after a successful build", async () => {
    const directory = join(root, "published");
    const built = await buildProductionCandidate({ ...options, directory });
    expect(built.outcome).toBe("sealed");
    await published(directory);
  });

  it("keeps builder.sqlite after an after-validation stop and removes it on resume", async () => {
    const directory = join(root, "after-validation");
    await expect(
      buildProductionCandidate({
        ...options,
        directory,
        fault: (point) => {
          if (point === "after-validation") throw Error("stop after validation");
        },
      }),
    ).rejects.toThrow("stop after validation");
    expect(await readdir(directory)).toContain("builder.sqlite");
    const resumed = await buildProductionCandidate({ ...options, directory });
    expect(resumed.outcome).toBe("sealed");
    await published(directory);
  });

  it("keeps build files after an after-publication stop and removes them on reuse", async () => {
    const directory = join(root, "after-publication");
    await expect(
      buildProductionCandidate({
        ...options,
        directory,
        fault: (point) => {
          if (point === "after-publication") throw Error("stop after publication");
        },
      }),
    ).rejects.toThrow("stop after publication");
    const kept = await readdir(directory);
    expect(kept).toEqual(expect.arrayContaining(["builder.sqlite", "replay.sqlite", "production-candidate.json"]));
    const reused = await buildProductionCandidate({ ...options, directory });
    expect(reused.outcome).toBe("reused");
    await published(directory);
  });
});
