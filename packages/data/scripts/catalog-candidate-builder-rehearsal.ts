import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { buildSyntheticCandidate, validateSealedSyntheticCandidate, type CandidateBuildOptions } from "./catalog-candidate-builder.js";

assert.equal(process.argv.length, 2, "No path arguments: this rehearsal generates authored offline fixtures only");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-candidate-rehearsal-"));
try {
  const bytes = gzipSync(await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)));
  const archive = join(root, "archive.gz");
  await writeFile(archive, bytes, { flag: "wx" });
  const options: CandidateBuildOptions = { kind: "authored-offline-synthetic-archive", directory: join(root, "clean"), generationId: "candidate",
    compressedFilePath: archive, compressedSha256: createHash("sha256").update(bytes).digest("hex"), batchSize: 2,
    retrievedAt: "2026-09-30T00:00:00.000Z",
    bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Authored offline rehearsal",
      updated_at: "2026-09-30T00:00:00.000Z", compressed_size: bytes.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-candidate.gz" } };
  const clean = await buildSyntheticCandidate(options);
  const resumedOptions = { ...options, directory: join(root, "resumed") };
  const controller = new AbortController();
  await assert.rejects(buildSyntheticCandidate({ ...resumedOptions, signal: controller.signal,
    fault: point => { if (point === "after-batch-commit") controller.abort(new Error("rehearsal cancellation")); } }), /rehearsal cancellation/u);
  const resumed = await buildSyntheticCandidate(resumedOptions);
  assert.deepEqual(resumed.manifest, clean.manifest);
  assert.deepEqual(await validateSealedSyntheticCandidate(resumedOptions.directory), clean.manifest);
  assert.equal((await buildSyntheticCandidate(resumedOptions)).outcome, "reused");
  console.log(JSON.stringify({ format: clean.manifest.format, records: clean.manifest.records,
    identicalCleanResumedFile: true, reused: true, schemaVersion: clean.manifest.schemaVersion,
    sealing: clean.manifest.sealing, runtime: process.version, platform: process.platform, arch: process.arch }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-candidate-rehearsal-"));
  async function writable(path: string) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const file = join(path, item.name);
      if (item.isDirectory()) await writable(file); else await chmod(file, 0o600);
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
}
