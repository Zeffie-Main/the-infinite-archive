// #2011: a brand-new install lost every printing's kind, so it added the newest printing even when that was a promo.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256File } from "@mtg-tool/data";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packBundledCatalog } from "../../../../packages/data/scripts/catalog-bundled-first-run.js";
import {
  createFirstRunApplicationStore,
  readProductionApplicationHandle,
} from "../../../../packages/data/scripts/catalog-production-application.js";
import { buildProductionCandidate } from "../../../../packages/data/scripts/catalog-production-candidate.js";
import {
  acquireRegisteredProductionClosure,
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  verifyProductionCompositionBackup,
} from "../../../../packages/data/scripts/catalog-production-composition-backup.js";
import { prepareFirstRunConversion } from "../../../../packages/data/scripts/catalog-production-conversion.js";
import { refreshProductionComposition } from "../../../../packages/data/scripts/catalog-production-maintenance.js";
import { planProductionRetention } from "../../../../packages/data/scripts/catalog-production-retention.js";
import { removeCommanderProfileSetupFixture } from "../../../../packages/data/scripts/commander-profile-setup-fixture.js";
import { createVerifiedBackup } from "../../../../packages/data/src/backup.js";
import { activateStagedCatalog } from "../../../../packages/data/src/catalog-activation.js";
import {
  blockProductionActivation,
  completeProductionPreviousRecovery,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  readProductionComposition,
  switchProductionActivation,
} from "../../../../packages/data/src/catalog-production-activation.js";
import { openProductionCompositionReadStore } from "../../../../packages/data/src/catalog-production-composition-read-store.js";
import { validateCatalogReferenceControl } from "../../../../packages/data/src/catalog-reference-control.js";
import { stageScryfallCatalog } from "../../../../packages/data/src/catalog-staging.js";
import { openDatabase } from "../../../../packages/data/src/database.js";
import { migrateDatabase } from "../../../../packages/data/src/migrations.js";
import { readDefaultPrintings } from "./default-printing.js";

process.env.SQLITE_USE_URI = "1";

const oracleId = "50000000-0000-4000-8000-0000000000d1";
const plainId = "50000000-0000-4000-8000-000000004001";
const promoId = "50000000-0000-4000-8000-000000004002";
const card = (id: string, released: string, fields: Record<string, unknown>) => ({
  object: "card",
  id,
  oracle_id: oracleId,
  name: "First Run Fixture",
  layout: "normal",
  color_identity: ["W"],
  image_status: "highres_scan",
  image_uris: {
    small: `https://cards.scryfall.io/small/front/5/0/${id}.jpg`,
    normal: `https://cards.scryfall.io/normal/front/5/0/${id}.jpg`,
  },
  mana_cost: "{W}",
  type_line: "Instant",
  oracle_text: "Synthetic fixture text.",
  colors: ["W"],
  set: "tst",
  set_name: "First Run Fixture Set",
  collector_number: id.slice(-1),
  lang: "en",
  released_at: released,
  finishes: ["nonfoil"],
  games: ["paper"],
  prices: {},
  promo: false,
  full_art: false,
  border_color: "black",
  frame: "2015",
  variation: false,
  set_type: "expansion",
  ...fields,
});
const plain = { version: "legacy-baseline", printing: { printingId: plainId, outcome: "plain" } };
const unknown = { version: "legacy-baseline", printing: { printingId: promoId, outcome: "unknown-flags" } };

type Handle = Awaited<ReturnType<typeof readProductionApplicationHandle>>;
let root = "";
let archive = "";
let archiveSha256 = "";
let archiveSize = 0;
const bulkItem = (day: number) => ({
  id: "40000000-0000-4000-8000-000000000001",
  type: "all_cards" as const,
  name: "Authored first-run printings",
  updated_at: `2026-12-0${day}T00:00:00.000Z`,
  compressed_size: archiveSize,
  jsonl_download_uri: "https://data.scryfall.io/never-requested-first-run.gz",
});

/** Builds a bundle the way the build script does and runs a first run from it. */
async function firstRun(name: string, withoutKinds: boolean): Promise<Handle> {
  const work = join(root, name);
  await mkdir(work);
  const staging = join(work, "staging.sqlite");
  const { snapshotId } = await stageScryfallCatalog({
    // A schema-15 source has no kinds, so this is the bundle earlier versions shipped.
    historicalSchema15Fixture: withoutKinds,
    compressedFilePath: archive,
    compressedSha256: archiveSha256,
    stagingDatabasePath: staging,
    bulkItem: bulkItem(1),
    retrievedAt: bulkItem(1).updated_at,
  });
  const main = openDatabase(withoutKinds ? staging : join(work, "catalog.sqlite"));
  let backup: Awaited<ReturnType<typeof createVerifiedBackup>>;
  try {
    if (withoutKinds) main.sqlite.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(snapshotId);
    else {
      migrateDatabase(main);
      activateStagedCatalog(main, staging);
    }
    backup = await createVerifiedBackup(main, join(work, "source-backup.sqlite"));
  } finally {
    main.close();
  }
  const conversionDirectory = join(work, "conversion");
  const conversion = await prepareFirstRunConversion(backup, conversionDirectory);
  const bundleDirectory = join(work, "bundle");
  await packBundledCatalog({
    conversionDirectory,
    conversion,
    bulkItem: bulkItem(1),
    archiveSha256,
    output: bundleDirectory,
  });
  const store = await createFirstRunApplicationStore({
    repoRoot: work,
    root: join(work, ".local", `first-run-${randomUUID()}`),
    bundleDirectory,
    retrievedAt: bulkItem(1).updated_at,
  });
  return readProductionApplicationHandle(store.checkpoint, store.checkpointSha256);
}

