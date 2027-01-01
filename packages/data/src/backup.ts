import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { assertCompatibleSchema, getSchemaVersion } from "./migrations.js";
import { defaultPriceHistoryPath, PRICE_HISTORY_FILENAME } from "./price-history.js";

export interface BackupManifest {
  formatVersion: 1;
  createdAt: string;
  schemaVersion: number;
  sourceSnapshotIds: string[];
  databaseSha256: string;
  /** Present when a price history file existed; its sidecar is part of the same verified set. */
  priceHistory?: { sha256: string; captureDays: number };
}

export interface VerifiedBackup {
  backupPath: string;
  manifestPath: string;
  manifest: BackupManifest;
}

export function backupManifestPath(backupPath: string): string {
  return `${backupPath}.manifest.json`;
}

export function backupPriceHistoryPath(backupPath: string): string {
  return `${backupPath}.${PRICE_HISTORY_FILENAME}`;
}

export function inspectPriceHistory(path: string): number {
  const copy = new BetterSqlite3(path, { readonly: true, fileMustExist: true });
  try {
    const integrity = copy.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`Price history integrity check failed: ${String(integrity)}`);
    return (copy.prepare("SELECT count(*) n FROM ph_capture").get() as { n: number }).n;
  } finally {
    copy.close();
  }
}

export function assertDatabaseIntegrity(sqlite: BetterSqlite3.Database): void {
  const integrityRows = sqlite.pragma("integrity_check") as Array<Record<string, unknown>>;
  const messages = integrityRows.flatMap((row) => Object.values(row).map(String));
  if (messages.length !== 1 || messages[0]?.toLowerCase() !== "ok") {
    throw new Error(`SQLite integrity check failed: ${messages.join("; ") || "no result"}`);
  }

  const foreignKeyRows = sqlite.pragma("foreign_key_check") as Array<Record<string, unknown>>;
  if (foreignKeyRows.length > 0) {
    throw new Error(`SQLite foreign-key check found ${foreignKeyRows.length} violation(s).`);
  }
}

export async function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function assertAbsent(path: string): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Refusing to overwrite existing path: ${path}`);
}

function readSourceSnapshotIds(connection: DatabaseConnection): string[] {
  return (connection.sqlite.prepare("select id from source_snapshots order by id").all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
}

function parseManifest(value: unknown): BackupManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Backup manifest must be a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (record.formatVersion !== 1) {
    throw new Error("Unsupported backup manifest format.");
  }
  if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    throw new Error("Backup manifest has an invalid creation time.");
  }
  if (!Number.isSafeInteger(record.schemaVersion) || Number(record.schemaVersion) < 0) {
    throw new Error("Backup manifest has an invalid schema version.");
  }
  if (
    !Array.isArray(record.sourceSnapshotIds) ||
    record.sourceSnapshotIds.some((id) => typeof id !== "string" || id.length === 0)
  ) {
    throw new Error("Backup manifest has invalid source snapshot identifiers.");
  }
  if (typeof record.databaseSha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.databaseSha256)) {
    throw new Error("Backup manifest has an invalid database hash.");
  }

  const history = record.priceHistory as { sha256?: unknown; captureDays?: unknown } | undefined;
  if (
    history !== undefined &&
    (typeof history !== "object" ||
      history === null ||
      typeof history.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(history.sha256) ||
      !Number.isSafeInteger(history.captureDays))
  ) {
    throw new Error("Backup manifest has an invalid price history entry.");
  }

  return {
    formatVersion: 1,
    createdAt: record.createdAt,
    schemaVersion: Number(record.schemaVersion),
    sourceSnapshotIds: [...record.sourceSnapshotIds] as string[],
    databaseSha256: record.databaseSha256,
    ...(history
      ? { priceHistory: { sha256: history.sha256 as string, captureDays: Number(history.captureDays) } }
      : {}),
  };
}

async function readManifest(backupPath: string): Promise<BackupManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(backupManifestPath(backupPath), "utf8"));
  } catch (error) {
    throw new Error("Backup manifest could not be read.", { cause: error });
  }
  return parseManifest(parsed);
}

function inspectBackup(backupPath: string): {
  schemaVersion: number;
  sourceSnapshotIds: string[];
} {
  const backup = openDatabase(backupPath, { readonly: true, fileMustExist: true });
  try {
    assertDatabaseIntegrity(backup.sqlite);
    const schemaVersion = assertCompatibleSchema(backup);
    return { schemaVersion, sourceSnapshotIds: readSourceSnapshotIds(backup) };
  } finally {
    backup.close();
  }
}

export async function createVerifiedBackup(
  connection: DatabaseConnection,
  backupPath: string,
  now: () => Date = () => new Date(),
): Promise<VerifiedBackup> {
  const manifestPath = backupManifestPath(backupPath);
  await assertAbsent(backupPath);
  await assertAbsent(manifestPath);
  await mkdir(dirname(backupPath), { recursive: true });

  // The copy lands in a file only this call knows about; the exclusive manifest write then claims
  // the name, so a concurrent run for the same path can never delete this run's files.
  const temporary = `${backupPath}.${randomUUID()}.part`;
  const historyTemporary = `${backupPath}.${randomUUID()}.history.part`;
  const historyPath = backupPriceHistoryPath(backupPath);
  let manifestCreated = false;
  let historyPublished = false;
  try {
    assertDatabaseIntegrity(connection.sqlite);
    assertCompatibleSchema(connection);
    await connection.sqlite.backup(temporary);
    // A WAL-mode copy would leave -wal/-shm side files under the temporary name after the rename.
    const copy = new BetterSqlite3(temporary);
    try {
      copy.pragma("journal_mode = DELETE");
    } finally {
      copy.close();
    }

    const inspected = inspectBackup(temporary);
    // Price history cannot be rebuilt, so it rides in the same set: copied online, checked, and hashed
    // into the one manifest, which also makes the set restorable or retirable only as a whole.
    let priceHistory: BackupManifest["priceHistory"];
    const liveHistoryPath = defaultPriceHistoryPath(connection);
    if (
      liveHistoryPath &&
      (await stat(liveHistoryPath).then(
        () => true,
        () => false,
      ))
    ) {
      await assertAbsent(historyPath);
      const live = new BetterSqlite3(liveHistoryPath, { readonly: true, fileMustExist: true });
      try {
        await live.backup(historyTemporary);
      } finally {
        live.close();
      }
      const historyCopy = new BetterSqlite3(historyTemporary);
      try {
        historyCopy.pragma("journal_mode = DELETE");
      } finally {
        historyCopy.close();
      }
      priceHistory = { captureDays: inspectPriceHistory(historyTemporary), sha256: await sha256File(historyTemporary) };
    }
    const manifest: BackupManifest = {
      formatVersion: 1,
      createdAt: now().toISOString(),
      schemaVersion: inspected.schemaVersion,
      sourceSnapshotIds: inspected.sourceSnapshotIds,
      databaseSha256: await sha256File(temporary),
      ...(priceHistory ? { priceHistory } : {}),
    };
    await writeFile(
      manifestPath,
      `${JSON.stringify(manifest, null, 2)}
