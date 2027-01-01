// IA-118 authored benchmark: plain copy vs zip64 deflate vs verify-from-archive.
// Never reads a private store: the input is the authored named-collection fixture.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Transform } from "node:stream";
import { promisify } from "node:util";
import { crc32, createDeflateRaw } from "node:zlib";
import Database from "better-sqlite3";
import {
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { createNamedCollectionFixture } from "./named-collection-api-fixture.js";
import { readProductionApplicationHandle } from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";

const run = promisify(execFile);
const SYSTEM_TAR = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
const MIB = 1024 * 1024;
const SIZES = [
  { label: "baseline", targetUserBytes: 0 },
  { label: "64MiB", targetUserBytes: 64 * MIB },
  { label: "256MiB", targetUserBytes: 256 * MIB },
] as const;
const REPEATS = 3;
const LEVELS = [1, 6] as const;
const FILLER_BATCH = "ia118-authored-filler";
const FILLER_NAMESPACE = "ia118-authored-filler";
const FILLER_HASH = "a".repeat(64);
const FILLER_TIME = "2026-10-23T00:00:00.000Z";

type Handle = Awaited<ReturnType<typeof readProductionApplicationHandle>>;
interface StageResult<T> {
  value: T;
  ms: number;
  peakRssBytes: number;
}
interface ZipRun {
  level: number;
  zipMs: number;
  zipPeakRssBytes: number;
  archiveBytes: number;
  ratio: number;
  extractMs: number;
  extractPeakRssBytes: number;
  verifyMs: number;
  verifyPeakRssBytes: number;
  restoreMs: number;
  restorePeakRssBytes: number;
}

let artifactId: string | undefined;
let fixture: Awaited<ReturnType<typeof createNamedCollectionFixture>> | undefined;
let passed = false;

function rss(): number {
  return process.memoryUsage.rss();
}
async function stage<T>(work: () => Promise<T>): Promise<StageResult<T>> {
  let peak = rss();
  const sampler = setInterval(() => {
    peak = Math.max(peak, rss());
  }, 25);
  sampler.unref();
  const started = performance.now();
  try {
    const value = await work();
    peak = Math.max(peak, rss());
    return { value, ms: performance.now() - started, peakRssBytes: peak };
  } finally {
    clearInterval(sampler);
  }
}
function rounded(value: number): number {
  return Math.round(value * 1000) / 1000;
}
function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  assert(sorted.length > 0, "Cannot take a median of no measurements");
  return rounded(sorted[Math.floor(sorted.length / 2)]!);
}
async function treeBytes(root: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    bytes += entry.isDirectory() ? await treeBytes(path) : (await lstat(path)).size;
  }
  return bytes;
}
async function listFiles(root: string, prefix = ""): Promise<{ name: string; path: string }[]> {
  const files: { name: string; path: string }[] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path, relative)));
    else files.push({ name: relative, path });
  }
  return files;
}
async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Sealed bundle files keep DELETE but not DELETE_CHILD on guarded directories.
    for (const file of await listFiles(path).catch(() => []))
      try {
        unsealOwnedWindowsFile(file.path);
      } catch {}
    for (const entry of (await readdir(path, { withFileTypes: true }).catch(() => [])) as {
      isDirectory(): boolean;
      name: string;
    }[])
      if (entry.isDirectory())
        try {
          unsealOwnedWindowsDirectory(join(path, entry.name));
        } catch {}
    await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}

const u16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
};
const u32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
};
const u64 = (value: number) => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
};
const DOS_DATE = ((2026 - 1980) << 9) | (10 << 5) | 23;

/**
 * Minimal valid ZIP64 writer (deflate method 8) using only node:zlib. Every
 * entry carries a ZIP64 extra field, and the archive always ends with ZIP64
 * EOCD + locator, so the same layout serves >4 GiB stores. Independently
 * extracted with Windows bsdtar and .NET ZipFile in the report's validation.
 */
