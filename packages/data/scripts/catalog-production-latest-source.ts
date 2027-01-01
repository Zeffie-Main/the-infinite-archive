// Explicit latest-Scryfall refresh preparation; construction/activation stay in the worker.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { CatalogRefreshProgress } from "@mtg-tool/shared";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { downloadBulkFile, ScryfallClient, scryfallBulkItemSchema } from "../src/scryfall-client.js";
import { flush, localConversionPath, plainPath } from "./catalog-conversion-safety.js";
import { openProductionCandidateInput, type ProductionCandidateOptions } from "./catalog-production-candidate.js";

const receiptSchema = z.strictObject({
  bulkItem: scryfallBulkItemSchema,
  archiveDirectory: z.string().regex(/^download-[a-zA-Z0-9]+$/u),
  compressedSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  retrievedAt: z.iso.datetime({ offset: true }),
});

/** Fixed number of steps in one card update, shared by source preparation and building. */
export const CATALOG_REFRESH_STEP_TOTAL = 7;

export interface LatestProductionSourceOptions {
  signal?: AbortSignal;
  onProgress?: (progress: CatalogRefreshProgress) => void;
  client?: ScryfallClient;
  now?: () => Date;
}

async function readReceipt(path: string) {
  await plainPath(path, "file");
  const guard = openCatalogFileGuard(path);
  try {
    const receipt = receiptSchema.parse(JSON.parse(await readFile(path, "utf8")));
    guard.assertHeld();
    return receipt;
  } finally {
    guard.close();
  }
}

async function candidateForArchive(
  parent: string,
  archive: Omit<ProductionCandidateOptions, "signal" | "fault">,
  signal?: AbortSignal,
) {
  const base = {
    ...archive,
    generationId: "latest-input",
    directory: join(parent, "components", "latest-input"),
  };
  const requested = await openProductionCandidateInput({ ...base, signal });
  try {
    // Derive a new owned destination without replacing existing component files.
    const generationId = "refresh-" + requested.fingerprint.slice(0, 56);
    requested.archiveGuard.assertHeld();
    return { ...base, generationId, directory: join(parent, "components", generationId) };
  } finally {
    requested.archiveGuard.close();
  }
}

