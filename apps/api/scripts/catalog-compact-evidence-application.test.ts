// IA-89c: application-level acceptance of a compact-evidence store built from
// authored data. The existing committed proofs open the upgraded store only
// in-process; this test proves the REAL production application path
// (readProductionApplicationHandle + openProductionApplicationStores + buildApp)
// serves, writes to, backs up and independently restores the compact layout
// over a real loopback socket. No private store, provider or normal selection
// is read or changed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { it } from "vitest";
import { beginArtifact, finishArtifact, maintainArtifacts, projectRoot } from "../../../scripts/artifacts.mjs";
import type { NamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";

// The native driver must see URI mode before it initializes, so the modules that
// open production stores are imported after this assignment (same pattern as
// other API tests that cannot rely on the caller's environment).
process.env.SQLITE_USE_URI = "1";
const { sha256File } = await import("../../../packages/data/src/backup.js");
const { advanceProductionComposition, createNamedCollectionFixture } = await import(
  "../../../packages/data/scripts/named-collection-api-fixture.js"
);
const { openProductionApplicationStores, readProductionApplicationHandle } = await import(
  "../../../packages/data/scripts/catalog-production-application.js"
);
const { createProductionCompositionBackup, restoreProductionCompositionBackup } = await import(
  "../../../packages/data/scripts/catalog-production-composition-backup.js"
);
const { buildApp } = await import("../src/app.js");

const budgetBytes = 128 * 1024 ** 2;
type ProductionStores = Awaited<ReturnType<typeof openProductionApplicationStores>>;

async function treeSha256(root: string): Promise<string> {
  const lines: string[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        lines.push(`d ${relative}`);
        await walk(path, relative);
      } else if (entry.isFile()) {
        lines.push(`f ${relative} ${await sha256File(path)}`);
      } else {
        throw new Error(`Unsupported authored fixture entry: ${relative}`);
      }
    }
  }
  await walk(root, "");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

async function readJson<T>(response: Response, label: string, status = 200): Promise<T> {
  if (response.status !== status) {
    const body = await response.text();
    assert.fail(`${label}: expected ${status}, received ${response.status}: ${body}`);
  }
  assert.equal(response.headers.get("cache-control"), "no-store", `${label} must be no-store`);
  return (await response.json()) as T;
}

