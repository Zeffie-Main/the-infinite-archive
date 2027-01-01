import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backupManifestPath,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS_FOLDER,
  getSchemaVersion,
  migrateDatabase,
  migrateSchema15Fixture,
  openDatabase,
  restoreVerifiedBackup,
  sha256File,
} from "@mtg-tool/data";
import { afterEach, describe, expect, it } from "vitest";
import { backupBeforePendingMigration } from "./pre-migration-backup.js";

const directories: string[] = [];

async function workspace(): Promise<{ root: string; databasePath: string }> {
  const root = await mkdtemp(join(tmpdir(), "archive-pre-update-"));
  directories.push(root);
  return { root, databasePath: join(root, "catalog.sqlite") };
}

function schema15(databasePath: string): void {
  const connection = openDatabase(databasePath);
  try {
    migrateSchema15Fixture(connection);
  } finally {
    connection.close();
  }
}

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("pre-migration backup", () => {
  it("backs up a pending store before the migration and leaves a restorable set", async () => {
    const { root, databasePath } = await workspace();
    schema15(databasePath);

    const backup = await backupBeforePendingMigration({
      databasePath,
      dataRoot: root,
      upgrade: true,
      now: () => new Date("2026-12-02T12:00:00.000Z"),
    });

    expect(backup).toBeDefined();
    expect(backup).toMatch(/pre-update-2026-12-02T12-00-00\.000Z-[a-f0-9]{8}\.sqlite$/u);
    expect(await sha256File(backup!)).toMatch(/^[a-f0-9]{64}$/u);
    const restored = join(root, "restored.sqlite");
    expect((await restoreVerifiedBackup(backup!, restored)).schemaVersion).toBe(15);
    expect(await sha256File(restored)).toBe(await sha256File(backup!));
    expect(await readdir(join(root, "backups"))).toHaveLength(2);

    const connection = openDatabase(databasePath, { readonly: true });
    try {
      expect(getSchemaVersion(connection)).toBe(15);
    } finally {
      connection.close();
    }
  });

  it("takes no backup for a new launch, a current store, or without an update", async () => {
    const missing = await workspace();
    expect(
      await backupBeforePendingMigration({ databasePath: missing.databasePath, dataRoot: missing.root, upgrade: true }),
    ).toBeUndefined();

    const current = await workspace();
    const connection = openDatabase(current.databasePath);
    try {
      migrateDatabase(connection);
    } finally {
      connection.close();
    }
    expect(
      await backupBeforePendingMigration({
        databasePath: current.databasePath,
        dataRoot: current.root,
        upgrade: true,
        now: () => new Date("2026-12-02T12:00:00.000Z"),
      }),
    ).toBeUndefined();
    await expect(readdir(join(current.root, "backups"))).rejects.toThrow(/ENOENT/u);

    const sameVersion = await workspace();
    schema15(sameVersion.databasePath);
    expect(
      await backupBeforePendingMigration({
        databasePath: sameVersion.databasePath,
        dataRoot: sameVersion.root,
        upgrade: false,
      }),
    ).toBeUndefined();
    await expect(readdir(join(sameVersion.root, "backups"))).rejects.toThrow(/ENOENT/u);
  });

  it("does not migrate or touch the store when the backup cannot be written", async () => {
    const { root, databasePath } = await workspace();
    schema15(databasePath);
    await writeFile(join(root, "backups"), "not a directory\n");
    const before = await sha256File(databasePath);

    await expect(backupBeforePendingMigration({ databasePath, dataRoot: root, upgrade: true })).rejects.toThrow();
    expect(await sha256File(databasePath)).toBe(before);
  });

  it("keeps the verified backup and the last-good store when the migration fails", async () => {
    const { root, databasePath } = await workspace();
    schema15(databasePath);
    const backup = await backupBeforePendingMigration({
      databasePath,
      dataRoot: root,
      upgrade: true,
      now: () => new Date("2026-12-02T12:00:00.000Z"),
    });
    expect(backup).toBeDefined();
    expect(await sha256File(backupManifestPath(backup!))).toMatch(/^[a-f0-9]{64}$/u);

    const failingMigrations = join(root, "failing-migrations");
    await cp(DEFAULT_MIGRATIONS_FOLDER, failingMigrations, { recursive: true });
    const journalPath = join(failingMigrations, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
    };
    const last = journal.entries.at(-1);
    if (!last) throw new Error("Expected a migration journal entry.");
    journal.entries.push({
      idx: journal.entries.length,
      version: "6",
      when: last.when + 1,
      tag: "0000_expected_failure",
      breakpoints: true,
    });
    await mkdir(join(failingMigrations, "meta"), { recursive: true });
    await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
    await writeFile(
      join(failingMigrations, "0000_expected_failure.sql"),
      "INSERT INTO table_that_does_not_exist (id) VALUES (1);\n",
      "utf8",
    );

    const connection = openDatabase(databasePath);
    try {
      expect(() => migrateDatabase(connection, { migrationsFolder: failingMigrations })).toThrow(
        /table_that_does_not_exist/u,
      );
      expect(getSchemaVersion(connection)).toBe(15);
    } finally {
      connection.close();
    }
    expect((await restoreVerifiedBackup(backup!, join(root, "restored.sqlite"))).schemaVersion).toBe(15);
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThan(15);
  });
});
