// Authored pre-schema-17 composition store opened through the same application
// path as catalog-production-server.ts. No private store or selection is read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { beginArtifact, finishArtifact, maintainArtifacts, projectRoot } from "../../../scripts/artifacts.mjs";
import type { NamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";

process.env.SQLITE_USE_URI = "1";
const { sha256File } = await import("../../../packages/data/src/backup.js");
const { catalogSchemaSha256 } = await import("../../../packages/data/src/catalog-reference-control.js");
const { openDatabase } = await import("../../../packages/data/src/database.js");
const { prepareCollectionUserWrite } = await import("../../../packages/data/src/catalog-user-writes.js");
const { createNamedCollectionFixture } = await import(
  "../../../packages/data/scripts/named-collection-api-fixture.js"
);
const { openProductionApplicationStores, readProductionApplicationHandle } = await import(
  "../../../packages/data/scripts/catalog-production-application.js"
);
const {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupAsEmptyUser,
} = await import("../../../packages/data/scripts/catalog-production-composition-backup.js");
const { unsealOwnedWindowsFile } = await import("../../../packages/data/scripts/catalog-conversion-safety.js");

const budgetBytes = 128 * 1024 ** 2;

function readImportBatchIndexNames(userPath: string): string[] {
  const db = openDatabase(userPath, { readonly: true, fileMustExist: true });
  try {
    return db.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'import_batches_source_hash%' ORDER BY name")
      .pluck()
      .all() as string[];
  } finally {
    db.close();
  }
}

async function copyLegacyStore(source: string, destination: string, indexSql: string | null): Promise<string> {
  await cp(source, destination, { recursive: true });
  const userPath = join(destination, "user.sqlite");
  unsealOwnedWindowsFile(userPath);
  const db = openDatabase(userPath);
  try {
    db.sqlite.exec(`
      DROP INDEX IF EXISTS import_batches_source_hash_idx;
      DROP INDEX IF EXISTS import_batches_source_hash_unique;
    `);
    if (indexSql) db.sqlite.exec(indexSql);
    const checkpointPath = join(destination, "restoration.json");
    unsealOwnedWindowsFile(checkpointPath);
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
      controls: { schemaSha256: string };
    };
    checkpoint.controls.schemaSha256 = catalogSchemaSha256(db.sqlite);
    await writeFile(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`);
    return checkpointPath;
  } finally {
    db.close();
  }
}

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "refuses a pre-0017 composition, upgrades it, and adds identical imports twice",
  async () => {
    let fixture: NamedCollectionFixture | undefined;
    let artifactId: string | undefined;
    let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;
    let passed = false;
    try {
      fixture = await createNamedCollectionFixture({
        commanderFacts: true,
        onCreated: async (path) => {
          const entry = await beginArtifact({
            root: projectRoot,
            path,
            kind: "runtime-proof",
            group: "IA539-pre-0017-composition",
            adoptEmpty: true,
            gates: [],
            lifecycle: {
              ownerTicket: "#539",
              producer: "apps/api/scripts/catalog-production-import-index.test.ts",
              purpose: "Prove the explicit import-batch index upgrade and identical-import round trip",
              byteBudget: budgetBytes,
              releaseWhen: "producer-closed",
            },
          });
          artifactId = entry.id;
        },
      });
      assert(artifactId, "Authored fixture must be registered before use");
      const fixtureRoot = fixture.root;
      const legacyStore = join(fixtureRoot, "pre-0017");
      await cp(fixture.paths.namedUpgrade, legacyStore, { recursive: true });
      const checkpointPath = join(legacyStore, "restoration.json");
      const userPath = join(legacyStore, "user.sqlite");
      unsealOwnedWindowsFile(userPath);
      const user = openDatabase(userPath);
      try {
        user.sqlite.exec(`
          DROP INDEX import_batches_source_hash_idx;
          CREATE UNIQUE INDEX \`import_batches_source_hash_unique\` ON \`import_batches\` (\`source_namespace\`,\`content_sha256\`);
        `);
        const legacyHash = catalogSchemaSha256(user.sqlite);
        unsealOwnedWindowsFile(checkpointPath);
        const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
          controls: { schemaSha256: string };
        };
        checkpoint.controls.schemaSha256 = legacyHash;
        await writeFile(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`);
      } finally {
        user.close();
      }

      const checkpointPin = await sha256File(checkpointPath);
      const handle = await readProductionApplicationHandle(checkpointPath, checkpointPin);
      const legacyBackup = join(fixtureRoot, "legacy-composition-backup");
      await createProductionCompositionBackup({ ...handle, destinationDirectory: legacyBackup });
      const legacyBackupPin = await sha256File(join(legacyBackup, "backup.json"));
      await assert.rejects(
        openProductionApplicationStores(handle),
        /catalog:store upgrade-import-index/u,
        "Production open must refuse a pre-0017 store and name the upgrade command",
      );

      const upgraded = join(fixtureRoot, "upgraded-composition");
      const legacyCheckpointBody = JSON.parse(await readFile(checkpointPath, "utf8")) as {
        controlFormat: string;
      };
      const cliPath = fileURLToPath(
        new URL("../../../packages/data/scripts/catalog-production-store-cli.ts", import.meta.url),
      );
      const cli = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          cliPath,
          "upgrade-import-index",
          checkpointPath,
          checkpointPin,
          legacyBackup,
          legacyBackupPin,
          upgraded,
        ],
        { env: { ...process.env, SQLITE_USE_URI: "1" }, cwd: projectRoot, encoding: "utf8", windowsHide: true, timeout: 120_000 },
      );
      assert.equal(cli.status, 0, cli.stderr || cli.stdout);
      const cliResult = JSON.parse(cli.stdout.trim()) as {
        command: string;
        applicationSelectionChanged: boolean;
        result: { checkpoint: string; checkpointSha256: string; controlFormat: string };
      };
      assert.equal(cliResult.command, "upgrade-import-index");
      assert.equal(cliResult.applicationSelectionChanged, false);
      assert.equal(cliResult.result.checkpoint, join(upgraded, "restoration.json"));
      assert.equal(cliResult.result.controlFormat, legacyCheckpointBody.controlFormat);
      assert.equal(cliResult.result.checkpointSha256, await sha256File(cliResult.result.checkpoint));
      const upgradedCheckpoint = join(upgraded, "restoration.json");
      const upgradedPublication = JSON.parse(await readFile(upgradedCheckpoint, "utf8")) as {
        controls: { schemaSha256: string };
        upgrade: { format: string; previousControls: unknown };
      };
      assert.equal(upgradedPublication.upgrade.format, "mtg-tool-import-batch-index-upgrade-v1");
      assert.deepEqual(upgradedPublication.upgrade.previousControls, handle.controls);
      assert.notEqual(upgradedPublication.controls.schemaSha256, handle.controls.schemaSha256);
      assert.deepEqual(readImportBatchIndexNames(join(upgraded, "user.sqlite")), [
        "import_batches_source_hash_idx",
      ]);
      const upgradedHandle = await readProductionApplicationHandle(
        upgradedCheckpoint,
        await sha256File(upgradedCheckpoint),
      );
      stores = await openProductionApplicationStores(upgradedHandle);
      assert.deepEqual(readImportBatchIndexNames(upgradedHandle.userPath), [
        "import_batches_source_hash_idx",
      ]);

      const firstLease = await stores.reader.acquire();
      const first = await stores.writer.apply(
        firstLease,
        prepareCollectionUserWrite(firstLease.connection, fixture.csvA, {
          sourceNamespace: "primary-collection",
          format: "generic-collection-csv",
          expectedActiveSnapshotId: null,
        }),
      );
      firstLease.release();
      assert.equal(first.state, "applied");

      const secondLease = await stores.reader.acquire();
      const firstHead = secondLease.connection.sqlite
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
        .pluck()
        .get("primary-collection") as string;
      const second = await stores.writer.apply(
        secondLease,
        prepareCollectionUserWrite(secondLease.connection, fixture.csvA, {
          sourceNamespace: "primary-collection",
          format: "generic-collection-csv",
          expectedActiveSnapshotId: firstHead,
        }),
      );
      secondLease.release();
      assert.equal(second.state, "applied");
      assert.notEqual(second.importBatchId, first.importBatchId);

      const finalLease = await stores.reader.acquire();
      try {
        const lots = finalLease.connection.sqlite
          .prepare(`
            SELECT lot.quantity FROM collection_source_heads head
            JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
            JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
            WHERE head.source_namespace='primary-collection'
          `)
          .all() as { quantity: number }[];
        assert.equal(lots.length, 2);
        assert.equal(lots.reduce((total, lot) => total + lot.quantity, 0), 4);
        assert.equal(
          finalLease.connection.sqlite
            .prepare("SELECT count(*) FROM import_batches WHERE source_namespace='primary-collection'")
            .pluck()
            .get(),
          2,
        );
      } finally {
        finalLease.release();
      }

      const upgradedBackup = join(fixtureRoot, "upgraded-composition-backup");
      stores.close();
      stores = undefined;
      await createProductionCompositionBackup({ ...upgradedHandle, destinationDirectory: upgradedBackup });
      const upgradedBackupPin = await sha256File(join(upgradedBackup, "backup.json"));
      const repeatDestination = join(fixtureRoot, "repeat-index-upgrade");
      await assert.rejects(
        restoreProductionCompositionBackup({
          ...upgradedHandle,
          backupDirectory: upgradedBackup,
          destinationDirectory: repeatDestination,
          importBatchHashIndexUpgrade: { backupManifestSha256: upgradedBackupPin },
        }),
        /already installed/u,
      );
      await assert.rejects(lstat(repeatDestination), /ENOENT/u);
      const restored = join(fixtureRoot, "restored-composition");
      await restoreProductionCompositionBackup({
        ...upgradedHandle,
        backupDirectory: upgradedBackup,
        destinationDirectory: restored,
      });
      const restoredCheckpoint = join(restored, "restoration.json");
      const restoredStores = await openProductionApplicationStores(
        await readProductionApplicationHandle(restoredCheckpoint, await sha256File(restoredCheckpoint)),
      );
      restoredStores.close();
      assert.deepEqual(readImportBatchIndexNames(join(restored, "user.sqlite")), [
        "import_batches_source_hash_idx",
      ]);

      const empty = join(fixtureRoot, "empty-user-composition");
      await restoreProductionCompositionBackupAsEmptyUser({
        backupDirectory: upgradedBackup,
        backupManifestSha256: upgradedBackupPin,
        destinationDirectory: empty,
      });
      assert.deepEqual(readImportBatchIndexNames(join(empty, "user.sqlite")), [
        "import_batches_source_hash_idx",
      ]);

      for (const [label, indexSql, error] of [
        [
          "drifted",
          "CREATE UNIQUE INDEX `import_batches_source_hash_unique` ON `import_batches` (`source_namespace`)",
          /unexpected SQL/u,
        ],
        ["absent", null, /requires the exact legacy unique index/u],
      ] as const) {
        const sourceStore = join(fixtureRoot, `${label}-store`);
        const driftedCheckpoint = await copyLegacyStore(legacyStore, sourceStore, indexSql);
        const driftedPin = await sha256File(driftedCheckpoint);
        const driftedHandle = await readProductionApplicationHandle(driftedCheckpoint, driftedPin);
        const driftedBackup = join(fixtureRoot, `${label}-backup`);
        await createProductionCompositionBackup({ ...driftedHandle, destinationDirectory: driftedBackup });
        const destination = join(fixtureRoot, `${label}-upgrade`);
        await assert.rejects(
          restoreProductionCompositionBackup({
            ...driftedHandle,
            backupDirectory: driftedBackup,
            destinationDirectory: destination,
            importBatchHashIndexUpgrade: {
              backupManifestSha256: await sha256File(join(driftedBackup, "backup.json")),
            },
          }),
          error,
        );
        await assert.rejects(lstat(destination), /ENOENT/u);
      }
      passed = true;
    } finally {
      stores?.close();
      fixture?.stores.close();
      if (artifactId) {
        await finishArtifact(projectRoot, artifactId, passed ? "passed" : "failed");
        const maintenance = await maintainArtifacts(projectRoot, () => undefined);
        if (maintenance?.error) throw new Error(`artifact maintenance failed: ${maintenance.error}`);
      }
    }
  },
  300_000,
);
