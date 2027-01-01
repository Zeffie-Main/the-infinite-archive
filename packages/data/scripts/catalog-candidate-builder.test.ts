import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { auditSchema15 } from "./catalog-migration-audit.js";
import { buildSyntheticCandidate, candidateManifestFile, validateSealedSyntheticCandidate, type CandidateBuildOptions } from "./catalog-candidate-builder.js";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";
import { createSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { prepareSyntheticDependencies } from "./catalog-dependency-mapping.js";

let root: string;
let archive: string;
let bytes: Buffer;
let records: Record<string, unknown>[];
let serial = 0;
const run = promisify(execFile);
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-slice5-candidate-test-"));
  records = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).trim().split(/\r?\n/u).map(line => JSON.parse(line));
  bytes = gzipSync(`${records.map(row => JSON.stringify(row)).join("\n")}\n`);
  archive = join(root, "archive.gz");
  await writeFile(archive, bytes, { flag: "wx" });
});
afterAll(async () => {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-candidate-test-"));
  // Restore our readonly file attributes before Windows recursive cleanup.
  async function writable(path: string) {
    const { readdir } = await import("node:fs/promises");
    for (const item of await readdir(path, { withFileTypes: true })) {
      const file = join(path, item.name);
      if (item.isDirectory()) await writable(file); else await chmod(file, 0o600);
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
});
function options(): CandidateBuildOptions {
  return { kind: "authored-offline-synthetic-archive", directory: join(root, `build-${++serial}`), generationId: "candidate",
    compressedFilePath: archive, compressedSha256: createHash("sha256").update(bytes).digest("hex"),
    retrievedAt: "2026-09-30T00:00:00.000Z", batchSize: 2,
    bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Authored offline candidate",
      updated_at: "2026-09-30T00:00:00.000Z", compressed_size: bytes.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-candidate.gz" } };
}
async function alternate(input: CandidateBuildOptions, text: string) {
  const packed = gzipSync(text);
  const file = join(root, `archive-${++serial}.gz`);
  await writeFile(file, packed, { flag: "wx" });
  return { ...input, compressedFilePath: file, compressedSha256: createHash("sha256").update(packed).digest("hex"), bulkItem: { ...input.bulkItem, compressed_size: packed.length } };
}
function logical(path: string) {
  const connection = openDatabase(path, { readonly: true, fileMustExist: true });
  try { return auditSchema15(connection); } finally { connection.close(); }
}
function cursor(path: string) {
  const db = new Database(join(path, "builder.sqlite"), { readonly: true });
  try { return db.prepare("SELECT records,phase FROM candidate_build_journal").get() as { records: number; phase: string }; }
  finally { db.close(); }
}

it("seals complete catalog closure, preserves unknowns and reuses exactly matching input", async () => {
  const input = options();
  const built = await buildSyntheticCandidate(input);
  expect(built.outcome).toBe("sealed");
  expect(built.manifest.records).toBe(records.length);
  const evidence = logical(built.generation.path);
  expect(evidence.tables.find(table => table.table === "printing_images")!.rows).toBeGreaterThan(0);
  expect(evidence.tables.find(table => table.table === "price_observations")!.rows).toBeGreaterThan(0);
  const reused = await buildSyntheticCandidate(input);
  expect(reused.outcome).toBe("reused");
  expect(reused.manifest).toEqual(built.manifest);
  expect(await validateSealedSyntheticCandidate(input.directory)).toEqual(built.manifest);
});

it.each(["before-batch-commit", "after-batch-commit", "after-validation", "after-seal", "before-publication", "after-publication"] as const)("resumes %s with identical clean logical and file output", async point => {
  const clean = await buildSyntheticCandidate(options());
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, fault: at => { if (at === point) throw new Error("interruption"); } })).rejects.toThrow("interruption");
  expect(cursor(input.directory).records).toBe(point === "before-batch-commit" ? 0 : point === "after-batch-commit" ? 2 : records.length);
  const resumed = await buildSyntheticCandidate(input);
  expect(resumed.outcome).toBe(point === "after-publication" ? "reused" : "sealed");
  expect(logical(resumed.generation.path)).toEqual(logical(clean.generation.path));
  expect(resumed.manifest.sha256).toBe(clean.manifest.sha256);
  expect(resumed.manifest.snapshotId).toBe(clean.manifest.snapshotId);
});

it.each(["before-batch-commit", "after-batch-commit", "after-seal", "before-publication"] as const)("cancels at %s without publishing, then resumes", async point => {
  const input = options();
  const controller = new AbortController();
  await expect(buildSyntheticCandidate({ ...input, signal: controller.signal, fault: at => { if (at === point) controller.abort(new Error("cancelled")); } })).rejects.toThrow("cancelled");
  await expect(readFile(join(input.directory, candidateManifestFile))).rejects.toMatchObject({ code: "ENOENT" });
  const built = await buildSyntheticCandidate(input);
  expect(built.manifest.records).toBe(records.length);
});