async function waitForBackup(base: string, label: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/api/system/backup/status`);
    const body = await readJson<{
      backup: { state: string; error?: string; fileName?: string; destinationDirectory?: string };
    }>(response, label);
    if (body.backup.state !== "running") return body.backup;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`${label}: authored backup did not settle within 60s`);
}

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "serves, writes, backs up and independently restores an authored compact-evidence store over real HTTP",
  async () => {
    let fixture: NamedCollectionFixture | undefined;
    let artifactId: string | undefined;
    let app: FastifyInstance | undefined;
    const openedStores: ProductionStores[] = [];
    let passed = false;
    try {
      fixture = await createNamedCollectionFixture({
        onCreated: async (path) => {
          const entry = await beginArtifact({
            root: projectRoot,
            path,
            kind: "runtime-proof",
            group: "IA89C-compact-evidence-application",
            adoptEmpty: true,
            gates: [],
            lifecycle: {
              ownerTicket: "IA-89",
              producer: "apps/api/scripts/catalog-compact-evidence-application.test.ts",
              purpose:
                "Prove the real HTTP application serves, writes to, backs up and independently restores an authored compact-evidence store",
              byteBudget: budgetBytes,
              releaseWhen: "producer-closed",
            },
          });
          artifactId = entry.id;
        },
      });
      assert(artifactId, "Authored fixture must be registered before use");
      const fixtureRoot = fixture.root;

      // 1) Authored pre-upgrade store with retained active/previous evidence and
      //    retired history, exactly like the committed rehearsal.
      const handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
      await advanceProductionComposition(handle, 3);
      const sourceSnapshot = await fixture.takeSnapshot();
      const sourceComponents = await fixture.componentHashes();
      const sourceUserSha256 = await sha256File(handle.userPath);
      const sourceBackup = join(fixtureRoot, "ia89c-source-backup");
      const sourceManifest = await createProductionCompositionBackup({
        ...handle,
        destinationDirectory: sourceBackup,
      });
      assert.equal(sourceManifest.user.snapshot.head.state, "healthy", "Authored source backup must be healthy");
      const sourceBackupPin = await sha256File(join(sourceBackup, "backup.json"));
      const sourceBackupTree = await treeSha256(sourceBackup);

      // 2) Destination-only compact-evidence upgrade into an absent destination.
      const compactDestination = join(fixtureRoot, "ia89c-compact-store");
      const upgraded = await restoreProductionCompositionBackup({
        ...handle,
        backupDirectory: sourceBackup,
        destinationDirectory: compactDestination,
        compactEvidenceUpgrade: { backupManifestSha256: sourceBackupPin },
      });
      assert.equal(upgraded.controlFormat, "composition-compact-evidence-v3");
      assert.deepEqual(upgraded.snapshot, sourceManifest.user.snapshot);

      // 3) Production application handle and stores (the path the reviewed
      //    catalog-production-server uses), then the real Fastify application.
      const compactCheckpoint = join(compactDestination, "restoration.json");
      const compactHandle = await readProductionApplicationHandle(
        compactCheckpoint,
        await sha256File(compactCheckpoint),
      );
      const stores = await openProductionApplicationStores(compactHandle);
      openedStores.push(stores);
      {
        const lease = await stores.reader.acquire();
        try {
          assert(
            lease.connection.sqlite
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_storage'")
              .get(),
            "Application reader must open the compact evidence layout",
          );
          assert.equal(
            lease.connection.sqlite
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_mappings'")
              .get(),
            undefined,
            "Application reader must not require the retired evidence layout",
          );
        } finally {
          lease.release();
        }
      }

      const backupDirectory = join(fixtureRoot, "ia89c-http-backups");
      app = await buildApp({
        catalogReadStore: stores.reader,
        catalogWriteStore: stores.writer,
        catalogMaintenanceStore: stores.runtimeMaintenance,
        backupDirectory,
        catalogDatabasePath: false,
        imageCacheDirectory: false,
        serveWeb: false,
      });
      const listening = await app.listen({ host: "127.0.0.1", port: 0 });
      const base = new URL(listening).origin;

      // 4) Health, catalog status and a real catalog read from the compact store.
      const health = await readJson<{
        status: string;
        catalogAvailability: string;
        writeToken: string;
      }>(await fetch(`${base}/api/health`), "health");
      assert.equal(health.status, "ok");
      assert.equal(health.catalogAvailability, "healthy");
      assert.match(health.writeToken, /^[0-9a-f-]{36}$/u);

      const catalogStatus = await readJson<{
        availability: string;
        active: { distinctCardNames: number } | null;
      }>(await fetch(`${base}/api/catalog/status`), "catalog status");
      assert.equal(catalogStatus.availability, "healthy");
      assert(catalogStatus.active, "Healthy catalog status must report its active snapshot");
      assert(catalogStatus.active.distinctCardNames > 0, "Compact store must expose card names");

      const search = await readJson<{ query: string; matches: { name?: string }[] }>(
        await fetch(`${base}/api/cards/search?q=Fixture`),
        "card search",
      );
      assert.equal(search.query, "Fixture");
      assert(search.matches.length > 0, "Card search must return rows from the compact store");

      // 5) Guarded metadata write: token/origin are required, then the reviewed
      //    write is visible on a fresh read.
      const detailUrl = `${base}/api/collection/named/collections/${fixture.ids.idA}`;
      const beforeWrite = await readJson<{ collectionId: string; displayName: string }>(
        await fetch(detailUrl),
        "named collection detail before write",
      );
      assert.equal(beforeWrite.collectionId, fixture.ids.idA);
      assert.equal(beforeWrite.displayName, "Alpha");

      const renameBody = JSON.stringify({ displayName: "Compact Alpha", expectedDisplayName: "Alpha" });
      const refused = await fetch(detailUrl, {
        method: "PATCH",
        headers: { origin: base, "content-type": "application/json" },
        body: renameBody,
      });
      assert.equal(refused.status, 403, "A guarded write without the current token must be refused");
      assert.equal(refused.headers.get("cache-control"), "no-store");
      const afterRefusal = await readJson<{ displayName: string }>(await fetch(detailUrl), "detail after refusal");
      assert.equal(afterRefusal.displayName, "Alpha", "Refused write must not change the compact store");

      const renamed = await readJson<{ collectionId: string; displayName: string }>(
        await fetch(detailUrl, {
          method: "PATCH",
          headers: {
            origin: base,
            "content-type": "application/json",
            "x-mtg-tool-write-token": health.writeToken,
          },
          body: renameBody,
        }),
        "guarded rename",
      );
      assert.deepEqual(renamed, {
        collectionId: fixture.ids.idA,
        displayName: "Compact Alpha",
        accentColor: null,
        coverImage: null,
      });
      const afterWrite = await readJson<{ collectionId: string; displayName: string }>(
        await fetch(detailUrl),
        "named collection detail after write",
      );
      assert.equal(afterWrite.collectionId, fixture.ids.idA);
      assert.equal(afterWrite.displayName, "Compact Alpha");

      // 6) Coherent backup through the real maintenance route, then an
      //    independent restore into an absent destination that opens healthy.
      const started = await fetch(`${base}/api/system/backup`, {
        method: "POST",
        headers: {
          origin: base,
          "content-type": "application/json",
          "x-mtg-tool-write-token": health.writeToken,
        },
        body: "{}",
      });
      if (started.status !== 202) assert.fail(`backup start: ${await started.text()}`);
      assert.equal(started.headers.get("cache-control"), "no-store");
      const backup = await waitForBackup(base, "backup status");
      assert.equal(backup.state, "succeeded", `authored backup failed: ${backup.error ?? "unknown"}`);
      const { fileName, destinationDirectory } = backup;
      assert(fileName, "Successful backup must report its file name");
      assert(destinationDirectory, "Successful backup must report its destination directory");
      assert.equal(destinationDirectory, backupDirectory);
      assert.match(fileName, /\.bundle$/u);
      const bundle = join(destinationDirectory, fileName);
      assert.equal((await lstat(bundle)).isDirectory(), true, "Maintenance backup must publish a bundle directory");
      await lstat(join(bundle, "backup.json"));

      const recovery = join(fixtureRoot, "ia89c-independent-recovery");
      const restored = await restoreProductionCompositionBackup({
        ...compactHandle,
        backupDirectory: bundle,
        destinationDirectory: recovery,
      });
      assert.equal(restored.controlFormat, "composition-compact-evidence-v3");
      const recoveredHandle = await readProductionApplicationHandle(
        join(recovery, "restoration.json"),
        await sha256File(join(recovery, "restoration.json")),
      );
      const recovered = await openProductionApplicationStores(recoveredHandle);
      openedStores.push(recovered);
      assert.equal((await recovered.maintenance.status()).availability, "healthy");
      {
        const lease = await recovered.reader.acquire();
        try {
          assert(
            lease.connection.sqlite
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_storage'")
              .get(),
            "Restored application store must keep the compact layout",
          );
          const row = lease.connection.sqlite
            .prepare("SELECT display_name FROM named_collections WHERE id=?")
            .get(fixture.ids.idA) as { display_name: string } | undefined;
          assert.equal(row?.display_name, "Compact Alpha", "Backup must contain the guarded write");
        } finally {
          lease.release();
        }
      }

      // 7) The authored source backup and the pre-upgrade store are unchanged.
      assert.deepEqual(await fixture.takeSnapshot(), sourceSnapshot, "Pre-upgrade store changed");
      assert.deepEqual(await fixture.componentHashes(), sourceComponents, "Pre-upgrade components changed");
      assert.equal(await sha256File(handle.userPath), sourceUserSha256, "Pre-upgrade user file changed");
      assert.equal(await sha256File(join(sourceBackup, "backup.json")), sourceBackupPin, "Source backup changed");
      assert.equal(await treeSha256(sourceBackup), sourceBackupTree, "Source backup tree changed");

      passed = true;
    } finally {
      try {
        await app?.close();
      } finally {
        for (const stores of openedStores.reverse()) stores.close();
        fixture?.stores.close();
        if (artifactId) {
          await finishArtifact(projectRoot, artifactId, passed ? "passed" : "failed");
          const maintenance = await maintainArtifacts(projectRoot, () => undefined);
          if (maintenance?.error) throw new Error(`artifact maintenance failed: ${maintenance.error}`);
        }
      }
    }
  },
  300_000,
);
