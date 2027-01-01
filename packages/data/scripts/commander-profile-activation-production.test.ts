import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { catalogSchemaSha256, hasCommanderProfileActivationStorage } from "../src/catalog-reference-control.js";
import { immutableCatalogUri } from "../src/catalog-verified-files.js";
import { activateCommanderProfile, reconcileCommanderProfileActivation } from "../src/commander-profile-setup.js";
import { getActiveCommanderRulesProfile } from "../src/commander-rules-profile-store.js";
import { upgradeCommanderProfileActivationSchema } from "../src/commander-profile-activation-upgrade.js";
import { openProductionApplicationStores, readProductionApplicationHandle } from "./catalog-production-application.js";
import { createProductionCompositionBackup, restoreProductionCompositionBackup } from "./catalog-production-composition-backup.js";
import { createCommanderProfileSetupFixture, removeCommanderProfileSetupFixture } from "./commander-profile-setup-fixture.js";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production Commander activation", () => {
  it("adds the journal only on a reviewed destination and reconciles with the real writer after restore", async () => {
    const root = await mkdtemp(join(tmpdir(), "p563-"));
    try {
      const fixture = await createCommanderProfileSetupFixture(root);
      const { handle, artifact, catalogSourceSnapshotId, factsSourceSnapshotId } = fixture;
      const originalCheckpoint = join(root, "store", "initialization.json");
      const oldCheckpoint = join(root, "store", "restoration.json");
      const previous = { ...handle.controls };
      const source = new Database(handle.userPath);
      try {
        expect(hasCommanderProfileActivationStorage(source)).toBe(true);
        source.exec("DROP TABLE commander_profile_activations");
        previous.schemaSha256 = catalogSchemaSha256(source);
        expect(previous.schemaSha256).not.toBe(handle.controls.schemaSha256);
      } finally {
        source.close();
      }
      await writeFile(oldCheckpoint, JSON.stringify({
        ...JSON.parse(await readFile(originalCheckpoint, "utf8")),
        stage: "restored-awaiting-application-selection",
        controls: previous,
      }), { flag: "wx" });
      const sourcePin = await sha256File(handle.userPath);
      const checkpointPin = await sha256File(oldCheckpoint);
      const oldHandle = await readProductionApplicationHandle(oldCheckpoint, checkpointPin);
      const backup = join(root, "old");
      const oldManifest = await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: backup });
      const backupPin = await sha256File(join(backup, "backup.json"));

      // Inspect the rollback state on an owned copy before disposal.
      const copy = new Database(immutableCatalogUri(join(backup, "user.sqlite")), { readonly: true });
      try {
        await copy.backup(join(root, "probe.sqlite"));
      } finally {
        copy.close();
      }
      const rollbackProbe = new Database(join(root, "probe.sqlite"), { fileMustExist: true });
      try {
        const abort = new AbortController();
        for (const fault of [
          () => { throw new Error("injected DDL failure"); },
          () => abort.abort(new Error("injected abort")),
        ]) {
          expect(() => upgradeCommanderProfileActivationSchema(rollbackProbe, previous, { signal: abort.signal, fault }))
            .toThrow(/injected/u);
          expect(catalogSchemaSha256(rollbackProbe)).toBe(previous.schemaSha256);
          expect(hasCommanderProfileActivationStorage(rollbackProbe)).toBe(false);
        }
      } finally {
        rollbackProbe.close();
      }

      const destination = join(root, "up");
      const args = [oldCheckpoint, checkpointPin, backup, backupPin, destination];
      const upgraded = spawnSync(process.execPath, [
        "--import", "tsx", fileURLToPath(new URL("./catalog-production-store-cli.ts", import.meta.url)),
        "upgrade-profile-activation", ...args,
      ], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
      expect(upgraded.status, upgraded.stderr || upgraded.stdout).toBe(0);
      const upgradedCheckpoint = join(destination, "restoration.json");
      const upgradedHandle = await readProductionApplicationHandle(upgradedCheckpoint, await sha256File(upgradedCheckpoint));
      expect(upgradedHandle.controls).toEqual(handle.controls);
      expect(await sha256File(handle.userPath)).toBe(sourcePin);
      expect(await sha256File(join(backup, "user.sqlite"))).toBe(oldManifest.userSha256);

      const stores = await openProductionApplicationStores(upgradedHandle);
      try {
        await expect(activateCommanderProfile(stores, [{
          artifact, catalogSourceSnapshotId, factsSourceSnapshotId, evaluatorVersion: "commander-legality-v1",
        }], {
          clock: () => new Date("2026-10-04T12:00:00.000-04:00"),
          fault: (point) => { if (point === "after-commit") throw new Error("missing receipt"); },
        })).rejects.toThrow("missing receipt");
      } finally {
        stores.close();
      }
      const interruptedBackup = join(root, "saved");
      const saved = await createProductionCompositionBackup({ ...upgradedHandle, destinationDirectory: interruptedBackup });
      expect(saved.user.rows.find((row) => row.table === "commander_profile_activations")?.rows).toBe(1);
      const restoredDirectory = join(root, "restored");
      await restoreProductionCompositionBackup({
        ...upgradedHandle, backupDirectory: interruptedBackup, destinationDirectory: restoredDirectory,
      });
      const restoredCheckpoint = join(restoredDirectory, "restoration.json");
      const restoredHandle = await readProductionApplicationHandle(restoredCheckpoint, await sha256File(restoredCheckpoint));
      const reopened = await openProductionApplicationStores(restoredHandle);
      try {
        const receipt = await reconcileCommanderProfileActivation(reopened);
        expect(receipt?.decision).toBe("already-applied");
        const lease = await reopened.reader.acquire();
        try {
          expect(getActiveCommanderRulesProfile(lease.connection)).toMatchObject({
            profile: { profileId: receipt?.editionId }, catalogSourceSnapshotId, factsSourceSnapshotId,
          });
          expect(lease.connection.sqlite.prepare("SELECT count(*) FROM commander_rules_profiles").pluck().get()).toBe(1);
        } finally {
          lease.release();
        }
      } finally {
        reopened.close();
      }
    } finally {
      await removeCommanderProfileSetupFixture(root);
    }
  }, 120_000);
});