it("pre-aborted and invalid limits create no candidate", async () => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, signal: AbortSignal.abort(new Error("cancelled")) })).rejects.toThrow("cancelled");
  for (const batchSize of [0, -1, 1.5, 10001, Number.NaN]) await expect(buildSyntheticCandidate({ ...input, batchSize })).rejects.toThrow();
  await expect(readFile(join(input.directory, "builder.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["retrievedAt", "batchSize", "minimumRecords", "maximumLineBytes", "maximumUncompressedBytes", "generationId", "bulkItem"] as const)("refuses changed %s on resume", async field => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, fault: () => { throw new Error("stop"); } })).rejects.toThrow("stop");
  const change = field === "retrievedAt" ? { retrievedAt: "2026-09-29T00:00:00.000Z" }
    : field === "generationId" ? { generationId: "other" }
    : field === "bulkItem" ? { bulkItem: { ...input.bulkItem, name: "different discovery" } }
    : { [field]: field === "batchSize" ? 3 : 2 };
  await expect(buildSyntheticCandidate({ ...input, ...change })).rejects.toThrow("mismatch");
  expect(cursor(input.directory).records).toBe(0);
});

it("refuses changed archive and implementation fingerprint", async () => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, fault: at => { if (at === "after-batch-commit") throw new Error("stop"); } })).rejects.toThrow("stop");
  const changed = await alternate(input, `${JSON.stringify(records[0])}\n`);
  await expect(buildSyntheticCandidate(changed)).rejects.toThrow("mismatch");
  const db = new Database(join(input.directory, "builder.sqlite"));
  try { db.prepare("UPDATE candidate_build_journal SET fingerprint=?").run("0".repeat(64)); } finally { db.close(); }
  await expect(buildSyntheticCandidate(input)).rejects.toThrow("Resume input/version mismatch");
});

it("refuses wrong archive hash or size before creating output", async () => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, compressedSha256: "0".repeat(64) })).rejects.toThrow("hash");
  await expect(buildSyntheticCandidate({ ...input, bulkItem: { ...input.bulkItem, compressed_size: 1 } })).rejects.toThrow("size");
});

it.each(["empty", "invalid-json", "invalid-card", "duplicate", "threshold", "line-limit", "byte-limit"])("does not publish %s input", async kind => {
  let input = options();
  if (kind === "empty") input = await alternate(input, "\n\n");
  if (kind === "invalid-json") input = await alternate(input, "{bad\n");
  if (kind === "invalid-card") input = await alternate(input, "{}\n");
  if (kind === "duplicate") input = await alternate(input, `${JSON.stringify(records[0])}\n${JSON.stringify(records[0])}\n`);
  if (kind === "threshold") input.minimumRecords = records.length + 1;
  if (kind === "line-limit") input.maximumLineBytes = 1;
  if (kind === "byte-limit") input.maximumUncompressedBytes = 1;
  await expect(buildSyntheticCandidate(input)).rejects.toThrow();
  await expect(readFile(join(input.directory, candidateManifestFile))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses unknown schema and cursor corruption", async () => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, fault: at => { if (at === "after-batch-commit") throw new Error("stop"); } })).rejects.toThrow("stop");
  const db = new Database(join(input.directory, "builder.sqlite"));
  try { db.exec("UPDATE app_metadata SET value='16' WHERE key='schema_version'"); } finally { db.close(); }
  await expect(buildSyntheticCandidate(input)).rejects.toThrow("schema");
  const repair = new Database(join(input.directory, "builder.sqlite"));
  try { repair.exec("UPDATE app_metadata SET value='15' WHERE key='schema_version'; UPDATE candidate_build_journal SET records=1"); } finally { repair.close(); }
  await expect(buildSyntheticCandidate(input)).rejects.toThrow("cursor/row mismatch");
});

it("another builder holding the process lock is refused, then construction resumes", async () => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, fault: at => { if (at === "after-batch-commit") throw new Error("stop"); } })).rejects.toThrow("stop");
  const owner = new Database(join(input.directory, "lock.sqlite"));
  try {
    owner.exec("BEGIN EXCLUSIVE");
    await expect(buildSyntheticCandidate(input)).rejects.toThrow(/locked/u);
  } finally { owner.close(); }
  expect((await buildSyntheticCandidate(input)).outcome).toBe("sealed");
});

it("actual candidate write lock and simulated disk-full preserve prior sealed generation", async () => {
  const prior = await buildSyntheticCandidate(options());
  const before = await sha256File(prior.generation.path);
  const input = options();
  let locker: Database.Database | undefined;
  try {
    await expect(buildSyntheticCandidate({ ...input, fault: at => {
      if (at === "after-batch-commit" && !locker) {
        locker = new Database(join(input.directory, "builder.sqlite"));
        locker.exec("BEGIN IMMEDIATE");
      }
    } })).rejects.toThrow(/locked/u);
  } finally { locker?.close(); }
  expect(cursor(input.directory).records).toBe(2);
  await buildSyntheticCandidate(input);
  const full = options();
  await expect(buildSyntheticCandidate({ ...full, fault: at => { if (at === "before-batch-commit") throw Object.assign(new Error("simulated SQLITE_FULL"), { code: "SQLITE_FULL" }); } })).rejects.toThrow("SQLITE_FULL");
  expect(cursor(full.directory).records).toBe(0);
  await buildSyntheticCandidate(full);
  expect(await sha256File(prior.generation.path)).toBe(before);
  await validateSealedSyntheticCandidate(prior.generation.path.replace(/[/\\]generation.sqlite$/u, ""));
});