/** The printing the app adds for a name-only card, and the card list it came from. */
async function serving(handle: Parameters<typeof openProductionCompositionReadStore>[0]) {
  const store = await openProductionCompositionReadStore(handle);
  try {
    const lease = await store.acquire();
    try {
      return {
        version: lease.generationId,
        printing: readDefaultPrintings(lease.connection, [oracleId]).get(oracleId),
      };
    } finally {
      lease.release();
    }
  } finally {
    store.close();
  }
}

const candidate = (handle: Handle, generationId: string, day: number) => ({
  kind: "authored-offline-archive" as const,
  directory: join(dirname(handle.userPath), "components", generationId),
  generationId,
  compressedFilePath: archive,
  compressedSha256: archiveSha256,
  minimumRecords: 1,
  retrievedAt: bulkItem(day).updated_at,
  bulkItem: bulkItem(day),
});

/** A card update whose check fails after the switch, so the app goes back to the bundled list. */
async function stepBack(handle: Handle) {
  const next = await buildProductionCandidate(candidate(handle, "step-back", 2), { retainProof: true });
  const db = openDatabase(handle.userPath).sqlite;
  try {
    validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db));
    const closure = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
    try {
      const input = {
        ...planProductionRetention({
          db,
          userPath: handle.userPath,
          composition: readProductionComposition(db, readProductionActivationSnapshot(db).head.activeSetId!),
          components: closure.components,
          next: { kind: "candidate", generationId: "step-back", manifest: next.manifest, lease: next.proof! },
        }),
        currentGenerationId: "step-back",
      };
      switchProductionActivation(db, prepareProductionCompositionActivation(db, input));
    } finally {
      closure.close();
      next.proof!.release();
    }
    const after = await acquireRegisteredProductionClosure(db, handle.userPath, handle);
    try {
      const blocked = blockProductionActivation(db, readProductionActivationSnapshot(db), "injected check failure");
      completeProductionPreviousRecovery(db, blocked, after.components, "launched the previous card list");
    } finally {
      after.close();
    }
  } finally {
    db.close();
  }
}

async function backUpAndRestore(handle: Handle, name: string) {
  const backupDirectory = join(root, `${name}-backup`);
  await createProductionCompositionBackup({ ...handle, destinationDirectory: backupDirectory });
  await verifyProductionCompositionBackup(backupDirectory, handle);
  const restored = await restoreProductionCompositionBackup({
    ...handle,
    backupDirectory,
    destinationDirectory: join(root, `${name}-restored`),
  });
  return { ...handle, userPath: restored.userPath, controls: restored.controls, legacy: restored.receipt };
}

// First run seals its files with Windows ACLs and this builds a bundle with the production converter.
describe.skipIf(process.platform !== "win32")("default printing on a brand-new install", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "p2011-"));
    const rows = await readFile(
      new URL("../../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
      "utf8",
    );
    const cards = [
      card(plainId, "2020-01-01", {}),
      card(promoId, "2026-11-01", { promo: true, promo_types: ["universesbeyond"], set_type: "promo" }),
    ];
    const compressed = gzipSync(`${rows.trimEnd()}\n${cards.map((row) => JSON.stringify(row)).join("\n")}\n`);
    archive = join(root, "cards.gz");
    await writeFile(archive, compressed, { flag: "wx" });
    archiveSha256 = await sha256File(archive);
    archiveSize = compressed.length;
  });

  it("adds the newest plain printing from the first run on, through a step back, a restore and a card update", async () => {
    const handle = await firstRun("kinds", false);
    expect(await serving(handle)).toEqual(plain);
    await stepBack(handle);
    expect(await serving(handle)).toEqual(plain);
    expect(await serving(await backUpAndRestore(handle, "kinds"))).toEqual(plain);
    await refreshProductionComposition(handle, { candidate: candidate(handle, "card-update", 3) });
    expect(await serving(handle)).toEqual({ ...plain, version: "card-update" });
  }, 240_000);

  it("opens a bundle without the facts, reads them as unknown and learns them from a card update", async () => {
    const handle = await firstRun("no-kinds", true);
    // The frozen schema-15 card file itself did not change shape.
    expect(handle.legacy.schemaSha256).toBe("cf63fa1ae622e9dc2846772945e430c0c28034e5b6b8cc56ef2dea0587005ed1");
    expect(await serving(handle)).toEqual(unknown);
    await stepBack(handle);
    expect(await serving(handle)).toEqual(unknown);
    expect(await serving(await backUpAndRestore(handle, "no-kinds"))).toEqual(unknown);
    await refreshProductionComposition(handle, { candidate: candidate(handle, "card-update", 3) });
    expect(await serving(handle)).toEqual({ ...plain, version: "card-update" });
  }, 240_000);

  afterAll(async () => {
    if (root) await removeCommanderProfileSetupFixture(root);
  });
});