/** Resolve only a retained archive for the exact active source, without consulting Scryfall. */
export async function prepareCachedProductionCandidate(
  userPath: string,
  template: Omit<ProductionCandidateOptions, "signal" | "fault">,
  active: { content_sha256: string; provider_updated_at: string | null },
  signal?: AbortSignal,
) {
  const parent = dirname(localConversionPath(userPath));
  const matches = (sha: string, updatedAt: string) =>
    sha === active.content_sha256 && updatedAt === active.provider_updated_at;
  if (matches(template.compressedSha256, template.bulkItem.updated_at)) {
    try {
      return await candidateForArchive(parent, template, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const working = join(parent, "catalog-refresh");
  try {
    await plainPath(working, "directory");
    for (const name of await readdir(working)) {
      signal?.throwIfAborted();
      if (!/^latest-[a-f0-9]{64}\.json$/u.test(name)) continue;
      const receipt = await readReceipt(join(working, name));
      if (!matches(receipt.compressedSha256, receipt.bulkItem.updated_at)) continue;
      return await candidateForArchive(parent, {
        ...template,
        compressedFilePath: join(working, receipt.archiveDirectory, "all-cards.jsonl.gz"),
        compressedSha256: receipt.compressedSha256,
        retrievedAt: receipt.retrievedAt,
        bulkItem: receipt.bulkItem,
        minimumRecords: template.minimumRecords ?? 100_000,
      }, signal);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  throw new Error("The active catalog's cached archive is unavailable");
}

/**
 * Deletes the cached downloads of retired versions whose source no kept version names. Never throws:
 * a busy lock, held file, extra entry or malformed receipt leaves that download for the next update.
 */
export async function deleteRetiredDownloads(
  userPath: string,
  retired: ReadonlySet<string>,
  kept: ReadonlySet<string>,
): Promise<string[]> {
  const deleted: string[] = [];
  try {
    const working = join(dirname(localConversionPath(userPath)), "catalog-refresh");
    await plainPath(working, "directory");
    const lockPath = join(working, "lock.sqlite");
    await plainPath(lockPath, "file");
    const lock = new Database(lockPath, { timeout: 50 });
    try {
      lock.pragma("journal_mode=DELETE");
      lock.exec("BEGIN EXCLUSIVE");
      for (const name of await readdir(working)) {
        if (!/^latest-[a-f0-9]{64}\.json$/u.test(name)) continue;
        const receiptPath = join(working, name);
        let receipt: z.infer<typeof receiptSchema>;
        try {
          receipt = await readReceipt(receiptPath);
        } catch {
          continue;
        }
        const hash = receipt.compressedSha256;
        if (!retired.has(hash) || kept.has(hash)) continue;
        const directory = join(working, receipt.archiveDirectory);
        try {
          // The download folder must hold only its plain archive; a missing folder or archive counts as done.
          let present = true;
          try {
            await plainPath(directory, "directory");
            const entries = await readdir(directory);
            if (entries.some((entry) => entry !== "all-cards.jsonl.gz")) continue;
            present = entries.length > 0;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            present = false;
          }
          if (present) {
            const archive = join(directory, "all-cards.jsonl.gz");
            try {
              await plainPath(archive, "file");
              await unlink(archive);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
          try {
            await rmdir(directory);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          await unlink(receiptPath);
          deleted.push(receipt.archiveDirectory);
        } catch {
          // Leave the rest of this entry for the next update.
        }
      }
    } finally {
      if (lock.inTransaction) lock.exec("ROLLBACK");
      lock.close();
    }
  } catch {
    // Missing refresh store, missing or busy lock, or unreadable folder: delete nothing.
  }
  return deleted;
}

/** Receipts locate cached bytes; guarded size/hash checks alone authorize their use. */
export async function prepareLatestProductionCandidate(
  userPath: string,
  template: Omit<ProductionCandidateOptions, "signal" | "fault">,
  options: LatestProductionSourceOptions = {},
): Promise<Omit<ProductionCandidateOptions, "signal" | "fault">> {
  assert.equal(template.kind, "permitted-scryfall-archive", "Latest refresh requires a permitted Scryfall source");
  const parent = dirname(localConversionPath(userPath));
  assert.equal(localConversionPath(template.directory), join(parent, "components", template.generationId),
    "Candidate destination is outside the owned component store");
  const client = options.client ?? new ScryfallClient();
  const now = options.now ?? (() => new Date());
  let phase: CatalogRefreshProgress["phase"] | undefined;
  let phaseStartedAt = "";
  const progress = (next: CatalogRefreshProgress["phase"], counter?: CatalogRefreshProgress["counter"]) => {
    const at = now().toISOString();
    if (phase !== next) { phase = next; phaseStartedAt = at; }
    try {
      options.onProgress?.({
        phase: next,
        phaseStartedAt,
        lastProgressAt: at,
        step: { current: 1, total: CATALOG_REFRESH_STEP_TOTAL },
        ...(counter ? { counter } : {}),
      });
    } catch { /* diagnostic observer */ }
  };
  options.signal?.throwIfAborted();
  progress("discovering");
  const bulkItem = await client.discoverAllCards(options.signal);
  options.signal?.throwIfAborted();
  const working = join(parent, "catalog-refresh");
  await mkdir(working, { recursive: true });
  await plainPath(working, "directory");
  const lockPath = join(working, "lock.sqlite");
  try { await plainPath(lockPath, "file"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const lock = new Database(lockPath, { timeout: 50 });
  let downloadDirectory: string | undefined;
  let published = false;
  try {
    lock.pragma("journal_mode=DELETE");
    lock.exec("BEGIN EXCLUSIVE");
    const receiptPath = join(working, `latest-${catalogEvidenceSha256(bulkItem)}.json`);
    let receipt: z.infer<typeof receiptSchema> | undefined;
    try {
      receipt = await readReceipt(receiptPath);
      assert.deepEqual(receipt.bulkItem, bulkItem, "Cached refresh metadata changed");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!receipt) {
      downloadDirectory = await mkdtemp(join(working, "download-"));
      progress("downloading");
      const downloaded = await downloadBulkFile(client, bulkItem, join(downloadDirectory, "all-cards.jsonl.gz"), {
        signal: options.signal,
        onProgress: (completed, total) => progress("downloading", {
          completed, ...(completed <= total ? { total } : {}), unit: "bytes",
        }),
      });
      options.signal?.throwIfAborted();
      progress("archiving");
      receipt = { bulkItem, archiveDirectory: basename(downloadDirectory),
        compressedSha256: downloaded.sha256, retrievedAt: now().toISOString() };
      await flush(downloaded.path);
      const pending = join(downloadDirectory, "source.pending");
      await writeFile(pending, JSON.stringify(receipt), { flag: "wx" });
      await flush(pending);
      await rename(pending, receiptPath);
      published = true;
    }
    progress("validating");
    return await candidateForArchive(parent, {
      ...template,
      compressedFilePath: join(working, receipt.archiveDirectory, "all-cards.jsonl.gz"),
      compressedSha256: receipt.compressedSha256,
      bulkItem: receipt.bulkItem,
      retrievedAt: receipt.retrievedAt,
      minimumRecords: template.minimumRecords ?? 100_000,
    }, options.signal);
  } finally {
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.close();
    if (downloadDirectory && !published) await rm(downloadDirectory, { recursive: true, force: true });
  }
}