it("sealing rejects trusted SQL writes and detects external tampering", async () => {
  const input = options();
  const built = await buildSyntheticCandidate(input);
  await chmod(built.generation.path, 0o600);
  const db = new Database(built.generation.path);
  try {
    expect(() => db.exec("UPDATE printings SET name='altered'")).toThrow("sealed candidate");
    expect(() => db.exec("DELETE FROM source_snapshots")).toThrow("sealed candidate");
    db.exec("DROP TRIGGER candidate_sealed_printings_update; UPDATE printings SET name='altered'");
  } finally { db.close(); }
  await chmod(built.generation.path, 0o444);
  await expect(validateSealedSyntheticCandidate(input.directory)).rejects.toThrow("hash mismatch");
  await expect(buildSyntheticCandidate(input)).rejects.toThrow("hash mismatch");
});

it("refuses a removed readonly attribute and altered source provenance", async () => {
  const input = options();
  const built = await buildSyntheticCandidate(input);
  await chmod(built.generation.path, 0o600);
  await expect(validateSealedSyntheticCandidate(input.directory)).rejects.toThrow("not readonly");
  const partial = options();
  await expect(buildSyntheticCandidate({ ...partial, fault: at => { if (at === "after-batch-commit") throw new Error("stop"); } })).rejects.toThrow("stop");
  const db = new Database(join(partial.directory, "builder.sqlite"));
  try { db.exec("UPDATE source_snapshots SET retrieved_at='2026-09-29T00:00:00.000Z'"); } finally { db.close(); }
  await expect(buildSyntheticCandidate(partial)).rejects.toThrow("source rows mismatch");
});

it("sealed schema-15 candidate remains consumable by dependency mapping", async () => {
  const folder = join(root, `mapping-${++serial}`);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(folder);
  const source = await createMigrationFixture(folder);
  await convertSyntheticSchema15Fixture({ kind: "newly-generated-synthetic-schema-15-fixture", path: source }, join(folder, "split"));
  await createSyntheticSplitBundle(join(folder, "split"), join(folder, "bundle"));
  const built = await buildSyntheticCandidate(options());
  const prepared = await prepareSyntheticDependencies({ bundleDirectory: join(folder, "bundle"), candidate: built.generation, retained: [], historicalFallbackOrder: ["legacy-baseline"] });
  expect(prepared).toBeDefined();
  const previous = await createDependencyGenerationFixture(folder, "previous");
  expect(previous.kind).toBe(built.generation.kind);
});

it.each(["before-batch-commit", "after-batch-commit", "after-validation", "after-seal", "before-publication", "after-publication"] as const)("recovers actual child-process exit at %s", async point => {
  const input = options();
  const moduleUrl = new URL("./catalog-candidate-builder.ts", import.meta.url).href;
  const code = `import { buildSyntheticCandidate } from ${JSON.stringify(moduleUrl)};\nawait buildSyntheticCandidate({ ...${JSON.stringify(input)}, fault: at => { if(at===${JSON.stringify(point)}) process.exit(73); } });\n`;
  await expect(run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: resolve("../..") })).rejects.toMatchObject({ code: 73 });
  const resumed = await buildSyntheticCandidate(input);
  expect(resumed.manifest.records).toBe(records.length);
});

it("simulated publication disk failure remains unpublished and late cancellation reports sealed", async () => {
  const input = options();
  await expect(buildSyntheticCandidate({ ...input, fault: at => { if (at === "before-publication") throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" }); } })).rejects.toThrow("ENOSPC");
  await expect(readFile(join(input.directory, candidateManifestFile))).rejects.toMatchObject({ code: "ENOENT" });
  const controller = new AbortController();
  const result = await buildSyntheticCandidate({ ...input, signal: controller.signal, fault: at => { if (at === "after-publication") controller.abort(); } });
  expect(result.outcome).toBe("sealed");
  await expect(buildSyntheticCandidate({ ...input, retrievedAt: "2026-09-29T00:00:00.000Z" })).rejects.toThrow("Published candidate input/version mismatch");
});

it("unknown scratch files and partially initialized schema are refused without removal", async () => {
  const input = options();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(input.directory);
  const unrelated = join(input.directory, "unrelated.txt");
  await writeFile(unrelated, "preserve", { flag: "wx" });
  await expect(buildSyntheticCandidate(input)).rejects.toThrow("Unrecognized");
  expect(await readFile(unrelated, "utf8")).toBe("preserve");
  const partial = options();
  await mkdir(partial.directory);
  const db = new Database(join(partial.directory, "builder.sqlite"));
  try { db.exec("CREATE TABLE unrelated(value TEXT)"); } finally { db.close(); }
  await expect(buildSyntheticCandidate(partial)).rejects.toThrow("Unknown or incomplete build journal");
});