async function writeZip64(
  files: readonly { name: string; path: string }[],
  destination: string,
  level: number,
): Promise<void> {
  const output = await open(destination, "wx");
  let offset = 0;
  const central: {
    name: Buffer;
    crc: number;
    compressed: number;
    uncompressed: number;
    localOffset: number;
  }[] = [];
  const put = async (buffer: Buffer) => {
    await output.write(buffer, 0, buffer.length, offset);
    offset += buffer.length;
  };
  try {
    for (const file of files) {
      const name = Buffer.from(file.name.replaceAll("\\", "/"), "utf8");
      const uncompressed = (await stat(file.path)).size;
      const localOffset = offset;
      const headerLength = 30 + name.length + 20;
      await put(Buffer.alloc(headerLength)); // patched after the stream completes
      let crc = 0;
      let compressed = 0;
      const tap = new Transform({
        transform(chunk, _encoding, callback) {
          crc = crc32(chunk as Buffer, crc);
          callback(null, chunk);
        },
      });
      for await (const chunk of createReadStream(file.path).pipe(tap).pipe(createDeflateRaw({ level }))) {
        await put(chunk as Buffer);
        compressed += (chunk as Buffer).length;
      }
      const local = Buffer.concat([
        u32(0x04034b50),
        u16(45),
        u16(0x0800),
        u16(8),
        u16(0),
        u16(DOS_DATE),
        u32(crc),
        u32(0xffffffff),
        u32(0xffffffff),
        u16(name.length),
        u16(20),
        name,
        u16(0x0001),
        u16(16),
        u64(uncompressed),
        u64(compressed),
      ]);
      assert.equal(local.length, headerLength, "ZIP local header length drift");
      await output.write(local, 0, local.length, localOffset);
      central.push({ name, crc, compressed, uncompressed, localOffset });
    }
    const centralOffset = offset;
    for (const entry of central) {
      const extra = Buffer.concat([
        u16(0x0001),
        u16(24),
        u64(entry.uncompressed),
        u64(entry.compressed),
        u64(entry.localOffset),
      ]);
      await put(
        Buffer.concat([
          u32(0x02014b50),
          u16(45),
          u16(45),
          u16(0x0800),
          u16(8),
          u16(0),
          u16(DOS_DATE),
          u32(entry.crc),
          u32(0xffffffff),
          u32(0xffffffff),
          u16(entry.name.length),
          u16(extra.length),
          u16(0),
          u16(0),
          u16(0),
          u32(0),
          u32(0xffffffff),
          entry.name,
          extra,
        ]),
      );
    }
    const centralBytes = offset - centralOffset;
    const zip64EndOffset = offset;
    await put(
      Buffer.concat([
        u32(0x06064b50),
        u64(44),
        u16(45),
        u16(45),
        u32(0),
        u32(0),
        u64(central.length),
        u64(central.length),
        u64(centralBytes),
        u64(centralOffset),
      ]),
    );
    await put(Buffer.concat([u32(0x07064b50), u32(0), u64(zip64EndOffset), u32(1)]));
    await put(
      Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(0xffff), u16(0xffff), u32(0xffffffff), u32(0xffffffff), u16(0)]),
    );
  } finally {
    await output.close();
  }
}

