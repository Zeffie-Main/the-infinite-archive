// IA-104 authored timing harness: production composition create + verify, by stage.
// The fixture is authored and non-live. No private store, selected handle or network is used.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import {
  createProductionCompositionBackup,
  verifyProductionCompositionBackup,
  type ProductionBackupTiming,
} from "./catalog-production-composition-backup.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

const MIB = 1024 * 1024;
const STAGES = [
  "online copy",
  "inspect/quick check",
  "component copy",
  "hashing",
  "integrity_check+foreign_key_check",
  "dependency-mapping pass",
  "table digests",
  "publish",
  "component verify",
  "capacity preflight",
] as const;

function argument(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? "") : fallback;
}
function positiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  assert(Number.isSafeInteger(parsed) && parsed >= 0, `${label} must be a non-negative integer`);
  return parsed;
}
async function treeBytes(path: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    bytes += entry.isDirectory() ? await treeBytes(child) : (await stat(child)).size;
  }
  return bytes;
}
function rounded(value: number): number {
  return Math.round(value * 10) / 10;
}

const FILLER_BATCH = "ia104-authored-filler";
const FILLER_NAMESPACE = "ia104-authored-filler";
const FILLER_HASH = "a".repeat(64);
const FILLER_TIME = "2026-10-27T00:00:00.000Z";

/** Deterministic authored import rows. Same published import_rows shape as the IA-118 benchmark. */
async function growFixtureUserStore(
  userPath: string,
  target: { rows: number; bytes: number },
): Promise<number> {
  const db = new Database(userPath, { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 15000");
    db.pragma("foreign_keys = ON");
    db.pragma("recursive_triggers = ON");
    db.function("catalog_gate_authorized", () => 0);
    const logicalSize = () =>
      (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
    if (target.rows === 0 && logicalSize() >= target.bytes) return logicalSize();
    db.prepare(
      "INSERT OR IGNORE INTO import_batches(id,source_namespace,content_sha256,adapter_version,status,created_at,applied_at) VALUES(?,?,?,?,?,?,?)",
    ).run(FILLER_BATCH, FILLER_NAMESPACE, FILLER_HASH, "ia104-authored-filler-v1", "applied", FILLER_TIME, FILLER_TIME);
    const existing = db
      .prepare("SELECT COALESCE(max(row_ordinal),0) FROM import_rows WHERE batch_id=?")
      .pluck()
      .get(FILLER_BATCH) as number;
    const insert = db.prepare(
      "INSERT INTO import_rows(batch_id,row_ordinal,raw_values_json,resolution_state,resolution_json) VALUES(?,?,?,'unresolved','{}')",
    );
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
    const nextPayload = (index: number) => {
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
        values: ["Authored Card", "IA104", String(index), "nonfoil", "near-mint", "en"],
        filler: body,
      });
    };
    let ordinal = existing;
    const insertRows = (count: number) =>
      db.transaction(() => {
        for (let index = 0; index < count; index++) insert.run(FILLER_BATCH, ++ordinal, nextPayload(ordinal));
      })();
    if (target.rows > 0) {
      insertRows(target.rows);
    } else {
      while (logicalSize() < target.bytes) insertRows(2000);
    }
    db.pragma("wal_checkpoint(TRUNCATE)");
    return logicalSize();
  } finally {
    db.close();
  }
}

const rows = positiveInteger(argument("rows", "0"), "--rows");
const scaleMiB = positiveInteger(argument("scale", "0"), "--scale");
const mode = argument("mode", "split");
assert(mode === "split" || mode === "full", "--mode must be split or full");
const root = await mkdtemp(join(tmpdir(), "mtg-ia104-timing-"));
try {
  const fixture = await createCommanderProfileSetupFixture(root);
  const fixtureBytes = (await stat(fixture.handle.userPath)).size;
  const grownLogicalBytes = await growFixtureUserStore(fixture.handle.userPath, {
    rows,
    bytes: scaleMiB * MIB,
  });
  const destinationDirectory = join(root, "bundle");
  const events: { scope: "create" | "verify"; stage: string; milliseconds: number }[] = [];
  const timing =
    (scope: "create" | "verify"): ProductionBackupTiming =>
    (stage, milliseconds) =>
      events.push({ scope, stage, milliseconds });

  const createStarted = performance.now();
  const created = await createProductionCompositionBackup({
    ...fixture.handle,
    destinationDirectory,
    timing: timing("create"),
    ...(mode === "split" ? { fast: true } : {}),
  });
  const createMilliseconds = performance.now() - createStarted;

  const verifyStarted = performance.now();
  const verified = await verifyProductionCompositionBackup(destinationDirectory, fixture.handle, timing("verify"));
  const verifyMilliseconds = performance.now() - verifyStarted;
  assert.deepEqual(verified, created, "Verification returned a different manifest");

  const bundleBytes = await treeBytes(destinationDirectory);
  const perStage = STAGES.map((stage) => {
    const create = events
      .filter((event) => event.scope === "create" && event.stage === stage)
      .reduce((total, event) => total + event.milliseconds, 0);
    const verify = events
      .filter((event) => event.scope === "verify" && event.stage === stage)
      .reduce((total, event) => total + event.milliseconds, 0);
    return { stage, createMilliseconds: create, verifyMilliseconds: verify, totalMilliseconds: create + verify };
  });
  const unknown = [...new Set(events.map((event) => event.stage))].filter(
    (stage) => !STAGES.includes(stage as (typeof STAGES)[number]),
  );
  assert.deepEqual(unknown, [], `Unclassified timing stage: ${unknown.join(", ")}`);

  console.log(
    JSON.stringify(
      {
        fixture: "authored commander-profile setup fixture",
        privateInputUsed: false,
        mode,
        requestedRows: rows,
        requestedScaleMiB: scaleMiB,
        fixtureUserBytes: fixtureBytes,
        grownLogicalBytes,
        userBytes: created.userSizeBytes,
        bundleBytes,
        createMilliseconds,
        verifyMilliseconds,
        totalMilliseconds: createMilliseconds + verifyMilliseconds,
        stages: perStage,
      },
      null,
      2,
    ),
  );
  console.log("\n| Stage | Create ms | Verify ms | Total ms |\n| --- | ---: | ---: | ---: |");
  for (const stage of perStage)
    console.log(
      `| ${stage.stage} | ${rounded(stage.createMilliseconds)} | ${rounded(stage.verifyMilliseconds)} | ${rounded(stage.totalMilliseconds)} |`,
    );
  console.log(
    `| **wall clock** | ${rounded(createMilliseconds)} | ${rounded(verifyMilliseconds)} | ${rounded(createMilliseconds + verifyMilliseconds)} |`,
  );
} finally {
  await removeCommanderProfileSetupFixture(root);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
}
