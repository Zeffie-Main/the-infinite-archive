import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createVerifiedBackup, restoreVerifiedBackup, sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { auditSchema15, assertSameLogicalDatabase } from "./catalog-migration-audit.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";

assert.equal(process.argv.length, 2, "Synthetic-only rehearsal accepts no database paths or other arguments");
const directory = await mkdtemp(join(tmpdir(), "mtg-slice5-copy-rehearsal-"));
try {
  const sourcePath = await createMigrationFixture(directory);
  const sourceHash = await sha256File(sourcePath);
  const source = openDatabase(sourcePath, { readonly: true, fileMustExist: true });
  try {
    const before = auditSchema15(source);
    const backupPath = join(directory, "backup.sqlite");
    await createVerifiedBackup(source, backupPath, () => new Date("2026-09-28T00:00:00.000Z"));
    const restorePath = join(directory, "restored.sqlite");
    await restoreVerifiedBackup(backupPath, restorePath);
    const restored = openDatabase(restorePath, { readonly: true, fileMustExist: true });
    try { assertSameLogicalDatabase(before, auditSchema15(restored)); } finally { restored.close(); }
    assert.equal(await sha256File(sourcePath), sourceHash, "Synthetic source bytes changed");
    console.log(JSON.stringify({ experiment: "slice5-schema15-copy-rehearsal-v1", runtime: process.version,
      fixtureSha256: await sha256File(fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url))),
      sqlite: source.sqlite.prepare("SELECT sqlite_version() version").get(),
      outcome: "source bytes unchanged; all logical rows/schema/sequences match destination-only restore",
      limits: "Current single-file backup/restore only; no split, new migration, or profile validation/install",
      audit: before }, null, 2));
  } finally { source.close(); }
} finally {
  const child = relative(resolve(tmpdir()), resolve(directory));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-copy-rehearsal-"));
  await rm(directory, { recursive: true, force: true });
}