/** Deterministic authored filler rows in the fixture's own import ledger. */
async function growFixtureUserStore(userPath: string, targetBytes: number): Promise<number> {
  const db = new Database(userPath, { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 15000");
    db.pragma("foreign_keys = ON");
    db.pragma("recursive_triggers = ON");
    // The reference-control update trigger resolves this guard function; the
    // healthy gate takes its first branch, so an unprivileged connection is fine.
    db.function("catalog_gate_authorized", () => 0);
    const logicalSize = () =>
      (db.pragma("page_count", { simple: true }) as number) *
      (db.pragma("page_size", { simple: true }) as number);
    if (targetBytes === 0 || logicalSize() >= targetBytes) return logicalSize();
    const columns = (db.prepare("PRAGMA table_info(import_rows)").all() as { name: string }[]).map((row) => row.name);
    assert.deepEqual(
      columns.sort(),
      ["batch_id", "raw_values_json", "resolution_json", "resolution_state", "resolved_oracle_id", "resolved_printing_id", "row_ordinal"].sort(),
      "Authored filler expects the published import_rows schema",
    );
    db.prepare(
      "INSERT OR IGNORE INTO import_batches(id,source_namespace,content_sha256,adapter_version,status,created_at,applied_at) VALUES(?,?,?,?,?,?,?)",
    ).run(FILLER_BATCH, FILLER_NAMESPACE, FILLER_HASH, "ia118-authored-filler-v1", "applied", FILLER_TIME, FILLER_TIME);
    const existing = db.prepare("SELECT COALESCE(max(row_ordinal),0) FROM import_rows WHERE batch_id=?").pluck().get(FILLER_BATCH) as number;
    const insert = db.prepare(
      "INSERT INTO import_rows(batch_id,row_ordinal,raw_values_json,resolution_state,resolution_json) VALUES(?,?,?,'unresolved','{}')",
    );
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
    let ordinal = existing;
    const nextPayload = (index: number) => {
      // ~1 KiB of pseudo-random text plus stable JSON keys: conservative for
      // deflate because real mapping/row JSON repeats more structure.
      let body = "";
      let state = (index * 2654435761) >>> 0;
      for (let byte = 0; byte < 900; byte++) {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = state;
        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        body += alphabet[((mixed ^ (mixed >>> 14)) >>> 0) % alphabet.length]!;
      }
      return JSON.stringify({
        batch: FILLER_BATCH,
        ordinal: index,
        source: "authored-fixture",
        values: ["Authored Card", "IA1", String(index), "nonfoil", "near-mint", "en"],
        filler: body,
      });
    };
    while (logicalSize() < targetBytes) {
      const batchSize = 2000;
      db.transaction(() => {
        for (let index = 0; index < batchSize; index++) insert.run(FILLER_BATCH, ++ordinal, nextPayload(ordinal));
      })();
    }
    db.pragma("wal_checkpoint(PASSIVE)");
    return logicalSize();
  } finally {
    db.close();
  }
}

async function extractArchive(archive: string, destination: string): Promise<void> {
  await mkdir(destination);
  await run(SYSTEM_TAR, ["-xf", archive, "-C", destination], { windowsHide: true, maxBuffer: 8 * MIB });
  const names = (await listFiles(destination)).map((file) => file.name.replaceAll("\\", "/")).sort();
  assert.deepEqual(names, ["backup.json", "components/legacy-catalog.sqlite", "user.sqlite"], "Archive member set changed");
}

const results: {
  label: string;
  targetUserBytes: number;
  logicalUserBytes: number;
  bundleBytes: number;
  createMs: number;
  repeats: {
    repeat: number;
    copyMs: number;
    copyBytes: number;
    copyPeakRssBytes: number;
    copyVerifyMs: number;
    copyVerifyPeakRssBytes: number;
    zip: ZipRun[];
  }[];
  summary: Record<string, number>;
}[] = [];

try {
  fixture = await createNamedCollectionFixture({
    onCreated: async (path) => {
      const entry = await beginArtifact({
        root: projectRoot,
        path,
        kind: "runtime-proof",
        group: "IA118-backup-compression",
        adoptEmpty: true,
        gates: [],
        lifecycle: {
          ownerTicket: "IA-118",
          producer: "backup-compression-benchmark",
          purpose: "Measure authored backup copy/zip64/extract/verify costs; no private store",
          byteBudget: 1024 * MIB,
          releaseWhen: "producer-closed",
        },
      });
      artifactId = entry.id;
    },
  });
  const handle: Handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
  const fixtureUserBytes = (await stat(handle.userPath)).size;
  console.log(
    JSON.stringify({
      fixture: "authored named-collection fixture",
      privateInputUsed: false,
      applicationSelectionChanged: false,
      fixtureUserBytes,
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
    }),
  );
  for (const size of SIZES) {
    if (size.targetUserBytes > 0) {
      const logical = await growFixtureUserStore(handle.userPath, size.targetUserBytes);
      assert(logical >= size.targetUserBytes, `Fixture growth fell short for ${size.label}`);
    }
    const logicalUserBytes = await (async () => {
      const db = new Database(handle.userPath, { readonly: true, fileMustExist: true });
      try {
        return (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
      } finally {
        db.close();
      }
    })();
    const bundle = join(fixture.root, `bundle-${size.label}`);
    const created = await stage(() => createProductionCompositionBackup({ ...handle, destinationDirectory: bundle }));
    const bundleBytes = await treeBytes(bundle);
    const manifest = created.value;
    const record = {
      label: size.label,
      targetUserBytes: size.targetUserBytes,
      logicalUserBytes,
      bundleBytes,
      createMs: rounded(created.ms),
      repeats: [] as (typeof results)[number]["repeats"],
      summary: {} as Record<string, number>,
    };
    for (let repeat = 1; repeat <= REPEATS; repeat++) {
      const copy = join(fixture.root, `copy-${size.label}-${repeat}`);
      const copied = await stage(() => cp(bundle, copy, { recursive: true, errorOnExist: true, force: false }));
      assert.equal(await treeBytes(copy), bundleBytes, "Plain copy byte count changed");
      const copyVerify = await stage(() => verifyProductionCompositionBackup(copy, handle));
      assert.deepEqual(copyVerify.value.user.snapshot, manifest.user.snapshot, "Plain copy verification changed the snapshot");
      const copyRun = {
        repeat,
        copyMs: rounded(copied.ms),
        copyBytes: bundleBytes,
        copyPeakRssBytes: copied.peakRssBytes,
        copyVerifyMs: rounded(copyVerify.ms),
        copyVerifyPeakRssBytes: copyVerify.peakRssBytes,
        zip: [] as ZipRun[],
      };
      await removeTree(copy);
      const zipFiles = await listFiles(bundle);
      for (const level of LEVELS) {
        const archive = join(fixture.root, `bundle-${size.label}-l${level}-r${repeat}.zip`);
        const zipped = await stage(() => writeZip64(zipFiles, archive, level));
        const archiveBytes = (await stat(archive)).size;
        const extraction = join(fixture.root, `extract-${size.label}-l${level}-r${repeat}`);
        const extracted = await stage(() => extractArchive(archive, extraction));
        const verified = await stage(() => verifyProductionCompositionBackup(extraction, handle));
        assert.deepEqual(verified.value.user.snapshot, manifest.user.snapshot, "Archive verification changed the snapshot");
        const restore = join(fixture.root, `restore-${size.label}-l${level}-r${repeat}`);
        const restored = await stage(() =>
          restoreProductionCompositionBackup({ ...handle, backupDirectory: extraction, destinationDirectory: restore }),
        );
        assert.deepEqual(restored.value.snapshot, verified.value.user.snapshot, "Restore changed the verified snapshot");
        assert.deepEqual(restored.value.controls, handle.controls, "Restore changed the control identity");
        copyRun.zip.push({
          level,
          zipMs: rounded(zipped.ms),
          zipPeakRssBytes: zipped.peakRssBytes,
          archiveBytes,
          ratio: rounded((archiveBytes / bundleBytes) * 10000) / 10000,
          extractMs: rounded(extracted.ms),
          extractPeakRssBytes: extracted.peakRssBytes,
          verifyMs: rounded(verified.ms),
          verifyPeakRssBytes: verified.peakRssBytes,
          restoreMs: rounded(restored.ms),
          restorePeakRssBytes: restored.peakRssBytes,
        });
        await removeTree(extraction);
        await removeTree(restore);
        await removeTree(archive);
      }
      record.repeats.push(copyRun);
    }
    record.summary = {
      copyMs: median(record.repeats.map((repeat) => repeat.copyMs)),
      copyPeakRssBytes: Math.max(...record.repeats.map((repeat) => repeat.copyPeakRssBytes)),
      copyVerifyMs: median(record.repeats.map((repeat) => repeat.copyVerifyMs)),
      level1ZipMs: median(record.repeats.flatMap((repeat) => repeat.zip.filter((zip) => zip.level === 1).map((zip) => zip.zipMs))),
      level6ZipMs: median(record.repeats.flatMap((repeat) => repeat.zip.filter((zip) => zip.level === 6).map((zip) => zip.zipMs))),
      level1ArchiveBytes: median(record.repeats.flatMap((repeat) => repeat.zip.filter((zip) => zip.level === 1).map((zip) => zip.archiveBytes))),
      level6ArchiveBytes: median(record.repeats.flatMap((repeat) => repeat.zip.filter((zip) => zip.level === 6).map((zip) => zip.archiveBytes))),
      level1Ratio: median(record.repeats.flatMap((repeat) => repeat.zip.filter((zip) => zip.level === 1).map((zip) => zip.ratio))),
      level6Ratio: median(record.repeats.flatMap((repeat) => repeat.zip.filter((zip) => zip.level === 6).map((zip) => zip.ratio))),
      extractMs: median(record.repeats.flatMap((repeat) => repeat.zip.map((zip) => zip.extractMs))),
      verifyMs: median(record.repeats.flatMap((repeat) => repeat.zip.map((zip) => zip.verifyMs))),
      restoreMs: median(record.repeats.flatMap((repeat) => repeat.zip.map((zip) => zip.restoreMs))),
      peakRssBytes: Math.max(
        ...record.repeats.flatMap((repeat) => [
          repeat.copyPeakRssBytes,
          repeat.copyVerifyPeakRssBytes,
          ...repeat.zip.flatMap((zip) => [zip.zipPeakRssBytes, zip.extractPeakRssBytes, zip.verifyPeakRssBytes, zip.restorePeakRssBytes]),
        ]),
      ),
    };
    results.push(record);
    await removeTree(bundle);
  }
  passed = true;
  console.log(
    JSON.stringify(
      {
        format: "ia118-backup-compression-benchmark-v1",
        authoredFixture: true,
        privateInputUsed: false,
        applicationSelectionChanged: false,
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        tar: SYSTEM_TAR,
        fixtureUserBytes,
        repeats: REPEATS,
        compression: "zip64, deflate method 8, node:zlib",
        results,
      },
      null,
      2,
    ),
  );
} finally {
  try {
    await fixture?.stores.close();
  } finally {
    if (artifactId) {
      await finishArtifact(projectRoot, artifactId, passed ? "passed" : "failed");
      await maintainArtifacts(projectRoot, () => {});
    }
  }
}
