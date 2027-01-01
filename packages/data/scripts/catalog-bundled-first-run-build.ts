// Builds the installer's prebuilt card database (#901): downloads the current Scryfall
// All Cards archive through the app's own client, ingests it exactly as first run
// would, projects it with prepareFirstRunConversion and packs the result. The temp
// root lives under .local and is removed afterwards.
// Usage: tsx catalog-bundled-first-run-build.ts [output-folder]   (default .local/bundled-catalog)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The projection opens its backup by file URI, which the SQLite driver reads from this
// variable once at load, so the data modules load after it is set.
process.env.SQLITE_USE_URI = "1";
const { createVerifiedBackup } = await import("../src/backup.js");
const { refreshScryfallCatalog } = await import("../src/catalog-refresh.js");
const { openDatabase } = await import("../src/database.js");
const { migrateDatabase } = await import("../src/migrations.js");
const { packBundledCatalog } = await import("./catalog-bundled-first-run.js");
const { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } = await import("./catalog-conversion-safety.js");
const { prepareFirstRunConversion } = await import("./catalog-production-conversion.js");

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const output = resolve(process.argv[2] ?? join(repoRoot, ".local", "bundled-catalog"));
const exists = await lstat(output).then(
  () => true,
  (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  },
);
assert(!exists, `${output} already exists; retire it to the Project Trash before rebuilding`);

const work = join(repoRoot, ".local", `bundled-catalog-build-${randomUUID()}`);
const partial = `${output}.partial`;
const started = Date.now();
const log = (stage: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${stage}`);
try {
  await mkdir(work, { recursive: true });
  // The same store state first run starts from: a migrated, empty legacy catalog.
  const main = openDatabase(join(work, "catalog.sqlite"));
  let report: Awaited<ReturnType<typeof refreshScryfallCatalog>>;
  let backup: Awaited<ReturnType<typeof createVerifiedBackup>>;
  try {
    migrateDatabase(main);
    report = await refreshScryfallCatalog({ main, workingDirectory: join(work, "ingestion") });
    log(`ingested Scryfall data from ${report.bulkItem.updated_at}`);
    backup = await createVerifiedBackup(main, join(work, "source-backup.sqlite"));
    log("verified backup");
  } finally {
    main.close();
  }
  const conversionDirectory = join(work, "conversion");
  const conversion = await prepareFirstRunConversion(backup, conversionDirectory);
  log("projection");
  const manifest = await packBundledCatalog({
    conversionDirectory,
    conversion,
    bulkItem: report.bulkItem,
    archiveSha256: report.activation.contentSha256,
    output: partial,
  });
  await rename(partial, output);
  const { catalog } = manifest.files;
  log(`packed ${output}: catalog ${catalog.compressedSize} bytes from ${catalog.size}`);
  const { buildBundledDeckKitBundle } = await import("./deck-kit-bundle-build.js");
  await buildBundledDeckKitBundle({ catalogFolder: output });
} finally {
  // The projection seals its files with Windows ACLs; release them so the work root can go.
  const conversionRoot = join(work, "conversion");
  for (const name of ["legacy-catalog.sqlite", "user.sqlite"]) {
    await lstat(join(conversionRoot, name)).then(() => unsealOwnedWindowsFile(join(conversionRoot, name)), () => {});
  }
  await lstat(conversionRoot).then(() => unsealOwnedWindowsDirectory(conversionRoot), () => {});
  await rm(work, { recursive: true, force: true });
  await rm(partial, { recursive: true, force: true });
}
