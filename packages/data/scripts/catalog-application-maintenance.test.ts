import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApplicationReaderFixture, configureCollectionReaderFixture } from "./catalog-application-reader-fixture.js";
import { createSyntheticCatalogMaintenanceStore, type SyntheticRefreshConfiguration } from "./catalog-application-maintenance.js";
import { refreshSyntheticApplicationCatalog } from "./catalog-application-refresh.js";
import { readSyntheticActivationState } from "./catalog-activation-coordinator.js";
import { loadRestoredSyntheticActivationStore, probeSyntheticRetirement, restoreSyntheticCoordinatedBundle } from "./catalog-coordinated-backup.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
let configuration: SyntheticRefreshConfiguration;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-maintenance-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"), false, configureCollectionReaderFixture);
  const text = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8");
  const bytes = gzipSync(text);
  const archive = join(root, "archive.gz");
  await writeFile(archive, bytes, { flag: "wx" });
  configuration = { preparationDirectory: join(root, "prepared"), candidate: {
    kind: "authored-offline-synthetic-archive", directory: join(root, "build"), generationId: "maintenance-candidate",
    compressedFilePath: archive, compressedSha256: createHash("sha256").update(bytes).digest("hex"), batchSize: 2,
    retrievedAt: "2026-10-01T00:00:00.000Z", bulkItem: {
      id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Offline maintenance fixture",
      updated_at: "2026-10-01T00:00:00.000Z", compressed_size: bytes.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-maintenance.gz",
    },
  } };
});
afterEach(async () => {
  fixture?.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(".." + sep) && !child.includes(sep) && child.startsWith("mtg-maintenance-test-"));
  async function writable(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await writable(file); else await chmod(file, 0o600);
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
});

it("runs an actual worker through build, guarded switch, smoke and verified no-op", async () => {
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  expect((await store.status()).availability).toBe("healthy");
  const before = BigInt(readSyntheticActivationState(fixture.db).activationSequence);
  const phases: string[] = [];
  const result = await store.refresh({ onProgress: progress => phases.push(progress.phase) });
  expect(result.reusedActiveSnapshot).toBe(false);
  expect(phases).toEqual(["staging", "validating", "activating"]);
  expect((await store.status()).active?.snapshotId).toBe(result.snapshotId);
  expect(readSyntheticActivationState(fixture.db).activationSequence).toBe(String(before + 2n));
  expect(await store.refresh({})).toEqual({ ...result, reusedActiveSnapshot: true });
  expect(readSyntheticActivationState(fixture.db).activationSequence).toBe(String(before + 2n));
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
}, 30000);

it("backs up in an actual worker and restores complete active/previous user closure", async () => {
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  const refreshed = await store.refresh({});
  const backup = await store.backup(join(root, "backup.bundle"));
  expect(backup.bundleFormat).toBe("mtg-tool-synthetic-coordinated-backup-v1");
  expect(backup.databaseSha256).toMatch(/^[a-f0-9]{64}$/u);
  expect("schemaVersion" in backup).toBe(false);
  await restoreSyntheticCoordinatedBundle(backup.backupPath, join(root, "restored"));
  const restored = await loadRestoredSyntheticActivationStore(join(root, "restored"));
  const status = await createSyntheticCatalogMaintenanceStore(restored, configuration).status();
  expect(status.active?.snapshotId).toBe(refreshed.snapshotId);
  expect(status.availability).toBe("healthy");
}, 30000);

it.each(["after-start", "after-build", "after-preparation"] as const)("cancels %s without moving head and can retry", async point => {
  const controller = new AbortController();
  await expect(refreshSyntheticApplicationCatalog(fixture.handle, configuration, { signal: controller.signal,
    fault: at => { if (at === point) controller.abort(new Error("cancelled")); } })).rejects.toThrow("cancelled");
  expect(readSyntheticActivationState(fixture.db).activeGenerationId).toBe("legacy-baseline");
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  expect((await refreshSyntheticApplicationCatalog(fixture.handle, configuration)).reusedActiveSnapshot).toBe(false);
});