`,
      {
        encoding: "utf8",
        flag: "wx",
      },
    );
    manifestCreated = true;
    // shortcut: this check and the rename are not atomic, which only matters if another run claims
    // the same name in between; the manifest claim above already makes that run fail first.
    await assertAbsent(backupPath);
    if (priceHistory) {
      await rename(historyTemporary, historyPath);
      historyPublished = true;
    }
    await rename(temporary, backupPath);
    return { backupPath, manifestPath, manifest };
  } catch (error) {
    if (manifestCreated) await rm(manifestPath, { force: true });
    if (historyPublished) await rm(historyPath, { force: true });
    await rm(historyTemporary, { force: true });
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function restoreVerifiedBackup(backupPath: string, destinationPath: string): Promise<BackupManifest> {
  await assertAbsent(destinationPath);
  const restoredHistoryPath = join(dirname(destinationPath), PRICE_HISTORY_FILENAME);
  const manifest = await readManifest(backupPath);
  if (manifest.priceHistory) {
    await assertAbsent(restoredHistoryPath);
    const sidecar = backupPriceHistoryPath(backupPath);
    if ((await sha256File(sidecar).catch(() => undefined)) !== manifest.priceHistory.sha256) {
      throw new Error("Backup price history is missing or does not match its manifest.");
    }
    if (inspectPriceHistory(sidecar) !== manifest.priceHistory.captureDays) {
      throw new Error("Backup price history capture count does not match its manifest.");
    }
  }
  const actualHash = await sha256File(backupPath);
  if (actualHash !== manifest.databaseSha256) {
    throw new Error("Backup database hash does not match its manifest.");
  }

  const inspected = inspectBackup(backupPath);
  if (inspected.schemaVersion !== manifest.schemaVersion) {
    throw new Error("Backup schema version does not match its manifest.");
  }
  if (JSON.stringify(inspected.sourceSnapshotIds) !== JSON.stringify(manifest.sourceSnapshotIds)) {
    throw new Error("Backup source snapshot list does not match its manifest.");
  }

  await mkdir(dirname(destinationPath), { recursive: true });
  let destinationCreated = false;
  let historyRestored = false;
  try {
    await copyFile(backupPath, destinationPath, constants.COPYFILE_EXCL);
    destinationCreated = true;
    if (manifest.priceHistory) {
      await copyFile(backupPriceHistoryPath(backupPath), restoredHistoryPath, constants.COPYFILE_EXCL);
      historyRestored = true;
      if ((await sha256File(restoredHistoryPath)) !== manifest.priceHistory.sha256) {
        throw new Error("Restored price history does not match its manifest.");
      }
    }
    // The source was hashed before the copy; the restored bytes must match the manifest too.
    if ((await sha256File(destinationPath)) !== manifest.databaseSha256) {
      throw new Error("Restored database does not match its manifest.");
    }
    const restored = openDatabase(destinationPath, { readonly: true, fileMustExist: true });
    try {
      assertDatabaseIntegrity(restored.sqlite);
      if (getSchemaVersion(restored) !== manifest.schemaVersion) {
        throw new Error("Restored database schema version is unexpected.");
      }
    } finally {
      restored.close();
    }
    return manifest;
  } catch (error) {
    if (destinationCreated) await rm(destinationPath, { force: true });
    if (historyRestored) await rm(restoredHistoryPath, { force: true });
    throw error;
  }
}