it("recovers a persisted pending switch before reopening ordinary writers", async () => {
  const candidate = await fixture.candidate("pending-candidate");
  await fixture.activate(candidate, [], true);
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  expect((await store.status()).availability).toBe("pending-smoke");
  expect(() => fixture.db.exec("UPDATE inventory_lots SET quantity=8")).toThrow("gated");
  await store.recover!();
  expect((await store.status()).availability).toBe("healthy");
  fixture.db.exec("UPDATE inventory_lots SET quantity=8 WHERE id='old-lot'");
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("recovers a corrupt pending candidate to the complete old selection", async () => {
  const candidate = await fixture.candidate("corrupt-pending");
  await fixture.activate(candidate, [], true);
  await writeFile(candidate.path, "corrupt authored candidate");
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  await store.recover!();
  expect((await store.status()).availability).toBe("healthy");
  expect(readSyntheticActivationState(fixture.db).activeGenerationId).toBe("legacy-baseline");
});

it("keeps a corrupt first pending selection blocked and exposes recovery status", async () => {
  fixture.db.close();
  fixture = await createApplicationReaderFixture(join(root, "empty-recovery"), true);
  const candidate = await fixture.candidate("blocked-pending");
  await fixture.activate(candidate, [], true);
  await writeFile(candidate.path, "corrupt authored candidate");
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  await store.recover!();
  expect(await store.status()).toEqual({ active: null, availability: "blocked" });
  expect(() => fixture.db.exec("INSERT INTO decks VALUES ('blocked','today',0)")).toThrow("gated");
  await store.recover!();
  expect((await store.status()).availability).toBe("blocked");
});

it("late cancellation completes smoke and remains a successful commit", async () => {
  const controller = new AbortController();
  await expect(refreshSyntheticApplicationCatalog(fixture.handle, configuration, { signal: controller.signal,
    fault: at => { if (at === "after-switch") controller.abort(); } })).resolves.toMatchObject({ reusedActiveSnapshot: false });
  expect(readSyntheticActivationState(fixture.db).state).toBe("healthy");
});

it("a post-switch failure carries commit truth and resolves pending smoke", async () => {
  await expect(refreshSyntheticApplicationCatalog(fixture.handle, configuration, {
    fault: at => { if (at === "after-switch") throw new Error("diagnostic failed"); },
  })).rejects.toMatchObject({ message: "diagnostic failed", activationCommitted: true });
  expect(readSyntheticActivationState(fixture.db).state).toBe("healthy");
});

it("rejects pre-aborted workers and malformed archives without activating", async () => {
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  await expect(store.refresh({ signal: AbortSignal.abort(new Error("pre-cancel")) })).rejects.toThrow("pre-cancel");
  const broken = structuredClone(configuration);
  broken.candidate.compressedSha256 = "0".repeat(64);
  await expect(createSyntheticCatalogMaintenanceStore(fixture.handle, broken).refresh({})).rejects.toThrow();
  expect(readSyntheticActivationState(fixture.db).activeGenerationId).toBe("legacy-baseline");
});

it("installs the first head on a healthy empty catalog", async () => {
  fixture.db.close();
  fixture = await createApplicationReaderFixture(join(root, "empty"), true);
  const store = createSyntheticCatalogMaintenanceStore(fixture.handle, configuration);
  expect((await store.status()).availability).toBe("unavailable");
  await store.refresh({});
  expect((await store.status()).availability).toBe("healthy");
}, 30000);

it("rejects a user edit during construction and keeps the complete old head", async () => {
  await expect(refreshSyntheticApplicationCatalog(fixture.handle, configuration, {
    fault: point => {
      if (point === "after-build") fixture.db.prepare("UPDATE inventory_lots SET quantity=quantity+1 WHERE id='old-lot'").run();
    },
  })).rejects.toThrow("Stale activation preparation");
  expect(readSyntheticActivationState(fixture.db).activeGenerationId).toBe("legacy-baseline");
  expect(fixture.db.prepare("SELECT quantity FROM inventory_lots WHERE id='old-lot'").get()).toMatchObject({ quantity: 3 });
  await expect(refreshSyntheticApplicationCatalog(fixture.handle, configuration)).resolves.toMatchObject({ reusedActiveSnapshot: false });
});
